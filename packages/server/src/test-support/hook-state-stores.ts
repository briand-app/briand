import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { HookSessionState, HookStateBackend } from '../mcp/hook-adapter.js';

const MAX_CAPTURED_DIGESTS = 500;

/** In-memory hook session + scoped recall cache backend for tests. */
export class InMemoryHookStateStore implements HookStateBackend {
  private readonly sessions = new Map<string, HookSessionState>();
  private readonly recallCache = new Map<string, { block: string; digest: string; expiresAt: number }>();

  getSession(sessionId: string): HookSessionState | undefined {
    const existing = this.sessions.get(sessionId);
    return existing
      ? { ...existing, capturedDigests: existing.capturedDigests ? [...existing.capturedDigests] : undefined }
      : undefined;
  }

  setSession(sessionId: string, state: HookSessionState): void {
    this.sessions.set(sessionId, {
      ...state,
      capturedDigests: state.capturedDigests ? state.capturedDigests.slice(-MAX_CAPTURED_DIGESTS) : undefined,
    });
    if (this.sessions.size > 200) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
  }

  getCachedRecall(cacheKey: string, nowMs: number): { block: string; digest: string } | undefined {
    const item = this.recallCache.get(cacheKey);
    if (!item) return undefined;
    if (item.expiresAt <= nowMs) {
      this.recallCache.delete(cacheKey);
      return undefined;
    }
    return { block: item.block, digest: item.digest };
  }

  setCachedRecall(cacheKey: string, value: { block: string; digest: string }, ttlMs: number, nowMs: number): void {
    this.recallCache.set(cacheKey, { ...value, expiresAt: nowMs + ttlMs });
    if (this.recallCache.size > 100) {
      const oldest = this.recallCache.keys().next().value;
      if (oldest !== undefined) this.recallCache.delete(oldest);
    }
  }

  clearRecallCache(): void {
    this.recallCache.clear();
  }
}

/**
 * File-backed hook session state and scoped recall cache stored with strict `0600` permissions.
 * Recall entries are always keyed by `(ownerDid, connectorEntryId, grantGeneration, workspacePath, queryDigest)`
 * and cleared immediately on any 401/403/revocation response.
 */
export class FileHookStateStore implements HookStateBackend {
  private readonly statePath: string;
  private readonly cachePath: string;

  constructor(dirPath: string) {
    this.statePath = resolve(dirPath, 'hook-sessions.json');
    this.cachePath = resolve(dirPath, 'recall-cache.json');
  }

  private readJson<T>(filePath: string, fallback: T): T {
    try {
      if (!existsSync(filePath)) return fallback;
      const raw = readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private writeSecureJson(filePath: string, value: unknown): void {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, JSON.stringify(value, null, 2), { mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      /* Ignore chmod errors on non-POSIX filesystems */
    }
  }

  getSession(sessionId: string): HookSessionState | undefined {
    const all = this.readJson<Record<string, HookSessionState>>(this.statePath, {});
    return all[sessionId];
  }

  setSession(sessionId: string, state: HookSessionState): void {
    const all = this.readJson<Record<string, HookSessionState>>(this.statePath, {});
    all[sessionId] = {
      ...state,
      capturedDigests: state.capturedDigests ? state.capturedDigests.slice(-MAX_CAPTURED_DIGESTS) : undefined,
    };
    const entries = Object.entries(all)
      .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      .slice(0, 200);
    this.writeSecureJson(this.statePath, Object.fromEntries(entries));
  }

  getCachedRecall(cacheKey: string, nowMs: number): { block: string; digest: string } | undefined {
    const all = this.readJson<Record<string, { block: string; digest: string; expiresAt: number }>>(this.cachePath, {});
    const hit = all[cacheKey];
    if (!hit || hit.expiresAt <= nowMs) return undefined;
    return { block: hit.block, digest: hit.digest };
  }

  setCachedRecall(cacheKey: string, value: { block: string; digest: string }, ttlMs: number, nowMs: number): void {
    const all = this.readJson<Record<string, { block: string; digest: string; expiresAt: number }>>(this.cachePath, {});
    const pruned: Record<string, { block: string; digest: string; expiresAt: number }> = {};
    for (const [k, v] of Object.entries(all)) {
      if (v && typeof v.expiresAt === 'number' && v.expiresAt > nowMs) {
        pruned[k] = v;
      }
    }
    pruned[cacheKey] = { ...value, expiresAt: nowMs + ttlMs };
    const entries = Object.entries(pruned).slice(-100);
    this.writeSecureJson(this.cachePath, Object.fromEntries(entries));
  }

  clearRecallCache(): void {
    try {
      this.writeSecureJson(this.cachePath, {});
    } catch {
      /* Best-effort clear */
    }
  }
}
