import { createHash, randomUUID } from 'node:crypto';
import { detectCredentialLeak, type MemoryRecord } from '@briand/shared/memory';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { fuseRecordRankings, summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import {
  compareRecordsByTemporalSort,
  extractRecordTimestampMs,
  matchesTemporalWindow,
  type RecordSortOrder,
} from '@briand/shared/record-temporal';
import { maybeThrowTinfoilEntitlementError, type TinfoilEhbpTransport } from './inference.js';
import { postOpenRouter, readBoundedJson } from './openrouter-http.js';
import { withUsageScope } from './usage-meter.js';

const DEFAULT_EMBEDDING_MODEL = 'openai/text-embedding-3-small';
const OPENROUTER_EMBEDDINGS_ENDPOINT = 'https://openrouter.ai/api/v1/embeddings';
const MAX_EMBED_TEXT_CHARS = 1_200;
const MAX_CANDIDATE_MEMORIES = 150;

export interface MemoryEmbeddingProvider {
  readonly model: string;
  embed(texts: readonly string[], options?: { signal?: AbortSignal }): Promise<number[][]>;
}

function parseEmbeddingsPayload(body: unknown, expectedCount: number): number[][] {
  const data = (body as { data?: Array<{ index?: unknown; embedding?: unknown }> } | null)?.data;
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new Error('Embeddings provider returned an invalid payload.');
  }
  const ordered = [...data].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
  return ordered.map((row, idx) => {
    if (row.index !== undefined && Number(row.index) !== idx) {
      throw new Error('Embeddings provider returned mismatched indices.');
    }
    if (!Array.isArray(row.embedding) || row.embedding.length === 0) {
      throw new Error('Embeddings provider returned an empty vector.');
    }
    const vec: number[] = new Array(row.embedding.length);
    for (let i = 0; i < row.embedding.length; i += 1) {
      const val = Number(row.embedding[i]);
      if (!Number.isFinite(val)) {
        throw new Error('Embeddings provider returned a non-finite vector entry.');
      }
      vec[i] = val;
    }
    return vec;
  });
}

const MAX_EMBEDDINGS_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface TinfoilEhbpEmbeddingProviderOptions {
  transport: TinfoilEhbpTransport;
  model?: string;
}

/** Confidential embeddings provider routed strictly through verified Tinfoil EHBP. */
export class TinfoilEhbpEmbeddingProvider implements MemoryEmbeddingProvider {
  readonly model: string;
  private readonly transport: TinfoilEhbpTransport;

  constructor(options: TinfoilEhbpEmbeddingProviderOptions) {
    this.transport = options.transport;
    this.model = options.model?.trim() || options.transport.models.embeddings;
  }

  async embed(texts: readonly string[], options?: { signal?: AbortSignal }): Promise<number[][]> {
    if (!texts.length) return [];
    const response = await this.transport.postJson(
      '/v1/embeddings',
      { model: this.model, input: texts },
      { signal: options?.signal },
    );
    if (!response.ok) {
      if (response.status === 402) {
        await maybeThrowTinfoilEntitlementError(response);
      }
      await response.body?.cancel().catch(() => {});
      throw new Error('Confidential embeddings provider could not complete the request.');
    }
    const body = await readBoundedJson<unknown>(response, options?.signal, {
      maxBytes: MAX_EMBEDDINGS_RESPONSE_BYTES,
    });
    return parseEmbeddingsPayload(body, texts.length);
  }
}

export class OpenRouterEmbeddingProvider implements MemoryEmbeddingProvider {
  readonly model: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;

  constructor(options: {
    apiKey: string;
    model?: string;
    fetch?: typeof fetch;
    endpoint?: string;
  }) {
    this.apiKey = options.apiKey;
    this.model = options.model || DEFAULT_EMBEDDING_MODEL;
    this.fetchImpl = options.fetch ?? fetch;
    this.endpoint = options.endpoint ?? OPENROUTER_EMBEDDINGS_ENDPOINT;
  }

  async embed(texts: readonly string[], options?: { signal?: AbortSignal }): Promise<number[][]> {
    if (!texts.length) return [];
    const response = await postOpenRouter({
      endpoint: this.endpoint,
      apiKey: this.apiKey,
      purpose: 'memory',
      body: { model: this.model, input: texts },
      signal: options?.signal,
      fetch: this.fetchImpl,
    });
    if (!response.ok) {
      throw new Error(`Embeddings provider returned HTTP ${response.status}.`);
    }
    const body = await response.json();
    return parseEmbeddingsPayload(body, texts.length);
  }
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_EMBED_TEXT_CHARS);
}

function normalizeVector(raw: readonly number[]): Float32Array | undefined {
  let normSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i]!;
    if (!Number.isFinite(v)) return undefined;
    normSq += v * v;
  }
  if (normSq <= 0) return undefined;
  const inv = 1 / Math.sqrt(normSq);
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw[i]! * inv;
  }
  return out;
}

function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i]! * b[i]!;
  return sum;
}

function sortNewestFirst<T>(items: readonly T[], tsOf: (item: T) => number | undefined): T[] {
  return items
    .map((item, idx) => ({ item, idx, ts: tsOf(item) }))
    .sort((a, b) => (a.ts === b.ts ? a.idx - b.idx : a.ts === undefined ? 1 : b.ts === undefined ? -1 : b.ts - a.ts))
    .map(entry => entry.item);
}

/**
 * Pure in-memory, per-owner LRU semantic vector cache.
 * Zero plaintext memory text is persisted to disk or shared across owners.
 */
export class MemorySemanticIndex {
  private readonly provider: MemoryEmbeddingProvider;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly minCosine: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { vec: Float32Array; expiresAt: number }>();

  constructor(options: {
    provider: MemoryEmbeddingProvider;
    maxEntries?: number;
    ttlMs?: number;
    defaultTimeoutMs?: number;
    minCosine?: number;
    now?: () => number;
  }) {
    this.provider = options.provider;
    this.maxEntries = Math.max(10, options.maxEntries ?? 4_000);
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 30 * 60_000);
    this.defaultTimeoutMs = Math.max(50, options.defaultTimeoutMs ?? 1_200);
    this.minCosine = options.minCosine ?? 0.28;
    this.now = options.now ?? Date.now;
  }

  private cacheKey(ownerDid: string, normalizedText: string): string {
    const hash = createHash('sha256').update(normalizedText, 'utf8').digest('hex');
    return `${ownerDid}\0${this.provider.model}\0${hash}`;
  }

  private getCached(key: string, nowMs: number): Float32Array | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh LRU position
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.vec;
  }

  private setCached(key: string, vec: Float32Array, nowMs: number): void {
    this.cache.delete(key);
    while (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, { vec, expiresAt: nowMs + this.ttlMs });
  }

  /** Drops every cached vector belonging to `ownerDid` immediately (e.g. on revocation). */
  evictOwner(ownerDid: string): void {
    const prefix = `${ownerDid}\0`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  /**
   * Ranks arbitrary secret-scrubbed `{ id, text }` items (memories, collection records,
   * or `files/v1` metadata) by cosine similarity to `query` using batched embeddings.
   * Always fails open to `[]` on timeout, abort, entitlement refusal, or provider failure.
   */
  async rankItems(input: {
    ownerDid: string;
    query: string;
    items: ReadonlyArray<{ id: string; text: string }>;
    limit?: number;
    timeoutMs?: number;
    minCosine?: number;
    signal?: AbortSignal;
  }): Promise<Array<{ id: string; score: number }>> {
    const normalizedQuery = normalizeText(input.query);
    if (!normalizedQuery || normalizedQuery === '*' || normalizedQuery.toLowerCase() === 'all') {
      return [];
    }
    if (detectCredentialLeak(normalizedQuery).leaked) return [];
    if (!input.items.length || input.signal?.aborted) return [];

    const nowMs = this.now();
    const limit = Math.max(1, Math.min(input.limit ?? 12, 50));
    const minCosine = input.minCosine ?? this.minCosine;
    const candidates: Array<{ id: string; text: string; key: string; vec?: Float32Array }> = [];
    const seenIds = new Set<string>();
    const uncachedTextToKey = new Map<string, string>();

    for (const item of input.items) {
      if (candidates.length >= MAX_CANDIDATE_MEMORIES) break;
      if (!item?.id || seenIds.has(item.id)) continue;
      const text = normalizeText(item.text ?? '');
      if (!text || detectCredentialLeak(text).leaked) continue;
      seenIds.add(item.id);
      const key = this.cacheKey(input.ownerDid, text);
      const cached = this.getCached(key, nowMs);
      candidates.push({ id: item.id, text, key, vec: cached });
      if (!cached && !uncachedTextToKey.has(text)) {
        uncachedTextToKey.set(text, key);
      }
    }
    if (!candidates.length) return [];

    const queryKey = this.cacheKey(input.ownerDid, normalizedQuery);
    let queryVec = this.getCached(queryKey, nowMs);
    const textsToEmbed: string[] = [];
    if (!queryVec) textsToEmbed.push(normalizedQuery);
    const uncachedEntries = [...uncachedTextToKey.entries()];
    for (const [text] of uncachedEntries) {
      textsToEmbed.push(text);
    }

    if (textsToEmbed.length > 0) {
      const controller = new AbortController();
      const timeoutMs = Math.max(50, input.timeoutMs ?? this.defaultTimeoutMs);
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      const onParentAbort = () => controller.abort();
      input.signal?.addEventListener('abort', onParentAbort, { once: true });
      try {
        const vectors = await withUsageScope(
          { accountId: input.ownerDid, operationId: `mcp-embed-${randomUUID()}`, purpose: 'memory' },
          () => this.provider.embed(textsToEmbed, { signal: controller.signal }),
        );
        if (controller.signal.aborted || vectors.length !== textsToEmbed.length) {
          return [];
        }
        let cursor = 0;
        if (!queryVec) {
          const normalized = normalizeVector(vectors[cursor++]!);
          if (!normalized) return [];
          queryVec = normalized;
          this.setCached(queryKey, queryVec, this.now());
        }
        const vecByKey = new Map<string, Float32Array>();
        for (const [, key] of uncachedEntries) {
          const normalized = normalizeVector(vectors[cursor++]!);
          if (normalized) {
            this.setCached(key, normalized, this.now());
            vecByKey.set(key, normalized);
          }
        }
        for (const cand of candidates) {
          if (!cand.vec) cand.vec = vecByKey.get(cand.key);
        }
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onParentAbort);
      }
    }

    if (!queryVec) return [];
    const scored: Array<{ id: string; score: number }> = [];
    for (const cand of candidates) {
      if (!cand.vec) continue;
      const score = dot(queryVec, cand.vec);
      if (score >= minCosine) {
        scored.push({ id: cand.id, score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return scored.slice(0, limit);
  }

  /**
   * Ranks candidate memories by cosine similarity to `query` using batched embeddings.
   * Sorts newest memories first before applying the candidate cap so memories past #150
   * remain semantically searchable. Always fails open to `[]` on timeout, abort,
   * entitlement refusal, or provider failure.
   */
  async rankMemories(input: {
    ownerDid: string;
    query: string;
    memories: readonly MemoryRecord[];
    limit?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<Array<{ id: string; score: number }>> {
    const ordered = sortNewestFirst(input.memories, m => {
      const parsed = Date.parse(m.updatedAt ?? m.createdAt ?? '');
      return Number.isFinite(parsed) ? parsed : undefined;
    });
    return this.rankItems({
      ownerDid: input.ownerDid,
      query: input.query,
      items: ordered.map(m => ({ id: m.id, text: m.content ?? '' })),
      limit: Math.max(1, Math.min(input.limit ?? 12, 20)),
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
  }
}

/** Shared temporal filter + lexical/semantic RRF search + chronological sort for record lists. */
export async function hybridSearchRecords<
  T extends { id: string; data: Record<string, unknown>; updatedAt?: string },
>(options: {
  ownerDid: string;
  rows: readonly T[];
  protocol: string;
  path?: string;
  pathOf?: (row: T) => string;
  bundleLabel?: string;
  query?: string;
  lexicalFields?: (row: T) => readonly string[];
  sinceMs?: number;
  untilMs?: number;
  sort?: RecordSortOrder;
  limit?: number;
  semanticIndex?: MemorySemanticIndex;
  semanticLimit?: number;
  semanticTimeoutMs?: number;
  semanticMinLexicalHits?: number;
  fuseLimit?: number;
  signal?: AbortSignal;
}): Promise<T[]> {
  const windowed =
    options.sinceMs !== undefined || options.untilMs !== undefined
      ? options.rows.filter(row =>
          matchesTemporalWindow(extractRecordTimestampMs(row.data, row.updatedAt), options.sinceMs, options.untilMs),
        )
      : [...options.rows];
  const query = options.query?.trim() ?? '';
  let matched = query
    ? windowed.filter(row =>
        matchesSearchQuery(query, options.lexicalFields ? [...options.lexicalFields(row)] : [JSON.stringify(row.data)]),
      )
    : windowed;
  const wantSemantic =
    Boolean(query) &&
    Boolean(options.semanticIndex) &&
    windowed.length > 0 &&
    !options.signal?.aborted &&
    (options.semanticMinLexicalHits === undefined || matched.length < options.semanticMinLexicalHits);
  if (wantSemantic) {
    const items = sortNewestFirst(windowed, row => extractRecordTimestampMs(row.data, row.updatedAt))
      .slice(0, MAX_CANDIDATE_MEMORIES)
      .map(row => ({
        id: row.id,
        text: summarizeRecordForEmbedding(
          {
            protocol: options.protocol,
            path: options.pathOf ? options.pathOf(row) : (options.path ?? '*'),
            data: row.data,
          },
          options.bundleLabel,
        ),
      }))
      .filter(entry => entry.text.length > 0);
    if (items.length > 0) {
      const semHits = await options
        .semanticIndex!.rankItems({
          ownerDid: options.ownerDid,
          query,
          items,
          limit: options.semanticLimit ?? Math.max(options.limit ?? 12, 12),
          minCosine: 0.3,
          timeoutMs: options.semanticTimeoutMs ?? 800,
          signal: options.signal,
        })
        .catch(() => [] as Array<{ id: string; score: number }>);
      if (semHits.length > 0) {
        matched = fuseRecordRankings(matched, semHits, windowed, options.fuseLimit ?? windowed.length);
      }
    }
  }
  if (options.sort) {
    matched = [...matched].sort((a, b) => compareRecordsByTemporalSort(a, b, options.sort!));
  }
  return matched;
}
