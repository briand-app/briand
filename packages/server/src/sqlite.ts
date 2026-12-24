import { chmodSync, closeSync, constants as fsConstants, existsSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface OpenSecureSqliteOptions {
  readOnly?: boolean;
  synchronous?: 'FULL' | 'NORMAL';
  foreignKeys?: boolean;
  secureDelete?: boolean;
  busyTimeoutMs?: number;
}

const activeSqliteTxDbs = new WeakSet<DatabaseSync>();

export function runSqliteTx<T>(db: DatabaseSync, fn: () => T, dbPath?: string): T {
  if (activeSqliteTxDbs.has(db)) return fn();
  db.exec('BEGIN IMMEDIATE');
  activeSqliteTxDbs.add(db);
  try {
    const value = fn();
    if (value && typeof (value as { then?: unknown }).then === 'function') {
      throw new Error('Async callback is forbidden inside synchronous SQLite transaction.');
    }
    if (dbPath) secureSqliteFiles(dbPath);
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw error;
  } finally {
    activeSqliteTxDbs.delete(db);
  }
}

export function secureSqliteFiles(dbPath: string): void {
  if (!dbPath || dbPath === ':memory:') return;
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${dbPath}${suffix}`;
    if (existsSync(target)) {
      try {
        chmodSync(target, 0o600);
      } catch {
        // Ignore race if transient -shm/-wal file disappears mid-checkpoint or on non-POSIX filesystems.
      }
    }
  }
}

export function openSecureSqliteDatabase(dbPath: string, options?: OpenSecureSqliteOptions): DatabaseSync {
  const targetPath = dbPath || ':memory:';
  if (options?.readOnly) {
    return new DatabaseSync(targetPath, { readOnly: true });
  }
  const busyTimeoutMs = options?.busyTimeoutMs ?? 5000;
  const foreignKeys = options?.foreignKeys ?? true;
  const secureDelete = options?.secureDelete ?? true;
  const synchronous = options?.synchronous ?? 'FULL';
  const commonPragmas = [
    `PRAGMA busy_timeout = ${busyTimeoutMs}`,
    'PRAGMA journal_mode = WAL',
    ...(foreignKeys ? ['PRAGMA foreign_keys = ON'] : []),
    ...(secureDelete ? ['PRAGMA secure_delete = ON'] : []),
  ];

  if (targetPath === ':memory:') {
    const memDb = new DatabaseSync(':memory:');
    memDb.exec(`${commonPragmas.join('; ')};`);
    return memDb;
  }

  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let fd: number | undefined;
  try {
    fd = openSync(targetPath, fsConstants.O_RDWR | fsConstants.O_CREAT, 0o600);
    try {
      fchmodSync(fd, 0o600);
    } catch {
      /* best-effort on non-POSIX filesystems */
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const db = new DatabaseSync(targetPath);
  db.exec(`${[...commonPragmas, `PRAGMA synchronous = ${synchronous}`].join('; ')};`);
  secureSqliteFiles(targetPath);
  return db;
}
