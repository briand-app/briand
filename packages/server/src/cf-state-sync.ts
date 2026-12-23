import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';
import { packHkdfEnvelope, unpackHkdfEnvelope } from './crypto-seal.js';

const VACUUM_WORKER_SCRIPT = `
  const { DatabaseSync } = require('node:sqlite');
  const { workerData } = require('node:worker_threads');
  const db = new DatabaseSync(workerData.srcPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec("VACUUM INTO '" + String(workerData.dstPath).replace(/'/g, "''") + "';");
  } finally {
    db.close();
  }
`;

function vacuumSqliteOffThread(srcPath: string, dstPath: string, timeoutMs = 30_000): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(VACUUM_WORKER_SCRIPT, {
      eval: true,
      workerData: { srcPath, dstPath },
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate().catch(() => {});
      rejectPromise(new Error(`SQLite vacuum worker timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();
    worker.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    worker.once('exit', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`SQLite vacuum worker exited with code ${code}.`));
    });
  });
}

export class StateSyncSupersededError extends Error {
  readonly status = 412;
  readonly code = 'STATE_SYNC_SUPERSEDED';
  constructor(message = 'Encrypted state snapshot was superseded by a newer instance.') {
    super(message);
    this.name = 'StateSyncSupersededError';
  }
}

const MAGIC = Buffer.from('BRST01', 'ascii'); // 6 bytes

function runProcess(command: string, args: string[], input?: Buffer, timeoutMs = 30_000): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectPromise(new Error(`${command} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.stdin.on('error', err => {
      // Ignore EPIPE when the child exits early before reading all stdin; close handler reports the exit code.
      if ((err as NodeJS.ErrnoException).code === 'EPIPE') return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      rejectPromise(err);
    });
    child.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise(Buffer.concat(stdoutChunks));
      } else {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        rejectPromise(new Error(`${command} exited with code ${code}: ${stderr.slice(0, 400)}`));
      }
    });
    if (input && input.byteLength > 0) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

function tightenPermissions(rootDir: string): void {
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        try {
          chmodSync(fullPath, 0o700);
        } catch {
          /* ignore */
        }
        walk(fullPath);
      } else if (entry.isFile()) {
        try {
          chmodSync(fullPath, 0o600);
        } catch {
          /* ignore */
        }
      }
    }
  };
  try {
    chmodSync(rootDir, 0o700);
  } catch {
    /* ignore */
  }
  walk(rootDir);
}

function dirFingerprint(rootDir: string): string {
  if (!existsSync(rootDir)) return '';
  const items: string[] = [];
  const walk = (current: string, depth: number) => {
    if (depth > 3) return;
    let entries: string[];
    try {
      entries = readdirSync(current).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (
        name === 'lots' ||
        name === 'feedback-blobs' ||
        name.endsWith('.tmp') ||
        name.endsWith('.sqlite-shm') ||
        name.endsWith('.sqlite-journal') ||
        name.startsWith('.DS_Store')
      )
        continue;
      const full = join(current, name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        const rel = relative(rootDir, full);
        if (st.isDirectory()) {
          walk(full, depth + 1);
        } else if (st.isFile()) {
          if (name.endsWith('.sqlite-wal') && st.size === 0) continue;
          items.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        }
      } catch {
        /* ignore transient file disappearance */
      }
    }
  };
  walk(rootDir, 0);
  return items.join('\n');
}

function shouldSkipPath(relPath: string): boolean {
  const base = relPath.split('/').at(-1) ?? relPath;
  if (
    relPath === 'lots' ||
    relPath.startsWith('lots/') ||
    relPath === 'feedback-blobs' ||
    relPath.startsWith('feedback-blobs/') ||
    base.endsWith('.sqlite-wal') ||
    base.endsWith('.sqlite-shm') ||
    base.endsWith('.sqlite-journal') ||
    base.endsWith('.tmp') ||
    base.startsWith('.DS_Store')
  ) {
    return true;
  }
  return false;
}

async function stageDurableDirectory(srcRoot: string, dstRoot: string): Promise<number> {
  let count = 0;
  const walk = async (srcDir: string, dstDir: string): Promise<void> => {
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = join(srcDir, entry.name);
      const rel = relative(srcRoot, srcPath).replace(/\\/g, '/');
      if (shouldSkipPath(rel) || entry.isSymbolicLink()) continue;
      const dstPath = join(dstDir, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(dstPath, { recursive: true, mode: 0o700 });
        await walk(srcPath, dstPath);
      } else if (entry.isFile()) {
        mkdirSync(dirname(dstPath), { recursive: true, mode: 0o700 });
        if (entry.name.endsWith('.sqlite')) {
          const st = lstatSync(srcPath);
          if (st.size === 0) continue;
          await vacuumSqliteOffThread(srcPath, dstPath);
          try {
            chmodSync(dstPath, 0o600);
          } catch {
            /* ignore */
          }
        } else {
          copyFileSync(srcPath, dstPath);
          try {
            chmodSync(dstPath, 0o600);
          } catch {
            /* ignore */
          }
        }
        count += 1;
      }
    }
  };
  if (existsSync(srcRoot)) {
    await walk(srcRoot, dstRoot);
  }
  return count;
}

export interface StateSyncOptions {
  dir: string;
  url: string;
  secretKey: string | Uint8Array;
  context: string;
  expectedEtag?: string;
  fetchImpl?: typeof fetch;
}

function removeStaleSqliteSidecars(rootDir: string): void {
  if (!existsSync(rootDir)) return;
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith('.sqlite-wal') ||
          entry.name.endsWith('.sqlite-shm') ||
          entry.name.endsWith('.sqlite-journal'))
      ) {
        try {
          unlinkSync(fullPath);
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(rootDir);
}

export async function restoreEncryptedStateDir(
  options: StateSyncOptions,
): Promise<{ restored: boolean; bytes: number; etag?: string }> {
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  const fetchFn = options.fetchImpl ?? fetch;
  const res = await fetchFn(options.url, {
    method: 'GET',
    signal: AbortSignal.timeout(45_000),
  });
  if (res.status === 404) {
    await res.body?.cancel();
    return { restored: false, bytes: 0 };
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Encrypted state restore failed (${res.status}).`);
  }
  const etag = res.headers.get('etag')?.trim() || undefined;
  const envelope = Buffer.from(await res.arrayBuffer());
  const tarGz = unpackHkdfEnvelope(options.secretKey, envelope, {
    magic: MAGIC,
    info: options.context,
    aad: options.context,
    headerError: 'Encrypted state snapshot header is invalid.',
  });

  removeStaleSqliteSidecars(options.dir);
  await runProcess('tar', ['-xzf', '-', '-C', options.dir], tarGz, 45_000);
  tightenPermissions(options.dir);
  return { restored: true, bytes: tarGz.byteLength, ...(etag ? { etag } : {}) };
}

export async function backupEncryptedStateDir(
  options: StateSyncOptions,
): Promise<{ backedUp: boolean; bytes: number; etag?: string }> {
  if (!existsSync(options.dir)) {
    return { backedUp: false, bytes: 0 };
  }
  const stagingDir = await mkdtemp(join(tmpdir(), 'briand-state-stage-'));
  try {
    const count = await stageDurableDirectory(options.dir, stagingDir);
    if (count === 0) {
      return { backedUp: false, bytes: 0 };
    }
    const tarGz = await runProcess('tar', ['-czf', '-', '-C', stagingDir, '.'], undefined, 45_000);
    const envelope = packHkdfEnvelope(options.secretKey, tarGz, {
      magic: MAGIC,
      info: options.context,
      aad: options.context,
    });

    const fetchFn = options.fetchImpl ?? fetch;
    const res = await fetchFn(options.url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(envelope.byteLength),
        ...(options.expectedEtag ? { 'If-Match': options.expectedEtag } : {}),
      },
      body: new Uint8Array(envelope),
      signal: AbortSignal.timeout(45_000),
    });
    if (res.status === 412) {
      await res.body?.cancel().catch(() => {});
      throw new StateSyncSupersededError('Encrypted state snapshot was superseded by a newer instance.');
    }
    const etag = res.headers.get('etag')?.trim() || undefined;
    await res.body?.cancel();
    if (!res.ok) {
      throw new Error(`Encrypted state backup failed (${res.status}).`);
    }
    return { backedUp: true, bytes: envelope.byteLength, ...(etag ? { etag } : {}) };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export class StateSyncScheduler {
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private pending = false;
  private lastFingerprint: string;
  private currentEtag?: string;
  private stopped = false;
  private superseded = false;
  private supersededError?: StateSyncSupersededError;

  constructor(
    private readonly options: StateSyncOptions & {
      initialEtag?: string;
      debounceMs?: number;
      pollIntervalMs?: number;
      onError?: (err: unknown) => void;
    },
  ) {
    this.lastFingerprint = dirFingerprint(options.dir);
    this.currentEtag = options.initialEtag ?? options.expectedEtag;
  }

  start(): void {
    if (this.intervalTimer || this.stopped || this.superseded) return;
    const pollMs = Math.max(200, this.options.pollIntervalMs ?? 20_000);
    this.intervalTimer = setInterval(() => {
      if (this.stopped || this.superseded) return;
      const current = dirFingerprint(this.options.dir);
      if (current !== this.lastFingerprint) {
        this.enqueueBackup();
      }
    }, pollMs);
    this.intervalTimer.unref?.();
  }

  markDirty(): void {
    if (this.stopped || this.superseded) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const delayMs = Math.max(50, this.options.debounceMs ?? 4000);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (!this.stopped && !this.superseded) this.enqueueBackup();
    }, delayMs);
    this.debounceTimer.unref?.();
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.inFlight ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight = settled;
    void settled.finally(() => {
      if (this.inFlight === settled) this.inFlight = undefined;
    });
    return next;
  }

  private async performBackupOnce(): Promise<boolean> {
    if (this.superseded) {
      throw this.supersededError ?? new StateSyncSupersededError();
    }
    const fpBefore = dirFingerprint(this.options.dir);
    try {
      const result = await backupEncryptedStateDir({
        ...this.options,
        expectedEtag: this.currentEtag,
      });
      if (result.etag) this.currentEtag = result.etag;
      this.lastFingerprint = fpBefore;
      return dirFingerprint(this.options.dir) !== fpBefore;
    } catch (err) {
      if (err instanceof StateSyncSupersededError) {
        this.superseded = true;
        this.supersededError = err;
        this.stop();
        console.warn(JSON.stringify({ event: 'state_sync_superseded', context: this.options.context }));
      }
      throw err;
    }
  }

  private enqueueBackup(): Promise<void> {
    if (this.stopped || this.superseded) return this.inFlight ?? Promise.resolve();
    if (this.pending) return this.inFlight ?? Promise.resolve();
    this.pending = true;
    return this.serialize(async () => {
      if (this.stopped || this.superseded || !this.pending) return;
      this.pending = false;
      try {
        const changedDuringBackup = await this.performBackupOnce();
        if (changedDuringBackup && !this.stopped && !this.superseded) {
          this.enqueueBackup();
        }
      } catch (err) {
        this.options.onError?.(err);
      }
    });
  }

  async flushNow(options?: { skipIfUnchanged?: boolean }): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.pending = false;
    if (this.superseded) {
      throw this.supersededError ?? new StateSyncSupersededError();
    }
    return this.serialize(async () => {
      if (this.superseded) {
        throw this.supersededError ?? new StateSyncSupersededError();
      }
      if (options?.skipIfUnchanged && this.currentEtag && dirFingerprint(this.options.dir) === this.lastFingerprint) {
        return;
      }
      const changedDuringBackup = await this.performBackupOnce();
      if (changedDuringBackup && !this.stopped && !this.superseded) {
        this.enqueueBackup();
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.pending = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
  }
}
