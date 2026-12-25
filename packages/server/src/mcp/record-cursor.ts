import { createHash, randomBytes } from 'node:crypto';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { canonicalJson } from '@briand/shared/record-schema';
import { MemoryMcpError } from './server/types.js';

/**
 * Returns true for collaborative CRDT delta paths (Notebook `notebook/page/delta`)
 * that must never appear in generic record search results.
 */
export function isCrdtDeltaPath(moduleUri: string, path: string): boolean {
  const cleanPath = path.trim().replace(/^\/+|\/+$/g, '');
  if (!cleanPath) return false;
  if (moduleUri === NOTEBOOK_PROTOCOL_URI) {
    return cleanPath === 'delta' || cleanPath.endsWith('/delta');
  }
  return false;
}

export function cursorBindingDigest(binding: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(binding)).digest('hex');
}

interface StoredCursor<TState> {
  bindingDigest: string;
  owner?: string;
  state: TState;
  expiresAt: number;
}

export interface OpaqueCursorStoreOptions {
  prefix: 'rc_' | 'sc_';
  ttlMs?: number;
  maxEntries?: number;
  maxPerOwner?: number;
  now?: () => number;
}

/**
 * Bounded TTL store for opaque pagination cursors (always <= 64 chars, e.g. `rc_<32 base64url chars>`).
 * Every cursor is strictly bound to its canonical request digest (owner, registration, grant generation,
 * module/path/parent, normalized query, ordering) and expires automatically.
 */
export class OpaqueCursorStore<TState> {
  private readonly entries = new Map<string, StoredCursor<TState>>();
  private readonly prefix: 'rc_' | 'sc_';
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxPerOwner?: number;
  private readonly now: () => number;

  constructor(options: OpaqueCursorStoreOptions) {
    this.prefix = options.prefix;
    this.ttlMs = options.ttlMs ?? 15 * 60_000;
    this.maxEntries = options.maxEntries ?? 2_048;
    this.maxPerOwner = options.maxPerOwner;
    this.now = options.now ?? (() => Date.now());
  }

  isOpaque(cursor: string): boolean {
    const trimmed = cursor.trim();
    return trimmed.startsWith(this.prefix) && trimmed.length <= 64;
  }

  issue(bindingDigest: string, state: TState, owner?: string): string {
    this.pruneExpired(owner);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest) this.entries.delete(oldest);
    }
    const token = `${this.prefix}${randomBytes(24).toString('base64url')}`;
    this.entries.set(token, {
      bindingDigest,
      owner,
      state,
      expiresAt: this.now() + this.ttlMs,
    });
    return token;
  }

  resolve(cursor: string, expectedBindingDigest: string): TState | undefined {
    const trimmed = cursor.trim();
    if (!this.isOpaque(trimmed)) return undefined;
    const entry = this.entries.get(trimmed);
    if (!entry) return undefined;
    if (this.now() > entry.expiresAt) {
      this.entries.delete(trimmed);
      return undefined;
    }
    if (entry.bindingDigest !== expectedBindingDigest) return undefined;
    return entry.state;
  }

  resolveOpaqueCursor(
    rawCursor: string | undefined,
    expectedBindingDigest: string,
    accept?: (state: TState) => boolean,
  ): TState | undefined {
    if (!rawCursor) return undefined;
    const state = this.resolve(rawCursor, expectedBindingDigest);
    if (!state || (accept && !accept(state))) {
      throw new MemoryMcpError('Cursor is invalid or expired. Restart from the first page.', 400, 'INVALID_CURSOR');
    }
    return state;
  }

  discard(cursor: string): void {
    this.entries.delete(cursor);
  }

  private pruneExpired(owner?: string): void {
    const now = this.now();
    let count = 0,
      oldest: string | undefined;
    for (const [key, entry] of this.entries) {
      if (now > entry.expiresAt) this.entries.delete(key);
      else if (owner && entry.owner === owner) {
        oldest ??= key;
        count++;
      }
    }
    if (oldest && this.maxPerOwner && count >= this.maxPerOwner) this.entries.delete(oldest);
  }
}
