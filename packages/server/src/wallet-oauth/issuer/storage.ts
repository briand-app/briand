import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { secureSqliteFiles } from '../../sqlite.js';

export class OAuthIssuerStorage {
  readonly db: DatabaseSync;
  private readonly dbPath?: string;
  private readonly ownsDb: boolean;
  private inSyncTx = false;

  readonly selectIssuerKeyStmt: StatementSync;
  readonly upsertIssuerKeyStmt: StatementSync;
  readonly insertAuthCodeStmt: StatementSync;
  readonly selectAuthCodeStmt: StatementSync;
  readonly consumeAuthCodeAtomicStmt: StatementSync;
  readonly pruneExpiredAuthCodesStmt: StatementSync;
  readonly insertRefreshTokenStmt: StatementSync;
  readonly selectRefreshTokenStmt: StatementSync;
  readonly consumeRefreshTokenAtomicStmt: StatementSync;
  readonly revokeFamilyRefreshStmt: StatementSync;
  readonly revokeEntryRefreshStmt: StatementSync;
  readonly pruneExpiredRefreshStmt: StatementSync;
  readonly upsertRevokedFamilyStmt: StatementSync;
  readonly selectRevokedFamilyStmt: StatementSync;
  readonly pruneRevokedFamiliesStmt: StatementSync;
  readonly upsertRevokedJtiStmt: StatementSync;
  readonly selectRevokedJtiStmt: StatementSync;
  readonly pruneRevokedJtiStmt: StatementSync;

  constructor(options: { db: DatabaseSync; dbPath?: string; ownsDb: boolean }) {
    this.db = options.db;
    this.dbPath = options.dbPath;
    this.ownsDb = options.ownsDb;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_issuer_keys (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        kid TEXT NOT NULL,
        public_jwk_json TEXT NOT NULL,
        sealed_key BLOB NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
        code_hash TEXT PRIMARY KEY,
        grant_family_id TEXT NOT NULL,
        transaction_id TEXT NOT NULL,
        owner_did TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        consumed_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        grant_family_id TEXT NOT NULL,
        owner_did TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        consumed_at TEXT,
        revoked_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family ON oauth_refresh_tokens(grant_family_id);
      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_entry ON oauth_refresh_tokens(entry_id);

      CREATE TABLE IF NOT EXISTS oauth_revoked_families (
        grant_family_id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        revoked_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_revoked_families_revoked ON oauth_revoked_families(revoked_at);

      CREATE TABLE IF NOT EXISTS oauth_revoked_jti (
        jti TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        revoked_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_revoked_jti_exp ON oauth_revoked_jti(expires_at);
    `);

    const authCodeCols = this.db.prepare(`PRAGMA table_info(oauth_authorization_codes)`).all() as Array<{
      name: string;
    }>;
    if (!authCodeCols.some(c => c.name === 'grant_family_id')) {
      this.db.exec(`ALTER TABLE oauth_authorization_codes ADD COLUMN grant_family_id TEXT NOT NULL DEFAULT ''`);
    }

    if (this.dbPath) {
      secureSqliteFiles(this.dbPath);
    }

    this.selectIssuerKeyStmt = this.db.prepare(
      `SELECT kid, public_jwk_json, sealed_key FROM oauth_issuer_keys WHERE singleton = 1`,
    );
    this.upsertIssuerKeyStmt = this.db.prepare(`
      INSERT INTO oauth_issuer_keys (singleton, kid, public_jwk_json, sealed_key, created_at)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET
        kid = excluded.kid,
        public_jwk_json = excluded.public_jwk_json,
        sealed_key = excluded.sealed_key
    `);

    this.insertAuthCodeStmt = this.db.prepare(`
      INSERT INTO oauth_authorization_codes (
        code_hash, grant_family_id, transaction_id, owner_did, entry_id, client_id, redirect_uri,
        code_challenge, resource, scope, grant_generation, consumed_at, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `);
    this.selectAuthCodeStmt = this.db.prepare(`SELECT * FROM oauth_authorization_codes WHERE code_hash = ?`);
    this.consumeAuthCodeAtomicStmt = this.db.prepare(
      `UPDATE oauth_authorization_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL`,
    );
    this.pruneExpiredAuthCodesStmt = this.db.prepare(`DELETE FROM oauth_authorization_codes WHERE expires_at <= ?`);

    this.insertRefreshTokenStmt = this.db.prepare(`
      INSERT INTO oauth_refresh_tokens (
        token_hash, grant_family_id, owner_did, entry_id, client_id, resource, scope,
        grant_generation, consumed_at, revoked_at, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    `);
    this.selectRefreshTokenStmt = this.db.prepare(`SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?`);
    this.consumeRefreshTokenAtomicStmt = this.db.prepare(
      `UPDATE oauth_refresh_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
    );
    this.revokeFamilyRefreshStmt = this.db.prepare(
      `UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE grant_family_id = ?`,
    );
    this.revokeEntryRefreshStmt = this.db.prepare(
      `UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE entry_id = ?`,
    );
    this.pruneExpiredRefreshStmt = this.db.prepare(`DELETE FROM oauth_refresh_tokens WHERE expires_at <= ?`);

    this.upsertRevokedFamilyStmt = this.db.prepare(`
      INSERT INTO oauth_revoked_families (grant_family_id, entry_id, revoked_at)
      VALUES (?, ?, ?)
      ON CONFLICT(grant_family_id) DO NOTHING
    `);
    this.selectRevokedFamilyStmt = this.db.prepare(
      `SELECT 1 AS revoked FROM oauth_revoked_families WHERE grant_family_id = ?`,
    );
    this.pruneRevokedFamiliesStmt = this.db.prepare(`DELETE FROM oauth_revoked_families WHERE revoked_at <= ?`);

    this.upsertRevokedJtiStmt = this.db.prepare(`
      INSERT INTO oauth_revoked_jti (jti, expires_at, revoked_at)
      VALUES (?, ?, ?)
      ON CONFLICT(jti) DO NOTHING
    `);
    this.selectRevokedJtiStmt = this.db.prepare(`SELECT 1 AS revoked FROM oauth_revoked_jti WHERE jti = ?`);
    this.pruneRevokedJtiStmt = this.db.prepare(`DELETE FROM oauth_revoked_jti WHERE expires_at <= ?`);
  }

  runImmediate<T>(fn: () => T): T {
    if (this.inSyncTx) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.inSyncTx = true;
    try {
      const result = fn();
      if (this.dbPath) secureSqliteFiles(this.dbPath);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore if already rolled back
      }
      throw err;
    } finally {
      this.inSyncTx = false;
    }
  }

  isGrantFamilyRevoked(grantFamilyId: string): boolean {
    if (!grantFamilyId) return false;
    return Boolean(this.selectRevokedFamilyStmt.get(grantFamilyId));
  }

  pruneStaleRevokedFamilies(nowMs: number): void {
    const cutoffIso = new Date(nowMs - 91 * 86_400_000).toISOString();
    this.pruneRevokedFamiliesStmt.run(cutoffIso);
  }

  revokeGrantFamilyInTx(grantFamilyId: string, entryId: string, nowIso: string): void {
    const nowMs = Date.parse(nowIso);
    if (Number.isFinite(nowMs)) {
      this.pruneStaleRevokedFamilies(nowMs);
    }
    if (grantFamilyId) {
      this.upsertRevokedFamilyStmt.run(grantFamilyId, entryId, nowIso);
      this.revokeFamilyRefreshStmt.run(nowIso, grantFamilyId);
    }
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
