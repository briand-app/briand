import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { packHkdfEnvelope, sealWithHkdf } from './crypto-seal.js';
import { FleetLedger } from './fleet-ledger.js';
import { R2AppPublisher } from './r2-app-publisher.js';
import { UsageLedger } from './usage-ledger.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

const MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

test('legacy 5c4c13a gateway SQLite schemas migrate cleanly on startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-legacy-sqlite-'));
  try {
    // 1. Legacy v1 UsageLedger (reported_cost_decimal + next_reconcile_at, no cost_micros/reconcile_next_at)
    const usagePath = join(dir, 'enbox-usage.sqlite');
    {
      const db = new DatabaseSync(usagePath);
      db.exec(`
        CREATE TABLE usage_attempts(
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL,
          operation_id TEXT NOT NULL, purpose TEXT NOT NULL, requested_model TEXT NOT NULL, actual_model TEXT,
          provider TEXT NOT NULL DEFAULT 'openrouter', streaming INTEGER NOT NULL, started_at TEXT NOT NULL,
          received_at TEXT, finished_at TEXT,
          status TEXT NOT NULL CHECK(status IN('pending','completed','failed','cancelled','unknown')),
          generation_id TEXT, observed_generation_id TEXT, duplicate_of TEXT, usage_json TEXT,
          provider_stats_json TEXT, reported_cost_decimal TEXT, cost_source TEXT, input_tokens INTEGER,
          output_tokens INTEGER, cached_input_tokens INTEGER, noncached_input_tokens INTEGER,
          reasoning_tokens INTEGER, http_status INTEGER,
          reconciliation TEXT NOT NULL DEFAULT 'none', next_reconcile_at TEXT,
          reconcile_attempts INTEGER NOT NULL DEFAULT 0, last_reconcile_error TEXT
        ) STRICT;
        PRAGMA user_version=1;
      `);
      db.prepare(`
        INSERT INTO usage_attempts(id, account_id, operation_id, purpose, requested_model, streaming, started_at, status, reported_cost_decimal)
        VALUES('u1', 'did:dht:alice', 'op1', 'chat', 'model-x', 0, '2026-12-20T00:00:00.000Z', 'completed', '0.0125')
      `).run();
      db.close();
    }
    const usage = new UsageLedger({ path: usagePath });
    assert.equal(usage.accountSpentMicros('did:dht:alice'), 12_500);
    const newId = usage.begin({
      accountId: 'did:dht:alice',
      operationId: 'op2',
      purpose: 'chat',
      requestedModel: 'model-x',
      streaming: false,
    });
    assert.ok(newId);
    usage.close();

    // 2. Legacy FleetLedger (fleet_machines with tier TEXT NOT NULL)
    const fleetPath = join(dir, 'enbox-fleet.sqlite');
    {
      const db = new DatabaseSync(fleetPath);
      db.exec(`
        CREATE TABLE fleet_machines (
          account_id TEXT PRIMARY KEY,
          tier TEXT NOT NULL,
          machine_id TEXT NOT NULL,
          volume_id TEXT NOT NULL,
          region TEXT NOT NULL,
          status TEXT NOT NULL,
          active_compute_seconds INTEGER NOT NULL DEFAULT 0,
          active_started_at TEXT,
          internal_url TEXT,
          enclave_public_key_jwk TEXT,
          coordinator_public_key_jwk TEXT,
          enclave_attestation_json TEXT,
          updated_at TEXT NOT NULL
        );
        INSERT INTO fleet_machines(account_id, tier, machine_id, volume_id, region, status, updated_at)
        VALUES('did:dht:alice', 'standard', 'cf-wkr-1', 'vol-1', 'iad', 'suspended', '2026-12-20T00:00:00.000Z');
      `);
      db.close();
    }
    const fleet = new FleetLedger({ path: fleetPath });
    assert.equal(fleet.getMachine('did:dht:alice')?.machineId, 'cf-wkr-1');
    const bob = fleet.ensureMachine('did:dht:bob');
    assert.equal(bob.accountId, 'did:dht:bob');
    fleet.close();

    // 3. Legacy R2AppPublisher (app_generations with last_slug + separate app_slugs table)
    const pubPath = join(dir, 'publications.sqlite');
    {
      const db = new DatabaseSync(pubPath);
      db.exec(`
        CREATE TABLE app_slugs (
          slug TEXT PRIMARY KEY,
          owner_did TEXT NOT NULL,
          app_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(owner_did, app_id)
        );
        CREATE TABLE app_generations (
          owner_did TEXT NOT NULL,
          app_id TEXT NOT NULL,
          generation INTEGER NOT NULL DEFAULT 0,
          deleted_generation INTEGER NOT NULL DEFAULT 0,
          last_slug TEXT NOT NULL DEFAULT '',
          active_generation INTEGER NOT NULL DEFAULT 0,
          active_deployment_id TEXT NOT NULL DEFAULT '',
          active_version_id TEXT NOT NULL DEFAULT '',
          active_url TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (owner_did, app_id)
        );
        INSERT INTO app_slugs(slug, owner_did, app_id, created_at)
        VALUES('sunny-otter', 'did:dht:alice', 'app-1', '2026-12-20T00:00:00.000Z');
        INSERT INTO app_generations(owner_did, app_id, generation, last_slug, active_generation, active_deployment_id, active_version_id, active_url, updated_at)
        VALUES('did:dht:alice', 'app-1', 2, 'sunny-otter', 2, 'dep-2', 'v2', 'https://sunny-otter.on.briand.app', '2026-12-20T00:00:00.000Z');
      `);
      db.close();
    }
    const publisher = new R2AppPublisher({
      path: pubPath,
      ownershipSecret: MASTER_KEY,
    });
    const current = await publisher.currentDeployment('did:dht:alice', 'app-1');
    assert.equal(current?.deleted, false);
    assert.equal(current?.versionId, 'v2');
    assert.equal(current?.url, 'https://sunny-otter.on.briand.app');
    publisher.close();
    {
      const db = new DatabaseSync(pubPath);
      const row = db
        .prepare('SELECT slug FROM app_generations WHERE owner_did=? AND app_id=?')
        .get('did:dht:alice', 'app-1') as { slug?: string } | undefined;
      assert.equal(row?.slug, 'sunny-otter');
      db.close();
    }

    // 4. Legacy OAuthIssuer DB (legacy [0x01] sealed issuer key, sealed_connector_delegates, split wallet_transactions)
    const oauthPath = join(dir, 'enbox-oauth.sqlite');
    {
      const db = new DatabaseSync(oauthPath);
      const keyBytes = Buffer.from(MASTER_KEY, 'utf8');
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const publicJwk = publicKey.export({ format: 'jwk' });
      const privateJwk = privateKey.export({ format: 'jwk' });
      const legacyIssuerKey = packHkdfEnvelope(
        keyBytes,
        Buffer.from(
          JSON.stringify({
            kid: 'legacy-kid-1',
            publicKeyJwk: publicJwk,
            privateKeyJwk: privateJwk,
            createdAt: '2026-12-20T00:00:00.000Z',
          }),
          'utf8',
        ),
        {
          magic: Buffer.from([0x01]),
          info: 'enbox-oauth-issuer-ed25519-key:v1',
          aad: 'oauth-issuer-ed25519-key:v1',
        },
      );
      const legacyDelegate = sealWithHkdf(
        keyBytes,
        Buffer.from(
          JSON.stringify({
            ownerDid: 'did:dht:alice',
            entryId: 'entry-1',
            clientId: 'client-1',
            grantGeneration: 1,
            allowedProtocols: ['https://briand.app/modules/notes/v1'],
            allowedMemoryScopes: ['general'],
            sealedAt: '2026-12-20T00:00:00.000Z',
          }),
          'utf8',
        ),
        {
          info: 'enbox-wallet-oauth-sealer-v1\x00did:dht:alice\x00entry-1\x001',
          aad: 'did:dht:alice\x00entry-1\x001',
        },
      );
      db.exec(`
        CREATE TABLE oauth_issuer_keys (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          kid TEXT NOT NULL,
          public_jwk_json TEXT NOT NULL,
          sealed_key BLOB NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE sealed_connector_delegates (
          owner_did TEXT NOT NULL,
          entry_id TEXT NOT NULL,
          grant_generation INTEGER NOT NULL,
          salt_hex TEXT NOT NULL,
          iv_hex TEXT NOT NULL,
          tag_hex TEXT NOT NULL,
          ciphertext_hex TEXT NOT NULL,
          sealed_at TEXT NOT NULL,
          PRIMARY KEY (owner_did, entry_id)
        );
        CREATE TABLE wallet_transactions (
          transaction_id TEXT PRIMARY KEY,
          mode TEXT NOT NULL CHECK (mode IN ('delegate-read')),
          status TEXT NOT NULL,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          public_meta_json TEXT NOT NULL
        );
        CREATE TABLE wallet_transport_indexes (
          transaction_id TEXT NOT NULL REFERENCES wallet_transactions(transaction_id),
          authorize_handle_hash TEXT NOT NULL UNIQUE,
          callback_state_hash TEXT NOT NULL UNIQUE,
          challenge_hash TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (transaction_id)
        );
      `);
      db.prepare(
        `INSERT INTO oauth_issuer_keys(singleton, kid, public_jwk_json, sealed_key, created_at) VALUES(1, 'legacy-kid-1', '{}', ?, '2026-12-20T00:00:00.000Z')`,
      ).run(legacyIssuerKey);
      db.prepare(`
        INSERT INTO sealed_connector_delegates(owner_did, entry_id, grant_generation, salt_hex, iv_hex, tag_hex, ciphertext_hex, sealed_at)
        VALUES('did:dht:alice', 'entry-1', 1, ?, ?, ?, ?, '2026-12-20T00:00:00.000Z')
      `).run(
        legacyDelegate.salt.toString('hex'),
        legacyDelegate.iv.toString('hex'),
        legacyDelegate.tag.toString('hex'),
        legacyDelegate.ciphertext.toString('hex'),
      );
      db.close();
    }
    const issuer = new OAuthIssuer({
      dbPath: oauthPath,
      masterKey: MASTER_KEY,
      production: true,
      issuerUrl: 'https://api.briand.app',
    });
    assert.equal((await issuer.getIssuerKeys()).kid, 'legacy-kid-1');
    const unsealed = await issuer.sealer.unsealDelegate('did:dht:alice', 'entry-1', 1);
    assert.equal(unsealed?.clientId, 'client-1');
    issuer.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
