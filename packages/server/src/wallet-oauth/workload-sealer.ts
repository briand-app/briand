import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openWithHkdf, packHkdfEnvelope, sealWithHkdf, unpackHkdfEnvelope } from '../crypto-seal.js';
import { openSecureSqliteDatabase } from '../sqlite.js';
import type { PortableDid } from '@enbox/dids';
import type { ModulePermissionRequest } from '@enbox/auth';
import type { DataEncodedRecordsWriteMessage } from '@enbox/dwn-sdk-js';
import {
  sealDelegatedSessionForMachine,
  type SealedMachineDelegatedSessionEnvelope,
} from '@briand/shared/capability-contract';

export type EnboxConnectGrant = DataEncodedRecordsWriteMessage;

export interface SessionRevocationEntry {
  grantId: string;
  revocationGrantId: string;
}

export interface SealedDelegatedSessionPayload {
  ownerDid: string;
  providerDid?: string;
  delegatePortableDid?: PortableDid;
  delegateGrants?: EnboxConnectGrant[];
  sessionRevocations?: SessionRevocationEntry[];
  dwnEndpoints: string[];
  scopeProtocols: string[];
  /** Authored definitions used by the browser's grant request, sealed to the worker. */
  moduleRequests?: ModulePermissionRequest[];
  createdAt: string;
}

export interface SealedIssuerSigningKeyPayload {
  kid: string;
  privateKeyJwk: JsonWebKey;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  createdAt: string;
}

export interface SealedDelegatePayload {
  ownerDid: string;
  entryId: string;
  clientId: string;
  grantGeneration: number;
  allowedProtocols: string[];
  allowedMemoryScopes: string[];
  session?: SealedDelegatedSessionPayload;
  /**
   * When sealed to the owner's isolated Worker Machine (`Option A2 + U4`), the Gateway
   * strips `session` (private keys and grants) and stores ONLY this P-256 ECDH-ES envelope
   * encrypted to the user's VM `enclavePublicKeyJwk`.
   */
  enclaveDelegatedEnvelope?: SealedMachineDelegatedSessionEnvelope;
  sealedAt: string;
}

export interface EnclaveDelegatedSessionBridge {
  resolveOwnerEnclaveKey(ownerDid: string): Promise<
    | {
        machineId: string;
        enclavePublicKeyJwk: JsonWebKey;
      }
    | undefined
  >;
  storeMachineDelegatedSession(input: {
    ownerDid: string;
    contextId: string;
    grantGeneration: number;
    allowedProtocols: string[];
    envelope: SealedMachineDelegatedSessionEnvelope;
  }): Promise<void>;
  evictMachineDelegatedSession(ownerDid: string, contextId: string): Promise<void>;
}

export interface WorkloadKeySealer {
  sealDelegate(payload: SealedDelegatePayload): Promise<void>;
  unsealDelegate(
    ownerDid: string,
    entryId: string,
    expectedGrantGeneration: number,
  ): Promise<SealedDelegatePayload | undefined>;
  hasDelegate(ownerDid: string, entryId: string, expectedGrantGeneration: number): boolean;
  deleteDelegate(ownerDid: string, entryId: string): void;
  setEnclaveSessionBridge?(bridge?: EnclaveDelegatedSessionBridge): void;
  sealIssuerKey?(payload: SealedIssuerSigningKeyPayload): Buffer;
  unsealIssuerKey?(sealed: Uint8Array): SealedIssuerSigningKeyPayload;
  getMasterKeyBytes?(): Buffer;
  close(): void;
}

const ISSUER_KEY_INFO = 'enbox-oauth-issuer-key-v1';
const ISSUER_KEY_AAD = 'enbox-oauth-issuer-signing-key-singleton';
const ENVELOPE_MAGIC = Buffer.from('ENBXK1', 'ascii');
const LEGACY_ISSUER_KEY_INFO = 'enbox-oauth-issuer-ed25519-key:v1';
const LEGACY_ISSUER_KEY_AAD = 'oauth-issuer-ed25519-key:v1';
const LEGACY_ENVELOPE_MAGIC = Buffer.from([0x01]);

/**
 * Encrypts per-connector delegated credentials and OAuth issuer signing keys at rest
 * using HKDF-SHA256 derived AES-256-GCM keys bound to (ownerDid, entryId, grantGeneration) AAD.
 */
export class HkdfSqliteWorkloadSealer implements WorkloadKeySealer {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly masterKey: Buffer;
  private enclaveBridge?: EnclaveDelegatedSessionBridge;

  private readonly upsertDelegateStmt: StatementSync;
  private readonly selectDelegateStmt: StatementSync;
  private readonly selectGenerationStmt: StatementSync;
  private readonly deleteDelegateStmt: StatementSync;

  constructor(
    options: {
      db?: DatabaseSync;
      dbPath?: string;
      masterKey?: string;
      production?: boolean;
      enclaveBridge?: EnclaveDelegatedSessionBridge;
    } = {},
  ) {
    const production = options.production ?? process.env.NODE_ENV === 'production';
    const rawKey = options.masterKey ?? process.env.ENBOX_OAUTH_MASTER_KEY;
    if (production && (!rawKey || Buffer.byteLength(rawKey, 'utf8') < 32)) {
      throw new Error('ENBOX_OAUTH_MASTER_KEY (>= 32 bytes) is required in production.');
    }
    const effectiveKey = rawKey || 'enbox-dev-only-oauth-master-key-32-bytes-minimum!!';
    if (Buffer.byteLength(effectiveKey, 'utf8') < 32) {
      throw new Error('ENBOX_OAUTH_MASTER_KEY must be at least 32 bytes.');
    }
    this.masterKey = Buffer.from(effectiveKey, 'utf8');
    this.enclaveBridge = options.enclaveBridge;

    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    } else {
      this.db = openSecureSqliteDatabase(options.dbPath || ':memory:');
      this.ownsDb = true;
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sealed_delegates (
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
    `);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sealed_connector_delegates'").get()) {
      this.db.exec(`
        INSERT OR IGNORE INTO sealed_delegates (
          owner_did, entry_id, grant_generation, salt_hex, iv_hex, tag_hex, ciphertext_hex, sealed_at
        )
        SELECT owner_did, entry_id, grant_generation, salt_hex, iv_hex, tag_hex, ciphertext_hex, sealed_at
        FROM sealed_connector_delegates;
        DROP TABLE sealed_connector_delegates;
      `);
    }

    this.upsertDelegateStmt = this.db.prepare(`
      INSERT INTO sealed_delegates (
        owner_did, entry_id, grant_generation, salt_hex, iv_hex, tag_hex, ciphertext_hex, sealed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_did, entry_id) DO UPDATE SET
        grant_generation = excluded.grant_generation,
        salt_hex = excluded.salt_hex,
        iv_hex = excluded.iv_hex,
        tag_hex = excluded.tag_hex,
        ciphertext_hex = excluded.ciphertext_hex,
        sealed_at = excluded.sealed_at
    `);
    this.selectDelegateStmt = this.db.prepare(`SELECT * FROM sealed_delegates WHERE owner_did = ? AND entry_id = ?`);
    this.selectGenerationStmt = this.db.prepare(
      `SELECT grant_generation FROM sealed_delegates WHERE owner_did = ? AND entry_id = ?`,
    );
    this.deleteDelegateStmt = this.db.prepare(`DELETE FROM sealed_delegates WHERE owner_did = ? AND entry_id = ?`);
  }

  getMasterKeyBytes(): Buffer {
    return Buffer.from(this.masterKey);
  }

  setEnclaveSessionBridge(bridge?: EnclaveDelegatedSessionBridge): void {
    this.enclaveBridge = bridge;
  }

  private delegateInfo(ownerDid: string, entryId: string, grantGeneration: number): string {
    return `enbox-delegate-v1:${ownerDid}:${entryId}:${grantGeneration}`;
  }

  private buildAad(ownerDid: string, entryId: string, grantGeneration: number): string {
    return `${ownerDid}\0${entryId}\0${grantGeneration}`;
  }

  async sealDelegate(payload: SealedDelegatePayload): Promise<void> {
    let normalized: SealedDelegatePayload = payload;
    const session = payload.session;

    if (this.enclaveBridge && session?.delegatePortableDid && session.delegateGrants?.length) {
      const targetMachine = await this.enclaveBridge.resolveOwnerEnclaveKey(payload.ownerDid);
      if (targetMachine?.enclavePublicKeyJwk) {
        const enclaveEnvelope = await sealDelegatedSessionForMachine({
          ownerDid: payload.ownerDid,
          machineId: targetMachine.machineId,
          contextId: payload.entryId,
          grantGeneration: payload.grantGeneration,
          sessionPayload: session as unknown as Record<string, unknown>,
          machinePublicKeyJwk: targetMachine.enclavePublicKeyJwk,
        });
        await this.enclaveBridge.storeMachineDelegatedSession({
          ownerDid: payload.ownerDid,
          contextId: payload.entryId,
          grantGeneration: payload.grantGeneration,
          allowedProtocols: payload.allowedProtocols,
          envelope: enclaveEnvelope,
        });
        // Strip raw delegate private keys and grants before persisting to Gateway SQLite.
        normalized = {
          ownerDid: payload.ownerDid,
          entryId: payload.entryId,
          clientId: payload.clientId,
          grantGeneration: payload.grantGeneration,
          allowedProtocols: payload.allowedProtocols,
          allowedMemoryScopes: payload.allowedMemoryScopes,
          enclaveDelegatedEnvelope: enclaveEnvelope,
          sealedAt: payload.sealedAt,
        };
      }
    }

    const plaintext = Buffer.from(JSON.stringify(normalized), 'utf8');
    const { salt, iv, tag, ciphertext } = sealWithHkdf(this.masterKey, plaintext, {
      info: this.delegateInfo(normalized.ownerDid, normalized.entryId, normalized.grantGeneration),
      aad: this.buildAad(normalized.ownerDid, normalized.entryId, normalized.grantGeneration),
    });
    plaintext.fill(0);

    this.upsertDelegateStmt.run(
      normalized.ownerDid,
      normalized.entryId,
      normalized.grantGeneration,
      salt.toString('hex'),
      iv.toString('hex'),
      tag.toString('hex'),
      ciphertext.toString('hex'),
      normalized.sealedAt,
    );
  }

  hasDelegate(ownerDid: string, entryId: string, expectedGrantGeneration: number): boolean {
    const row = this.selectGenerationStmt.get(ownerDid, entryId) as { grant_generation?: number } | undefined;
    return !!row && Number(row.grant_generation) === expectedGrantGeneration;
  }

  async unsealDelegate(
    ownerDid: string,
    entryId: string,
    expectedGrantGeneration: number,
  ): Promise<SealedDelegatePayload | undefined> {
    const row = this.selectDelegateStmt.get(ownerDid, entryId) as Record<string, string | number> | undefined;
    if (!row) return undefined;
    const generation = Number(row.grant_generation);
    if (generation !== expectedGrantGeneration) return undefined;

    const parts = {
      salt: Buffer.from(String(row.salt_hex), 'hex'),
      iv: Buffer.from(String(row.iv_hex), 'hex'),
      tag: Buffer.from(String(row.tag_hex), 'hex'),
      ciphertext: Buffer.from(String(row.ciphertext_hex), 'hex'),
    };
    const aad = this.buildAad(ownerDid, entryId, generation);
    let decrypted: Buffer;
    try {
      decrypted = openWithHkdf(this.masterKey, parts, {
        info: this.delegateInfo(ownerDid, entryId, generation),
        aad,
      });
    } catch {
      decrypted = openWithHkdf(this.masterKey, parts, {
        info: `enbox-wallet-oauth-sealer-v1\0${ownerDid}\0${entryId}\0${generation}`,
        aad,
      });
    }
    const parsed = JSON.parse(decrypted.toString('utf8')) as SealedDelegatePayload & {
      delegatedSession?: SealedDelegatedSessionPayload;
    };
    if (!parsed.session && parsed.delegatedSession) {
      parsed.session = parsed.delegatedSession;
    }
    return parsed;
  }

  deleteDelegate(ownerDid: string, entryId: string): void {
    this.deleteDelegateStmt.run(ownerDid, entryId);
    if (this.enclaveBridge) {
      void this.enclaveBridge.evictMachineDelegatedSession(ownerDid, entryId).catch(() => {});
    }
  }

  sealIssuerKey(payload: SealedIssuerSigningKeyPayload): Buffer {
    return packHkdfEnvelope(this.masterKey, Buffer.from(JSON.stringify(payload), 'utf8'), {
      magic: ENVELOPE_MAGIC,
      info: ISSUER_KEY_INFO,
      aad: ISSUER_KEY_AAD,
    });
  }

  unsealIssuerKey(sealed: Uint8Array): SealedIssuerSigningKeyPayload {
    try {
      const plaintext = unpackHkdfEnvelope(this.masterKey, sealed, {
        magic: ENVELOPE_MAGIC,
        info: ISSUER_KEY_INFO,
        aad: ISSUER_KEY_AAD,
        headerError: 'Invalid sealed OAuth issuer signing key envelope.',
      });
      return JSON.parse(plaintext.toString('utf8')) as SealedIssuerSigningKeyPayload;
    } catch (err) {
      if (sealed.byteLength > 1 && sealed[0] === 0x01) {
        const plaintext = unpackHkdfEnvelope(this.masterKey, sealed, {
          magic: LEGACY_ENVELOPE_MAGIC,
          info: LEGACY_ISSUER_KEY_INFO,
          aad: LEGACY_ISSUER_KEY_AAD,
          headerError: 'Invalid sealed OAuth issuer signing key envelope.',
        });
        return JSON.parse(plaintext.toString('utf8')) as SealedIssuerSigningKeyPayload;
      }
      throw err;
    }
  }

  close(): void {
    this.masterKey.fill(0);
    if (this.ownsDb) this.db.close();
  }
}
