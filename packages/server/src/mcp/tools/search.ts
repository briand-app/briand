import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { isPlatformModule } from '@briand/shared/module-directory';
import { abbreviateDid } from '@briand/shared/profile-identity';
import { recordTitle, typeLabel } from '@briand/shared/record-display';
import { summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { hybridRecallMemories } from '../../memory.js';
import { hybridSearchRecords } from '../../memory-embeddings.js';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import { conversationCitationUrl, memoryCitationUrl, recordCitationUrl } from '../presentation.js';
import { isCrdtDeltaPath } from '../record-cursor.js';
import { connectorModuleScopes, loadFilteredMemoriesWithCoverage, readConnectedProfile } from '../server/profile.js';
import {
  clipText,
  MCP_RESULT_META,
  type McpSearchCoverage,
  type McpServerContext,
  type McpToolCallContext,
  type McpToolHandler,
  toMcpRecordDto,
} from '../server/types.js';
import { readBackgroundRecords } from './records-read.js';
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

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(new Error('search_budget_exceeded'));
      return;
    }
    const onAbort = () => rejectPromise(new Error('search_budget_exceeded'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(err);
      },
    );
  });
}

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
    const profile = await raceWithAbort(readConnectedProfile(ctx, entry, { failOpen: true }), budgetSignal);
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
  pushResult: (item: SearchResultItem) => void,
): Promise<{ coverage: McpSearchCoverage; timedOut: boolean }> {
  let coverage: McpSearchCoverage = 'complete';
  try {
    const nowIso = new Date(ctx.now()).toISOString();
    const memState = await raceWithAbort(loadFilteredMemoriesWithCoverage(ctx, entry), budgetSignal);
    if (!memState.complete) coverage = 'partial';
    const confirmed = memState.visible.filter(m => m.status === 'confirmed');
    const { detailed: recalled } = await raceWithAbort(
      hybridRecallMemories({
        ownerDid: entry.ownerDid,
        query,
        memories: confirmed,
        limit: 6,
        alreadyResolved: true,
        nowIso,
        semanticIndex: ctx.options.semanticIndex,
        semanticLimit: 8,
        semanticTimeoutMs: Math.max(50, Math.min(1_000, deadlineMs - ctx.now())),
        signal: budgetSignal,
      }),
      budgetSignal,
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

async function scanBackgroundCollection(
  ctx: McpServerContext,
  call: McpToolCallContext,
  protocol: string,
  bundleLabel: string,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
): Promise<{ hits: SearchResultItem[]; scanned: boolean; partial: boolean; timedOut: boolean }> {
  const hits: SearchResultItem[] = [];
  let cursor: string | undefined;
  let pagesRead = 0;
  let kept = 0;
  let collectionComplete = true;
  let sawRecordsPage = false;
  let timedOut = false;
  const seenRecordKeys = new Set<string>();

  while (kept < 8 && pagesRead < 20) {
    if (budgetSignal.aborted || ctx.now() >= deadlineMs) {
      timedOut = true;
      collectionComplete = false;
      break;
    }
    let rawPageCoverage: 'complete' | 'partial' | undefined;
    const res = await raceWithAbort(
      readBackgroundRecords(
        ctx,
        call.entry,
        protocol,
        '*',
        { query, limit: 8, ...(cursor ? { cursor } : {}) },
        false,
        call.effectiveScopes,
        budgetSignal,
        raw => {
          rawPageCoverage = raw;
        },
      ),
      budgetSignal,
    );
    if (budgetSignal.aborted || ctx.now() >= deadlineMs) {
      timedOut = true;
      collectionComplete = false;
      break;
    }
    if (!('records' in res) || !Array.isArray(res.records)) {
      collectionComplete = false;
      break;
    }
    sawRecordsPage = true;
    pagesRead += 1;
    const rows = res.records as FetchedRecordData[];
    for (const row of rows) {
      if (kept >= 8) break;
      const dedupeKey = `${row.path}\0${row.parentContextId ?? ''}\0${row.id}`;
      if (seenRecordKeys.has(dedupeKey)) continue;
      seenRecordKeys.add(dedupeKey);
      const title = recordTitle(row.data) || `${typeLabel(row.path)}${bundleLabel ? ` (${bundleLabel})` : ''}`;
      if (!matchesSearchQuery(query, [title, bundleLabel, row.path, JSON.stringify(row.data)])) continue;
      hits.push(toRecordSearchHit(ctx, call.entry, protocol, row.path, row, title));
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
    partial: !collectionComplete && !(budgetSignal.aborted || ctx.now() >= deadlineMs),
    timedOut,
  };
}

async function scanLocalCollection(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  bundleLabel: string,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
): Promise<{ hits: SearchResultItem[]; scanned: boolean; timedOut: boolean }> {
  const rawRows = (await raceWithAbort(ctx.options.store.listModuleRecords!(protocol, '*'), budgetSignal)).filter(
    r => !isCrdtDeltaPath(protocol, r.path),
  );
  if (budgetSignal.aborted || ctx.now() >= deadlineMs) {
    return { hits: [], scanned: false, timedOut: true };
  }
  const rows = rawRows.map(r => ctx.attachRecordCitation(toMcpRecordDto(r)));
  const matchedRows = await raceWithAbort(
    hybridSearchRecords({
      ownerDid: entry.ownerDid,
      rows,
      protocol,
      pathOf: row => row.path,
      bundleLabel,
      query,
      lexicalFields: row => {
        const title = recordTitle(row.data) || `${typeLabel(row.path)}${bundleLabel ? ` (${bundleLabel})` : ''}`;
        return [title, bundleLabel, row.path, JSON.stringify(row.data)];
      },
      semanticIndex: ctx.now() < deadlineMs ? ctx.options.semanticIndex : undefined,
      semanticLimit: 8,
      semanticTimeoutMs: Math.max(50, Math.min(800, deadlineMs - ctx.now())),
      semanticMinLexicalHits: 4,
      fuseLimit: 8,
      signal: budgetSignal,
    }),
    budgetSignal,
  );
  const hits: SearchResultItem[] = matchedRows.slice(0, 8).map(row => {
    const title = recordTitle(row.data) || `${typeLabel(row.path)}${bundleLabel ? ` (${bundleLabel})` : ''}`;
    return toRecordSearchHit(ctx, entry, protocol, row.path, row, title);
  });
  return { hits, scanned: true, timedOut: false };
}

async function searchFilesMetadataSource(
  ctx: McpServerContext,
  call: McpToolCallContext,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
  resultsCount: () => number,
  pushResult: (item: SearchResultItem) => void,
): Promise<void> {
  // Also search `files/v1` metadata (never raw bytes) when authorized; fail open.
  try {
    let fileRows: FetchedRecordData[] = [];
    if (ctx.options.background) {
      const res = await raceWithAbort(
        readBackgroundRecords(
          ctx,
          call.entry,
          FILES_PROTOCOL_URI,
          'file',
          { query, limit: 8 },
          false,
          call.effectiveScopes,
          budgetSignal,
        ),
        budgetSignal,
      );
      if ('records' in res && Array.isArray(res.records)) fileRows = res.records as FetchedRecordData[];
    } else if (call.entry.allowedProtocols.includes(FILES_PROTOCOL_URI) && ctx.options.store.listModuleRecords) {
      const rawFiles = await raceWithAbort(
        ctx.options.store.listModuleRecords(FILES_PROTOCOL_URI, 'file'),
        budgetSignal,
      );
      const dtoFiles = rawFiles.map(r => ctx.attachRecordCitation(toMcpRecordDto(r)));
      const matchedFiles = await raceWithAbort(
        hybridSearchRecords({
          ownerDid: call.entry.ownerDid,
          rows: dtoFiles,
          protocol: FILES_PROTOCOL_URI,
          path: 'file',
          bundleLabel: 'Files',
          query,
          lexicalFields: row => [
            summarizeRecordForEmbedding({ protocol: FILES_PROTOCOL_URI, path: 'file', data: row.data }, 'Files'),
            JSON.stringify(row.data),
          ],
          semanticIndex: ctx.now() < deadlineMs ? ctx.options.semanticIndex : undefined,
          semanticLimit: 6,
          semanticTimeoutMs: Math.max(50, Math.min(800, deadlineMs - ctx.now())),
          semanticMinLexicalHits: 4,
          fuseLimit: 6,
          signal: budgetSignal,
        }),
        budgetSignal,
      );
      fileRows = matchedFiles.slice(0, 6);
    }
    for (const row of fileRows) {
      if (resultsCount() >= 20) break;
      const title =
        (typeof row.data.name === 'string' && row.data.name.trim()) || recordTitle(row.data) || 'Saved file';
      pushResult(toRecordSearchHit(ctx, call.entry, FILES_PROTOCOL_URI, 'file', row, title));
    }
  } catch {
    // Fail open: file metadata search never breaks unified search coverage.
  }
}

function mergeRoundRobinHits(
  perCollectionHits: SearchResultItem[][],
  resultsCount: () => number,
  pushResult: (item: SearchResultItem) => void,
): void {
  for (let round = 0; round < 8 && resultsCount() < 20; round += 1) {
    for (const bucket of perCollectionHits) {
      if (resultsCount() >= 20) break;
      const hit = bucket[round];
      if (hit) pushResult(hit);
    }
  }
}

async function scanSingleCollection(
  ctx: McpServerContext,
  call: McpToolCallContext,
  protocol: string,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
): Promise<{ hits: SearchResultItem[]; scanned: boolean; partial: boolean; failed: boolean; timedOut: boolean }> {
  const bundleLabel = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === protocol)?.label ?? '';
  try {
    if (ctx.options.background) {
      const outcome = await scanBackgroundCollection(ctx, call, protocol, bundleLabel, query, budgetSignal, deadlineMs);
      return { ...outcome, failed: false };
    }
    if (call.entry.allowedProtocols.includes(protocol) && ctx.options.store.listModuleRecords) {
      const outcome = await scanLocalCollection(
        ctx,
        call.entry,
        protocol,
        bundleLabel,
        query,
        budgetSignal,
        deadlineMs,
      );
      return { ...outcome, partial: false, failed: false };
    }
    return { hits: [], scanned: false, partial: true, failed: false, timedOut: false };
  } catch {
    const timedOut = budgetSignal.aborted || ctx.now() >= deadlineMs;
    return { hits: [], scanned: false, partial: false, failed: !timedOut, timedOut };
  }
}

async function searchCollectionsSource(
  ctx: McpServerContext,
  call: McpToolCallContext,
  query: string,
  budgetSignal: AbortSignal,
  deadlineMs: number,
  resultsCount: () => number,
  pushResult: (item: SearchResultItem) => void,
) {
  let authorized: ReadonlySet<string> | undefined;
  let moduleDiscoveryFailed = false;
  let timedOut = false;
  let collectionsScanned = 0;
  let collectionsTimedOut = 0;
  let collectionsFailed = 0;
  let collectionsPartial = 0;

  try {
    authorized = await raceWithAbort(connectorModuleScopes(ctx, call.entry), budgetSignal);
  } catch {
    moduleDiscoveryFailed = true;
    if (budgetSignal.aborted || ctx.now() >= deadlineMs) timedOut = true;
  }

  const protocols = authorized
    ? [...authorized]
        .filter(uri => !isPlatformModule(uri) && !isReservedModule(uri) && uri !== PROFILE_PROTOCOL_URI)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  const perCollectionHits: SearchResultItem[][] = protocols.map(() => []);
  let nextIndex = 0;

  const runWorker = async () => {
    while (nextIndex < protocols.length) {
      if (budgetSignal.aborted || ctx.now() >= deadlineMs) {
        timedOut = true;
        collectionsTimedOut += protocols.length - nextIndex;
        nextIndex = protocols.length;
        return;
      }
      const idx = nextIndex++;
      const outcome = await scanSingleCollection(ctx, call, protocols[idx], query, budgetSignal, deadlineMs);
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

  await Promise.all(Array.from({ length: Math.min(4, protocols.length) }, () => runWorker()));
  mergeRoundRobinHits(perCollectionHits, resultsCount, pushResult);

  if (authorized?.has(FILES_PROTOCOL_URI) && resultsCount() < 20 && !budgetSignal.aborted && ctx.now() < deadlineMs) {
    await searchFilesMetadataSource(ctx, call, query, budgetSignal, deadlineMs, resultsCount, pushResult);
  }

  return {
    moduleDiscoveryFailed,
    timedOut,
    collectionsAuthorized: protocols.length,
    collectionsScanned,
    collectionsTimedOut,
    collectionsFailed,
    collectionsPartial,
  };
}

function resolveSearchPermissions(call: McpToolCallContext) {
  const { entry, effectiveScopes, localAllowed } = call;
  return {
    canReadMemory:
      (effectiveScopes === undefined || effectiveScopes.includes('memory:read')) &&
      (!localAllowed || localAllowed.has('memory_recall')),
    canReadModule:
      (effectiveScopes === undefined || effectiveScopes.includes('module:read')) &&
      (!localAllowed || localAllowed.has('record_search')),
    canReadSession:
      (effectiveScopes === undefined || effectiveScopes.includes('session:read')) &&
      (entry.allowedMemoryScopes.includes('*') || entry.allowedMemoryScopes.includes('session')) &&
      (!localAllowed || localAllowed.has('session_search')),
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
    const sessionRes = await raceWithAbort(
      runSessionSearch(ctx, entry, { query, limit: 5 }, budgetSignal),
      budgetSignal,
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

export const handleSearch: McpToolHandler = async (ctx, call, args) => {
  const { entry, signal } = call;
  ctx.checkReadRateLimit(entry);
  const query = String(args.query || '').trim();
  const budgetMs = Math.max(50, ctx.options.searchBudgetMs ?? 4_500);
  const deadlineMs = ctx.now() + budgetMs;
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
  const { canReadMemory, canReadModule, canReadSession } = resolveSearchPermissions(call);
  let memoryCoverage: McpSearchCoverage = 'complete';
  let sessionCoverage: McpSearchCoverage = 'complete';
  let collections = {
    moduleDiscoveryFailed: false,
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
      const mem = await searchMemorySource(ctx, entry, query, budgetAbort.signal, deadlineMs, pushResult);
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
    collections.moduleDiscoveryFailed ||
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
