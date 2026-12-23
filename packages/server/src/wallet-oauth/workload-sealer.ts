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
  delegatedGrant?: Record<string, unknown>;
  delegateGrant?: Record<string, unknown>;
  providerDid?: string;
  delegatePortableDid?: PortableDid;
  delegateGrants?: EnboxConnectGrant[];
  sessionRevocations?: SessionRevocationEntry[];
  dwnEndpoints?: string[];
  scopeProtocols?: string[];
  delegatedSession?: SealedDelegatedSessionPayload;
  /**
   * When sealed to the owner's isolated Worker Machine (`Option A2 + U4`), the Gateway
   * strips `delegatePortableDid` private keys and stores ONLY this P-256 ECDH-ES envelope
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
  updateDelegateAllowedProtocols?(
    ownerDid: string,
    entryId: string,
    expectedGrantGeneration: number,
    allowedProtocols: string[],
  ): Promise<void>;
  deleteDelegate(ownerDid: string, entryId: string): void;
  setEnclaveSessionBridge?(bridge?: EnclaveDelegatedSessionBridge): void;
  sealIssuerKey?(payload: SealedIssuerSigningKeyPayload): Buffer;
  unsealIssuerKey?(sealed: Uint8Array): SealedIssuerSigningKeyPayload;
  getMasterKeyBytes?(): Buffer;
  close(): void;
}

const DEFAULT_DEV_MASTER_KEY = 'enbox-dev-only-oauth-master-key-32-bytes-minimum!!';
const ISSUER_KEY_INFO = 'enbox-oauth-issuer-ed25519-key:v1';
const ISSUER_KEY_AAD = 'oauth-issuer-ed25519-key:v1';
const ENVELOPE_MAGIC = Buffer.from([0x01]);

export class HkdfSqliteWorkloadSealer implements WorkloadKeySealer {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly masterKey: Buffer;
  private enclaveBridge?: EnclaveDelegatedSessionBridge;
  private readonly upsertDelegateStmt: StatementSync;
  private readonly selectGenerationStmt: StatementSync;
  private readonly selectDelegateStmt: StatementSync;
  private readonly deleteDelegateStmt: StatementSync;

  constructor(
    options: {
      db?: DatabaseSync;
      path?: string;
      masterKey?: string;
      production?: boolean;
      enclaveBridge?: EnclaveDelegatedSessionBridge;
    } = {},
  ) {
    this.enclaveBridge = options.enclaveBridge;
    const rawKey = options.masterKey ?? process.env.ENBOX_OAUTH_MASTER_KEY;
    if (options.production && (!rawKey || Buffer.byteLength(rawKey, 'utf8') < 32)) {
      throw new Error('Production requires ENBOX_OAUTH_MASTER_KEY of at least 32 bytes.');
    }
    if (!options.production && rawKey && Buffer.byteLength(rawKey, 'utf8') < 32) {
      throw new Error('ENBOX_OAUTH_MASTER_KEY must be at least 32 bytes when specified.');
    }
    this.masterKey = Buffer.from(!options.production && !rawKey ? DEFAULT_DEV_MASTER_KEY : rawKey!, 'utf8');
    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      this.db = openSecureSqliteDatabase(options.path || ':memory:');
      this.ownsDb = true;
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sealed_connector_delegates (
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
    this.upsertDelegateStmt = this.db.prepare(`
      INSERT INTO sealed_connector_delegates (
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
    this.selectGenerationStmt = this.db.prepare(
      `SELECT grant_generation FROM sealed_connector_delegates WHERE owner_did = ? AND entry_id = ?`,
    );
    this.selectDelegateStmt = this.db.prepare(
      `SELECT * FROM sealed_connector_delegates WHERE owner_did = ? AND entry_id = ?`,
    );
    this.deleteDelegateStmt = this.db.prepare(
      `DELETE FROM sealed_connector_delegates WHERE owner_did = ? AND entry_id = ?`,
    );
  }

  getMasterKeyBytes(): Buffer {
    return Buffer.from(this.masterKey);
  }

  setEnclaveSessionBridge(bridge?: EnclaveDelegatedSessionBridge): void {
    this.enclaveBridge = bridge;
  }

  private delegateInfo(ownerDid: string, entryId: string, grantGeneration: number): string {
    return `enbox-wallet-oauth-sealer-v1\0${ownerDid}\0${entryId}\0${grantGeneration}`;
  }

  private buildAad(ownerDid: string, entryId: string, grantGeneration: number): string {
    return `${ownerDid}\0${entryId}\0${grantGeneration}`;
  }

  async sealDelegate(payload: SealedDelegatePayload): Promise<void> {
    let normalized: SealedDelegatePayload = {
      ...payload,
      delegatedGrant: payload.delegatedGrant ?? payload.delegateGrant ?? {},
    };

    const delegatePortableDid = payload.delegatePortableDid ?? payload.delegatedSession?.delegatePortableDid;
    const delegateGrants = payload.delegateGrants ?? payload.delegatedSession?.delegateGrants;

    if (this.enclaveBridge && delegatePortableDid && delegateGrants && delegateGrants.length > 0) {
      const targetMachine = await this.enclaveBridge.resolveOwnerEnclaveKey(payload.ownerDid);
      if (targetMachine?.enclavePublicKeyJwk) {
        const sensitiveSession: SealedDelegatedSessionPayload = {
          ownerDid: payload.ownerDid,
          providerDid: payload.providerDid ?? payload.delegatedSession?.providerDid,
          delegatePortableDid,
          delegateGrants,
          sessionRevocations: payload.sessionRevocations ?? payload.delegatedSession?.sessionRevocations ?? [],
          dwnEndpoints: payload.dwnEndpoints ?? payload.delegatedSession?.dwnEndpoints ?? [],
          scopeProtocols:
            payload.scopeProtocols ?? payload.delegatedSession?.scopeProtocols ?? payload.allowedProtocols,
          createdAt: payload.delegatedSession?.createdAt ?? payload.sealedAt,
        };
        const enclaveEnvelope = await sealDelegatedSessionForMachine({
          ownerDid: payload.ownerDid,
          machineId: targetMachine.machineId,
          contextId: payload.entryId,
          grantGeneration: payload.grantGeneration,
          sessionPayload: sensitiveSession as unknown as Record<string, unknown>,
          machinePublicKeyJwk: targetMachine.enclavePublicKeyJwk,
        });
        await this.enclaveBridge.storeMachineDelegatedSession({
          ownerDid: payload.ownerDid,
          contextId: payload.entryId,
          grantGeneration: payload.grantGeneration,
          allowedProtocols: payload.allowedProtocols,
          envelope: enclaveEnvelope,
        });
        // Strip raw delegate private keys and grants before persisting to Gateway SQLite!
        normalized = {
          ownerDid: payload.ownerDid,
          entryId: payload.entryId,
          clientId: payload.clientId,
          grantGeneration: payload.grantGeneration,
          allowedProtocols: payload.allowedProtocols,
          allowedMemoryScopes: payload.allowedMemoryScopes,
          delegatedGrant: normalized.delegatedGrant,
          providerDid: payload.providerDid ?? payload.delegatedSession?.providerDid,
          dwnEndpoints: payload.dwnEndpoints ?? payload.delegatedSession?.dwnEndpoints,
          scopeProtocols: payload.scopeProtocols ?? payload.delegatedSession?.scopeProtocols,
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

    const decrypted = openWithHkdf(
      this.masterKey,
      {
        salt: Buffer.from(String(row.salt_hex), 'hex'),
        iv: Buffer.from(String(row.iv_hex), 'hex'),
        tag: Buffer.from(String(row.tag_hex), 'hex'),
        ciphertext: Buffer.from(String(row.ciphertext_hex), 'hex'),
      },
      {
        info: this.delegateInfo(ownerDid, entryId, generation),
        aad: this.buildAad(ownerDid, entryId, generation),
      },
    );
    return JSON.parse(decrypted.toString('utf8')) as SealedDelegatePayload;
  }

  async updateDelegateAllowedProtocols(
    ownerDid: string,
    entryId: string,
    expectedGrantGeneration: number,
    allowedProtocols: string[],
  ): Promise<void> {
    const existing = await this.unsealDelegate(ownerDid, entryId, expectedGrantGeneration);
    if (!existing) return;
    const nextAllowed = [...allowedProtocols];
    const allowedSet = new Set(nextAllowed);
    const nextScopeProtocols = existing.scopeProtocols?.filter(uri => allowedSet.has(uri));
    const nextDelegatedSession = existing.delegatedSession
      ? {
          ...existing.delegatedSession,
          scopeProtocols: existing.delegatedSession.scopeProtocols.filter(uri => allowedSet.has(uri)),
        }
      : undefined;
    const updated: SealedDelegatePayload = {
      ...existing,
      allowedProtocols: nextAllowed,
      ...(nextScopeProtocols ? { scopeProtocols: nextScopeProtocols } : {}),
      ...(nextDelegatedSession ? { delegatedSession: nextDelegatedSession } : {}),
    };

    const plaintext = Buffer.from(JSON.stringify(updated), 'utf8');
    const { salt, iv, tag, ciphertext } = sealWithHkdf(this.masterKey, plaintext, {
      info: this.delegateInfo(updated.ownerDid, updated.entryId, updated.grantGeneration),
      aad: this.buildAad(updated.ownerDid, updated.entryId, updated.grantGeneration),
    });
    plaintext.fill(0);
    this.upsertDelegateStmt.run(
      updated.ownerDid,
      updated.entryId,
      updated.grantGeneration,
      salt.toString('hex'),
      iv.toString('hex'),
      tag.toString('hex'),
      ciphertext.toString('hex'),
      updated.sealedAt,
    );

    if (this.enclaveBridge && updated.enclaveDelegatedEnvelope) {
      try {
        await this.enclaveBridge.storeMachineDelegatedSession({
          ownerDid,
          contextId: entryId,
          grantGeneration: expectedGrantGeneration,
          allowedProtocols: nextAllowed,
          envelope: updated.enclaveDelegatedEnvelope,
        });
      } catch {
        // Fail closed if the worker rejected same-generation protocol narrowing (e.g. older worker):
        // evict the stale broader session so revoked modules cannot stay authorized on the enclave.
        await this.enclaveBridge.evictMachineDelegatedSession(ownerDid, entryId).catch(() => {});
      }
    }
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
    const plaintext = unpackHkdfEnvelope(this.masterKey, sealed, {
      magic: ENVELOPE_MAGIC,
      info: ISSUER_KEY_INFO,
      aad: ISSUER_KEY_AAD,
      headerError: 'Invalid sealed OAuth issuer signing key envelope.',
    });
    return JSON.parse(plaintext.toString('utf8')) as SealedIssuerSigningKeyPayload;
  }

  close(): void {
    this.masterKey.fill(0);
    if (this.ownsDb) this.db.close();
  }
}
