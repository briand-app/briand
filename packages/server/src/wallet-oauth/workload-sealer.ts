import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { PortableDid } from '@enbox/dids';
import type { ModulePermissionRequest } from '@enbox/auth';
import type { DataEncodedRecordsWriteMessage } from '@enbox/dwn-sdk-js';
import {
  sealDelegatedSessionForMachine,
  sealWorkerIdentityForMachine,
  unsealDelegatedSessionInMachine,
  unsealWorkerIdentityInMachine,
  type SealedMachineDelegatedSessionEnvelope,
  type SealedWorkerVaultEnvelope,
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
  deleteDelegate(ownerDid: string, entryId: string): void;
  setEnclaveSessionBridge?(bridge?: EnclaveDelegatedSessionBridge): void;
  sealIssuerKey?(payload: SealedIssuerSigningKeyPayload): Buffer;
  unsealIssuerKey?(sealed: Uint8Array): SealedIssuerSigningKeyPayload;
  sealDelegatedSession?(contextId: string, payload: SealedDelegatedSessionPayload): Buffer;
  unsealDelegatedSession?(contextId: string, sealed: Uint8Array): SealedDelegatedSessionPayload;
  getMasterKeyBytes?(): Buffer;
  close(): void;
}

const DEFAULT_DEV_MASTER_KEY = 'enbox-dev-only-oauth-master-key-32-bytes-minimum!!';
const ISSUER_KEY_AAD = Buffer.from('oauth-issuer-ed25519-key:v1', 'utf8');
const ENVELOPE_VERSION = 0x01;

export class HkdfSqliteWorkloadSealer implements WorkloadKeySealer {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly masterKey: Buffer;
  private enclaveBridge?: EnclaveDelegatedSessionBridge;
  private readonly upsertDelegateStmt: StatementSync;
  private readonly selectGenerationStmt: StatementSync;
  private readonly selectDelegateStmt: StatementSync;
  private readonly deleteDelegateStmt: StatementSync;

  constructor(options: {
    db?: DatabaseSync;
    path?: string;
    masterKey?: string;
    production?: boolean;
    enclaveBridge?: EnclaveDelegatedSessionBridge;
  } = {}) {
    this.enclaveBridge = options.enclaveBridge;
    const rawKey = options.masterKey ?? process.env.ENBOX_OAUTH_MASTER_KEY;
    if (options.production && (!rawKey || Buffer.byteLength(rawKey, 'utf8') < 32)) {
      throw new Error('Production requires ENBOX_OAUTH_MASTER_KEY of at least 32 bytes.');
    }
    if (!options.production && rawKey && Buffer.byteLength(rawKey, 'utf8') < 32) {
      throw new Error('ENBOX_OAUTH_MASTER_KEY must be at least 32 bytes when specified.');
    }
    this.masterKey = Buffer.from(
      !options.production && !rawKey ? DEFAULT_DEV_MASTER_KEY : rawKey!,
      'utf8',
    );
    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      this.db = new DatabaseSync(options.path || ':memory:');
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

  private deriveAesKey(
    ownerDid: string,
    entryId: string,
    grantGeneration: number,
    salt: Buffer,
  ): Buffer {
    const info = Buffer.from(
      `enbox-wallet-oauth-sealer-v1\0${ownerDid}\0${entryId}\0${grantGeneration}`,
      'utf8',
    );
    return Buffer.from(hkdfSync('sha256', this.masterKey, salt, info, 32));
  }

  private buildAad(ownerDid: string, entryId: string, grantGeneration: number): Buffer {
    return Buffer.from(`${ownerDid}\0${entryId}\0${grantGeneration}`, 'utf8');
  }

  async sealDelegate(payload: SealedDelegatePayload): Promise<void> {
    let normalized: SealedDelegatePayload = {
      ...payload,
      delegatedGrant: payload.delegatedGrant ?? payload.delegateGrant ?? {},
    };

    const delegatePortableDid =
      payload.delegatePortableDid ?? payload.delegatedSession?.delegatePortableDid;
    const delegateGrants =
      payload.delegateGrants ?? payload.delegatedSession?.delegateGrants;

    if (this.enclaveBridge && delegatePortableDid && delegateGrants && delegateGrants.length > 0) {
      const targetMachine = await this.enclaveBridge.resolveOwnerEnclaveKey(payload.ownerDid);
      if (targetMachine?.enclavePublicKeyJwk) {
        const sensitiveSession: SealedDelegatedSessionPayload = {
          ownerDid: payload.ownerDid,
          providerDid: payload.providerDid ?? payload.delegatedSession?.providerDid,
          delegatePortableDid,
          delegateGrants,
          sessionRevocations:
            payload.sessionRevocations ?? payload.delegatedSession?.sessionRevocations ?? [],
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

    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = this.deriveAesKey(
      normalized.ownerDid,
      normalized.entryId,
      normalized.grantGeneration,
      salt,
    );
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(this.buildAad(normalized.ownerDid, normalized.entryId, normalized.grantGeneration));
    const plaintext = Buffer.from(JSON.stringify(normalized), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    plaintext.fill(0);
    key.fill(0);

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
    const row = this.selectGenerationStmt.get(ownerDid, entryId) as
      | { grant_generation?: number }
      | undefined;
    return !!row && Number(row.grant_generation) === expectedGrantGeneration;
  }

  async unsealDelegate(
    ownerDid: string,
    entryId: string,
    expectedGrantGeneration: number,
  ): Promise<SealedDelegatePayload | undefined> {
    const row = this.selectDelegateStmt.get(ownerDid, entryId) as
      | Record<string, string | number>
      | undefined;
    if (!row) return undefined;
    const generation = Number(row.grant_generation);
    if (generation !== expectedGrantGeneration) return undefined;

    const salt = Buffer.from(String(row.salt_hex), 'hex');
    const iv = Buffer.from(String(row.iv_hex), 'hex');
    const tag = Buffer.from(String(row.tag_hex), 'hex');
    const ciphertext = Buffer.from(String(row.ciphertext_hex), 'hex');
    const key = this.deriveAesKey(ownerDid, entryId, generation, salt);

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(this.buildAad(ownerDid, entryId, generation));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    key.fill(0);
    return JSON.parse(decrypted.toString('utf8')) as SealedDelegatePayload;
  }

  deleteDelegate(ownerDid: string, entryId: string): void {
    this.deleteDelegateStmt.run(ownerDid, entryId);
    if (this.enclaveBridge) {
      void this.enclaveBridge.evictMachineDelegatedSession(ownerDid, entryId).catch(() => {});
    }
  }

  sealIssuerKey(payload: SealedIssuerSigningKeyPayload): Buffer {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = Buffer.from(
      hkdfSync('sha256', this.masterKey, salt, 'enbox-oauth-issuer-ed25519-key:v1', 32),
    );
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(ISSUER_KEY_AAD);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), salt, iv, tag, ciphertext]);
  }

  unsealIssuerKey(sealed: Uint8Array): SealedIssuerSigningKeyPayload {
    const bytes = Buffer.from(sealed);
    if (bytes.byteLength < 1 + 16 + 12 + 16 + 2 || bytes[0] !== ENVELOPE_VERSION) {
      throw new Error('Invalid sealed OAuth issuer signing key envelope.');
    }
    const salt = bytes.subarray(1, 17);
    const iv = bytes.subarray(17, 29);
    const tag = bytes.subarray(29, 45);
    const ciphertext = bytes.subarray(45);
    const key = Buffer.from(
      hkdfSync('sha256', this.masterKey, salt, 'enbox-oauth-issuer-ed25519-key:v1', 32),
    );
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(ISSUER_KEY_AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8')) as SealedIssuerSigningKeyPayload;
  }

  sealDelegatedSession(contextId: string, payload: SealedDelegatedSessionPayload): Buffer {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = Buffer.from(
      hkdfSync('sha256', this.masterKey, salt, `enbox-delegated-dwn-session:v1\0${contextId}`, 32),
    );
    const aad = Buffer.from(`delegated-dwn-session:${contextId}:v1`, 'utf8');
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), salt, iv, tag, ciphertext]);
  }

  unsealDelegatedSession(contextId: string, sealed: Uint8Array): SealedDelegatedSessionPayload {
    const bytes = Buffer.from(sealed);
    if (bytes.byteLength < 1 + 16 + 12 + 16 + 2 || bytes[0] !== ENVELOPE_VERSION) {
      throw new Error('Invalid sealed delegated DWN session envelope.');
    }
    const salt = bytes.subarray(1, 17);
    const iv = bytes.subarray(17, 29);
    const tag = bytes.subarray(29, 45);
    const ciphertext = bytes.subarray(45);
    const key = Buffer.from(
      hkdfSync('sha256', this.masterKey, salt, `enbox-delegated-dwn-session:v1\0${contextId}`, 32),
    );
    const aad = Buffer.from(`delegated-dwn-session:${contextId}:v1`, 'utf8');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8')) as SealedDelegatedSessionPayload;
  }

  /** Bridges a sealed connector delegate into the same P-256 ECDH-ES envelope
   * (`sealWorkerIdentityForMachine`) used by isolated worker nodes so migrating MCP
   * connector execution into a hardware enclave requires zero schema changes. */
  async exportForHardwareEnclave(
    ownerDid: string,
    entryId: string,
    expectedGrantGeneration: number,
    enclavePublicKeyJwk: JsonWebKey,
    connectorVerifyKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string },
  ): Promise<SealedWorkerVaultEnvelope> {
    const unsealed = await this.unsealDelegate(ownerDid, entryId, expectedGrantGeneration);
    if (!unsealed) {
      throw new Error('Cannot export revoked or missing connector delegate to enclave.');
    }
    return sealWorkerIdentityForMachine(
      `did:enbox:connector:${entryId}`,
      unsealed as unknown as Record<string, unknown>,
      connectorVerifyKeyJwk,
      enclavePublicKeyJwk,
    );
  }

  static async unsealInsideHardwareEnclave(
    envelope: SealedWorkerVaultEnvelope,
    enclavePrivateKey: CryptoKey,
  ): Promise<SealedDelegatePayload> {
    const raw = await unsealWorkerIdentityInMachine(envelope, enclavePrivateKey);
    return raw as unknown as SealedDelegatePayload;
  }

  close(): void {
    this.masterKey.fill(0);
    if (this.ownsDb) this.db.close();
  }
}
