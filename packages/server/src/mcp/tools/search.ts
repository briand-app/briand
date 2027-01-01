import { randomUUID } from 'node:crypto';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { isPlatformModule, PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import { abbreviateDid } from '@briand/shared/profile-identity';
import { recordTitle, typeLabel } from '@briand/shared/record-display';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { hybridRecallMemories } from '../../memory.js';
import { abortable } from '../../http-utils.js';
import { runWithMeteringContext } from '../../inference.js';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import { conversationCitationUrl, memoryCitationUrl, recordCitationUrl } from '../presentation.js';
import { connectorModuleScopes, loadFilteredMemoriesWithCoverage, readConnectedProfile } from '../server/profile.js';
import {
  clipText,
  MCP_RESULT_META,
  type McpSearchCoverage,
  type McpServerContext,
  type McpToolCallContext,
  type McpToolHandler,
} from '../server/types.js';
import { readCollectionRecords } from './records-read.js';
import {
  encodeSearchMemoryId,
  encodeSearchRecordId,
  encodeSearchSessionId,
  type FetchedRecordData,
} from './search-ids.js';
import { runSessionSearch } from './sessions.js';

interface SearchResultItem {
  id: string;
  title: string;
  url: string;
}

const IDENTITY_INTENT_RE =
  /\b(profile|who am i|my name|display name|bio|tagline|pronouns|website|location|identity|about me)\b/i;
const budgetExceeded = () => new Error('search_budget_exceeded');

function toRecordSearchHit(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  row: Pick<FetchedRecordData, 'id' | 'parentContextId' | 'citationUrl'>,
  title: string,
): SearchResultItem {
  return {
    id: encodeSearchRecordId(ctx.options.store, entry, protocol, path, row.id, row.parentContextId),
    title: clipText(title, 120),
    url:
      row.citationUrl ||
      recordCitationUrl(ctx.site(), protocol, row.id, { path, parentContextId: row.parentContextId }),
  };
}

async function searchProfileSource(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
  pushResult: (item: SearchResultItem) => void,
): Promise<boolean> {
  try {
    const profile = await abortable(readConnectedProfile(ctx, entry, { failOpen: true }), budgetSignal, budgetExceeded);
    if (!profile?.exists) return false;
    const fields = [
      profile.displayName,
      profile.bio,
      profile.tagline,
      profile.location,
      profile.pronouns,
      profile.website,
      ...(profile.links?.flatMap(l => [l.title, l.url]) ?? []),
    ].filter((v): v is string => Boolean(v));
    if (IDENTITY_INTENT_RE.test(query) || matchesSearchQuery(query, fields)) {
      const titleName =
        profile.displayName && !profile.isPlaceholderDisplayName
          ? profile.displayName
          : abbreviateDid(profile.ownerDid);
      pushResult({
        id: 'profile:self',
        title: clipText(`Enbox Profile: ${titleName}`, 120),
        url: `${ctx.site()}/?view=settings`,
      });
    }
    return false;
  } catch {
    return budgetSignal.aborted || ctx.now() >= deadlineMs;
  }
}

async function searchMemorySource(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
  remainingSemanticMs: () => number,
  pushResult: (item: SearchResultItem) => void,
): Promise<{ coverage: McpSearchCoverage; timedOut: boolean }> {
  let coverage: McpSearchCoverage = 'complete';
  try {
    const nowIso = new Date(ctx.now()).toISOString();
    const memState = await abortable(loadFilteredMemoriesWithCoverage(ctx, entry), budgetSignal, budgetExceeded);
    if (!memState.complete) coverage = 'partial';
    const confirmed = memState.visible.filter(m => m.status === 'confirmed');
    const { detailed: recalled } = await abortable(
      hybridRecallMemories({
        ownerDid: entry.ownerDid,
        query,
        memories: confirmed,
        limit: 6,
        alreadyResolved: true,
        nowIso,
        semanticIndex: ctx.options.semanticIndex,
        semanticLimit: 8,
        semanticTimeoutMs: remainingSemanticMs(),
        signal: budgetSignal,
      }),
      budgetSignal,
      budgetExceeded,
    );
    for (const m of recalled.memories) {
      pushResult({
        id: encodeSearchMemoryId(m.id),
        title: clipText(m.content, 120),
        url: memoryCitationUrl(ctx.site(), m.id, false),
      });
    }
    return { coverage, timedOut: false };
  } catch {
    return { coverage: 'partial', timedOut: budgetSignal.aborted || ctx.now() >= deadlineMs };
  }
}

interface CollectionScanTarget {
  protocol: string;
  path: string;
  allowFilesMetadata: boolean;
}

interface CollectionScanOutcome {
  hits: SearchResultItem[];
  scanned: boolean;
  partial: boolean;
  failed: boolean;
  timedOut: boolean;
}

async function scanCollection(
  ctx: McpServerContext,
  call: McpToolCallContext,
  target: CollectionScanTarget,
  bundleLabel: string,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
  remainingSemanticMs: () => number,
): Promise<CollectionScanOutcome> {
  const { protocol, path, allowFilesMetadata } = target;
  const isFilesMetadata = allowFilesMetadata && protocol === FILES_PROTOCOL_URI;
  const hits: SearchResultItem[] = [];
  let cursor: string | undefined;
  let pagesRead = 0;
  let kept = 0;
  let collectionComplete = true;
  let sawRecordsPage = false;
  let failed = false;
  let timedOut = false;
  const seenRecordKeys = new Set<string>();

  while (kept < 8 && pagesRead < 20) {
    if (budgetSignal.aborted || ctx.now() >= deadlineMs) {
      timedOut = true;
      collectionComplete = false;
      break;
    }
    let rawPageCoverage: 'complete' | 'partial' | undefined;
    let res: Record<string, unknown> | undefined;
    try {
      res = await abortable(
        readCollectionRecords(
          ctx,
          call.entry,
          protocol,
          path,
          { query, limit: 8, ...(cursor ? { cursor } : {}) },
          false,
          call.effectiveScopes,
          budgetSignal,
          raw => {
            rawPageCoverage = raw;
          },
          { allowFilesMetadata, semanticTimeoutMs: remainingSemanticMs },
        ),
        budgetSignal,
        budgetExceeded,
      );
    } catch {
      timedOut = budgetSignal.aborted || ctx.now() >= deadlineMs;
      failed = !timedOut;
      collectionComplete = false;
      break;
    }
    if (budgetSignal.aborted || ctx.now() >= deadlineMs) {
      timedOut = true;
      collectionComplete = false;
      break;
    }
    if (!res || !('records' in res) || !Array.isArray(res.records)) {
      collectionComplete = false;
      break;
    }
    sawRecordsPage = true;
    pagesRead += 1;
    for (const row of res.records as FetchedRecordData[]) {
      if (kept >= 8) break;
      if (isFilesMetadata && row.path && row.path !== 'file') continue;
      const hitPath = isFilesMetadata ? 'file' : row.path;
      const dedupeKey = `${hitPath}\0${row.parentContextId ?? ''}\0${row.id}`;
      if (seenRecordKeys.has(dedupeKey)) continue;
      seenRecordKeys.add(dedupeKey);
      const title = isFilesMetadata
        ? (typeof row.data?.name === 'string' && row.data.name.trim()) || recordTitle(row.data) || 'Saved file'
        : recordTitle(row.data) || `${typeLabel(row.path)}${bundleLabel ? ` (${bundleLabel})` : ''}`;
      if (
        !ctx.options.semanticIndex &&
        !matchesSearchQuery(query, [title, bundleLabel, hitPath, JSON.stringify(row.data)])
      ) {
        continue;
      }
      hits.push(toRecordSearchHit(ctx, call.entry, protocol, hitPath, row, title));
      kept += 1;
    }
    const pageCoverage =
      rawPageCoverage ?? ('coverage' in res && typeof res.coverage === 'string' ? res.coverage : 'complete');
    const hasMore = 'hasMore' in res && res.hasMore === true;
    const nextCursor =
      'nextCursor' in res && typeof res.nextCursor === 'string' && res.nextCursor.trim()
        ? res.nextCursor.trim()
        : undefined;
    if (hasMore && kept < 8 && nextCursor && nextCursor !== cursor && pagesRead < 20) {
      cursor = nextCursor;
      continue;
    }
    if (hasMore || pageCoverage !== 'complete') collectionComplete = false;
    break;
  }

  return {
    hits,
    scanned: sawRecordsPage,
    partial: !collectionComplete && !failed && !timedOut && !(budgetSignal.aborted || ctx.now() >= deadlineMs),
    failed,
    timedOut,
  };
}

async function searchCollectionsSource(
  ctx: McpServerContext,
  call: McpToolCallContext,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
  remainingSemanticMs: () => number,
  resultsCount: () => number,
  pushResult: (item: SearchResultItem) => void,
) {
  const authorized = connectorModuleScopes(call.entry);
  let timedOut = false;
  let collectionsScanned = 0;
  let collectionsTimedOut = 0;
  let collectionsFailed = 0;
  let collectionsPartial = 0;

  const protocols = [...authorized]
    .filter(uri => !isPlatformModule(uri) && !isReservedModule(uri) && uri !== PROFILE_PROTOCOL_URI)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const scanTargets: CollectionScanTarget[] = [
    ...protocols.map(protocol => ({ protocol, path: '*', allowFilesMetadata: false })),
    ...(authorized.has(FILES_PROTOCOL_URI)
      ? [{ protocol: FILES_PROTOCOL_URI, path: 'file', allowFilesMetadata: true }]
      : []),
  ];
  const perCollectionHits: SearchResultItem[][] = scanTargets.map(() => []);
  let nextIndex = 0;

  const runWorker = async () => {
    while (nextIndex < scanTargets.length) {
      if (budgetSignal.aborted || ctx.now() >= deadlineMs) {
        timedOut = true;
        collectionsTimedOut += scanTargets.length - nextIndex;
        nextIndex = scanTargets.length;
        return;
      }
      const idx = nextIndex++;
      const target = scanTargets[idx];
      const bundleLabel = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === target.protocol)?.label ?? '';
      let outcome: CollectionScanOutcome;
      try {
        outcome = await scanCollection(
          ctx,
          call,
          target,
          bundleLabel,
          query,
          budgetSignal,
          deadlineMs,
          remainingSemanticMs,
        );
      } catch {
        const isTimedOut = budgetSignal.aborted || ctx.now() >= deadlineMs;
        outcome = { hits: [], scanned: false, partial: false, failed: !isTimedOut, timedOut: isTimedOut };
      }
      perCollectionHits[idx].push(...outcome.hits);
      if (outcome.scanned) collectionsScanned += 1;
      if (outcome.timedOut) {
        timedOut = true;
        collectionsTimedOut += 1;
      }
      if (outcome.partial) collectionsPartial += 1;
      if (outcome.failed) collectionsFailed += 1;
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, scanTargets.length) }, () => runWorker()));
  for (let round = 0; round < 8 && resultsCount() < 20; round += 1) {
    for (const bucket of perCollectionHits) {
      if (resultsCount() >= 20) break;
      if (bucket[round]) pushResult(bucket[round]);
    }
  }

  return {
    timedOut,
    collectionsAuthorized: scanTargets.length,
    collectionsScanned,
    collectionsTimedOut,
    collectionsFailed,
    collectionsPartial,
  };
}

async function searchSessionsSource(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
  pushResult: (item: SearchResultItem) => void,
): Promise<{ coverage: McpSearchCoverage; timedOut: boolean }> {
  try {
    const sessionRes = await abortable(
      runSessionSearch(ctx, entry, { query, limit: 5 }, budgetSignal),
      budgetSignal,
      budgetExceeded,
    );
    for (const s of sessionRes.sessions) {
      pushResult({
        id: encodeSearchSessionId(s.id, s.matchedMessageId ?? s.matchedMessageLocator, s.matchedMessageOffset),
        title: clipText(s.title || 'Conversation', 120),
        url: s.citationUrl || conversationCitationUrl(ctx.site(), s.id, s.matchedMessageId),
      });
    }
    return { coverage: sessionRes.coverage, timedOut: false };
  } catch {
    return { coverage: 'partial', timedOut: budgetSignal.aborted || ctx.now() >= deadlineMs };
  }
}

export const handleSearch: McpToolHandler = async (ctx, call, args) =>
  runWithMeteringContext({ taskId: `mcp-search-${randomUUID()}`, category: 'interactive', singleCall: false }, () =>
    executeSearch(ctx, call, args),
  );

const executeSearch: McpToolHandler = async (ctx, call, args) => {
  const { entry, effectiveScopes, signal } = call;
  ctx.checkReadRateLimit(entry);
  const query = String(args.query || '').trim();
  const budgetMs = Math.max(50, ctx.options.searchBudgetMs ?? 4_500);
  const startedAt = ctx.now();
  const startedWallMs = Date.now();
  const deadlineMs = startedAt + budgetMs;
  // Reserve over half of the shared MCP search budget for lexical collection scans and
  // session search so slow optional embeddings never starve remaining sources or drop exact matches.
  const semanticBudgetMs = Math.min(2_000, Math.floor(budgetMs * 0.45));
  const semanticDeadlineMs = startedAt + semanticBudgetMs;
  const semanticWallDeadlineMs = startedWallMs + semanticBudgetMs;
  const remainingSemanticMs = () => {
    const left = Math.min(semanticDeadlineMs - ctx.now(), semanticWallDeadlineMs - Date.now(), deadlineMs - ctx.now());
    return left >= 50 ? left : 0;
  };
  const budgetAbort = new AbortController();
  const onParentAbort = () => budgetAbort.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });
  const budgetTimer = setTimeout(() => budgetAbort.abort(), budgetMs);
  budgetTimer.unref?.();

  const results: SearchResultItem[] = [];
  const seenIds = new Set<string>();
  const pushResult = (item: SearchResultItem) => {
    if (results.length >= 20 || seenIds.has(item.id) || !/^https?:\/\//i.test(item.url)) return;
    seenIds.add(item.id);
    results.push(item);
  };
  const canReadMemory = effectiveScopes === undefined || effectiveScopes.includes('memory:read');
  const canReadModule = effectiveScopes === undefined || effectiveScopes.includes('module:read');
  const canReadSession =
    (effectiveScopes === undefined || effectiveScopes.includes('session:read')) &&
    (entry.allowedMemoryScopes.includes('*') || entry.allowedMemoryScopes.includes('session'));

  let memoryCoverage: McpSearchCoverage = 'complete';
  let sessionCoverage: McpSearchCoverage = 'complete';
  let collections = {
    timedOut: false,
    collectionsAuthorized: 0,
    collectionsScanned: 0,
    collectionsTimedOut: 0,
    collectionsFailed: 0,
    collectionsPartial: 0,
  };
  let timedOut = false;

  try {
    if (
      (canReadMemory || canReadModule) &&
      entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI) &&
      ctx.options.store.readProfile
    ) {
      if (await searchProfileSource(ctx, entry, query, budgetAbort.signal, deadlineMs, pushResult)) timedOut = true;
    }
    if (canReadMemory) {
      const mem = await searchMemorySource(
        ctx,
        entry,
        query,
        budgetAbort.signal,
        deadlineMs,
        remainingSemanticMs,
        pushResult,
      );
      memoryCoverage = mem.coverage;
      if (mem.timedOut) timedOut = true;
    }
    if (canReadModule) {
      collections = await searchCollectionsSource(
        ctx,
        call,
        query,
        budgetAbort.signal,
        deadlineMs,
        remainingSemanticMs,
        () => results.length,
        pushResult,
      );
      if (collections.timedOut) timedOut = true;
    }
    if (canReadSession && results.length < 20 && !budgetAbort.signal.aborted) {
      const sess = await searchSessionsSource(ctx, entry, query, budgetAbort.signal, deadlineMs, pushResult);
      sessionCoverage = sess.coverage;
      if (sess.timedOut) timedOut = true;
    } else if (canReadSession) {
      sessionCoverage = 'partial';
    }
  } finally {
    clearTimeout(budgetTimer);
    signal?.removeEventListener('abort', onParentAbort);
  }

  const partial =
    timedOut ||
    collections.collectionsTimedOut > 0 ||
    collections.collectionsFailed > 0 ||
    collections.collectionsPartial > 0 ||
    collections.collectionsScanned < collections.collectionsAuthorized ||
    memoryCoverage !== 'complete' ||
    sessionCoverage !== 'complete';

  const output = { results } as { results: SearchResultItem[] } & Record<symbol, unknown>;
  output[MCP_RESULT_META] = {
    coverage: partial ? 'partial' : 'complete',
    moduleScopeGranted: canReadModule,
    collectionsAuthorized: collections.collectionsAuthorized,
    collectionsScanned: collections.collectionsScanned,
    collectionsTimedOut: collections.collectionsTimedOut,
    collectionsFailed: collections.collectionsFailed,
    collectionsPartial: collections.collectionsPartial,
    memoryCoverage,
    sessionCoverage,
    timedOut,
  };
  return output;
};
