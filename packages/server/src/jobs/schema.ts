import type { DatabaseSync } from 'node:sqlite';

export function initJobsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS background_forgotten_sources (owner_did TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(owner_did,digest));
    CREATE TABLE IF NOT EXISTS background_jobs (
      id TEXT PRIMARY KEY, owner_did TEXT NOT NULL, kind TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
      payload TEXT NOT NULL, checkpoint TEXT, result TEXT, error TEXT,
      status TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL,
      lease_token TEXT, lease_generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER,
      available_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      UNIQUE(owner_did, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS background_jobs_due ON background_jobs(status, available_at, lease_until);
    CREATE INDEX IF NOT EXISTS background_jobs_owner ON background_jobs(owner_did, created_at DESC);
    CREATE TABLE IF NOT EXISTS background_job_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL,
      owner_did TEXT NOT NULL, status TEXT NOT NULL, stage TEXT NOT NULL, created_at INTEGER NOT NULL,
      FOREIGN KEY(job_id) REFERENCES background_jobs(id)
    );
    CREATE INDEX IF NOT EXISTS background_events_owner ON background_job_events(owner_did, sequence);
    CREATE TABLE IF NOT EXISTS background_job_outbox (
      id TEXT PRIMARY KEY, owner_did TEXT NOT NULL, parent_id TEXT NOT NULL,
      payload TEXT NOT NULL, created_at INTEGER NOT NULL,
      FOREIGN KEY(parent_id) REFERENCES background_jobs(id)
    );
    CREATE TABLE IF NOT EXISTS background_schedules (
      id TEXT PRIMARY KEY, owner_did TEXT NOT NULL, kind TEXT NOT NULL,
      payload TEXT NOT NULL, interval_ms INTEGER NOT NULL, enabled INTEGER NOT NULL,
      next_run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS background_schedules_due ON background_schedules(enabled, next_run_at);
    CREATE TABLE IF NOT EXISTS background_owner_activity (
      owner_did TEXT PRIMARY KEY,
      last_activity_at INTEGER NOT NULL,
      last_dream_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS background_job_retry_keys (
      owner_did TEXT NOT NULL,
      job_id TEXT NOT NULL,
      retry_key TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(owner_did, job_id, retry_key),
      FOREIGN KEY(job_id) REFERENCES background_jobs(id)
    );
    CREATE TABLE IF NOT EXISTS background_routines (
      id TEXT PRIMARY KEY,
      owner_did TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS background_routines_owner ON background_routines(owner_did, created_at);
    CREATE TABLE IF NOT EXISTS background_routine_briefings (
      id TEXT PRIMARY KEY,
      owner_did TEXT NOT NULL,
      routine_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      read_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS background_briefings_owner ON background_routine_briefings(owner_did, created_at DESC);
    CREATE TABLE IF NOT EXISTS background_push_subscriptions (
      id TEXT PRIMARY KEY,
      owner_did TEXT NOT NULL,
      endpoint_hash TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_did, endpoint_hash)
    );
    CREATE INDEX IF NOT EXISTS background_push_owner ON background_push_subscriptions(owner_did);
    CREATE TABLE IF NOT EXISTS background_notification_prefs (
      owner_did TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS background_job_steerings (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      owner_did TEXT NOT NULL,
      payload TEXT NOT NULL,
      applied_at INTEGER,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(job_id) REFERENCES background_jobs(id)
    );
    CREATE INDEX IF NOT EXISTS background_job_steerings_job ON background_job_steerings(owner_did, job_id, created_at);
  `);
  // Parent IDs were formerly kept only in the encrypted payload. New builds
  // can retrieve their publication directly, including after queue restarts.
  const columns = db.prepare('PRAGMA table_info(background_jobs)').all();
  if (!columns.some(column => column.name === 'parent_job_id')) {
    db.exec('ALTER TABLE background_jobs ADD COLUMN parent_job_id TEXT');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS background_job_children ON background_jobs(owner_did,parent_job_id,kind,created_at DESC)',
  );
}
