import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';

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

export function vacuumSqliteOffThread(srcPath: string, dstPath: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(VACUUM_WORKER_SCRIPT, {
      eval: true,
      workerData: { srcPath, dstPath },
    });
    let settled = false;
    worker.once('error', err => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
    worker.once('exit', code => {
      if (settled) return;
      settled = true;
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
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES;

function deriveKey(secret: string | Uint8Array, salt: Buffer, context: string): Buffer {
  const secretBuf = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : Buffer.from(secret);
  if (secretBuf.byteLength === 0) {
    throw new Error('Encrypted state sync requires a non-empty secret key.');
  }
  return Buffer.from(hkdfSync('sha256', secretBuf, salt, Buffer.from(context, 'utf8'), 32));
}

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
      if (name === 'lots' || name.endsWith('.tmp')) continue;
      const full = join(current, name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        const rel = relative(rootDir, full);
        if (st.isDirectory()) {
          walk(full, depth + 1);
        } else if (st.isFile()) {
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
  if (envelope.byteLength <= HEADER_BYTES || !envelope.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Encrypted state snapshot header is invalid.');
  }
  const salt = envelope.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
  const iv = envelope.subarray(MAGIC.length + SALT_BYTES, MAGIC.length + SALT_BYTES + IV_BYTES);
  const tag = envelope.subarray(MAGIC.length + SALT_BYTES + IV_BYTES, HEADER_BYTES);
  const ciphertext = envelope.subarray(HEADER_BYTES);

  const aesKey = deriveKey(options.secretKey, salt, options.context);
  let tarGz: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAuthTag(tag);
    decipher.setAAD(Buffer.from(options.context, 'utf8'));
    tarGz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    aesKey.fill(0);
  }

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
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const aesKey = deriveKey(options.secretKey, salt, options.context);
    let envelope: Buffer;
    try {
      const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
      cipher.setAAD(Buffer.from(options.context, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(tarGz), cipher.final()]);
      const tag = cipher.getAuthTag();
      envelope = Buffer.concat([MAGIC, salt, iv, tag, ciphertext]);
    } finally {
      aesKey.fill(0);
    }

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

  private enqueueBackup(): Promise<void> {
    if (this.inFlight) {
      this.pending = true;
      return this.inFlight;
    }
    const run = (async () => {
      do {
        this.pending = false;
        const fpBefore = dirFingerprint(this.options.dir);
        try {
          const result = await backupEncryptedStateDir({
            ...this.options,
            expectedEtag: this.currentEtag,
          });
          if (result.etag) this.currentEtag = result.etag;
          this.lastFingerprint = fpBefore;
        } catch (err) {
          if (err instanceof StateSyncSupersededError) {
            this.superseded = true;
            this.stop();
            console.warn(JSON.stringify({ event: 'state_sync_superseded', context: this.options.context }));
            this.options.onError?.(err);
            return;
          }
          this.options.onError?.(err);
        }
      } while (this.pending && !this.stopped && !this.superseded);
    })();
    this.inFlight = run.finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    return this.inFlight;
  }

  async flushNow(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => {});
    }
    if (this.superseded) return;
    try {
      const result = await backupEncryptedStateDir({
        ...this.options,
        expectedEtag: this.currentEtag,
      });
      if (result.etag) this.currentEtag = result.etag;
      this.lastFingerprint = dirFingerprint(this.options.dir);
    } catch (err) {
      if (err instanceof StateSyncSupersededError) {
        this.superseded = true;
        this.stop();
        console.warn(JSON.stringify({ event: 'state_sync_superseded', context: this.options.context }));
      }
      throw err;
    }
  }

  stop(): void {
    this.stopped = true;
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
