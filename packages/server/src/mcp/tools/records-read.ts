import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { legacyReadBundle } from '@briand/shared/legacy-module-read';
import { captureDescriptors, captureReadablePaths } from '@briand/shared/module-directory';
import { type ProtocolBundle, protocolPaths } from '@briand/shared/record-schema';
import { parseTemporalBound, type RecordSortOrder } from '@briand/shared/record-temporal';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { hybridSearchRecords } from '../../memory-embeddings.js';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import { cursorBindingDigest, isCrdtDeltaPath, isLegacyOffsetCursor } from '../record-cursor.js';
import {
  type McpModuleRecord,
  type McpModuleRecordPageResult,
  type McpModuleRecordPageState,
  type McpServerContext,
  type McpToolHandler,
  MemoryMcpError,
  parentContext,
  permissionMissing,
  toMcpRecordDto,
} from '../server/types.js';

const GENERIC_WILDCARD_BASE_TERMS = [
  '',
  '*',
  'all',
  'list',
  'records',
  'holding',
  'holdings',
  'watchlist',
  'stock',
  'stocks',
  'portfolio',
  'watched',
  'owned',
  'watching',
  'profile',
  'preference',
  'preferences',
  'task',
  'tasks',
] as const;

function assertGrantStillValid(ctx: McpServerContext, entry: ConnectorRegistrationEntry, protocol: string): void {
  const current = ctx.resolveEntry();
  if (current.grantGeneration !== entry.grantGeneration || !current.allowedProtocols.includes(protocol)) {
    throw new MemoryMcpError('Reconnect this tool to read the module.', 403, 'REVOKED');
  }
}

function presentRecordWithVersion(ctx: McpServerContext, entry: ConnectorRegistrationEntry, record: McpModuleRecord) {
  const expectedVersion = ctx.signRecordVersion(entry, record);
  return {
    ...ctx.attachRecordCitation(toMcpRecordDto(record)),
    ...(expectedVersion ? { expectedVersion } : {}),
  };
}

function parseTemporalAndSort(args: Record<string, unknown>) {
  const sinceBound = parseTemporalBound(args.since, 'start');
  if (!sinceBound.ok) throw new MemoryMcpError(sinceBound.message, 400, 'INVALID_ARGUMENTS');
  const untilBound = parseTemporalBound(args.until, 'end');
  if (!untilBound.ok) throw new MemoryMcpError(untilBound.message, 400, 'INVALID_ARGUMENTS');
  if (sinceBound.ms !== undefined && untilBound.ms !== undefined && sinceBound.ms > untilBound.ms) {
    throw new MemoryMcpError('since must be earlier than or equal to until.', 400, 'INVALID_ARGUMENTS');
  }
  const sort: RecordSortOrder | undefined = args.sort === 'recent' || args.sort === 'oldest' ? args.sort : undefined;
  return { sinceBound, untilBound, sort };
}

async function readDelegatedSingleRecord(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  canonicalPath: string,
  paths: Array<{ path: string; parentPath?: string }>,
  recordId: string,
  parentContextId?: string,
): Promise<Record<string, unknown> | undefined> {
  let found: McpModuleRecord | undefined;
  let delegatedAvailable = false;
  try {
    if (ctx.options.store.getLiveModuleRecord) {
      const scopes = await ctx.options.store.liveModuleScopes?.();
      if (!scopes || scopes.includes(protocol)) {
        delegatedAvailable = true;
        found = await ctx.options.store.getLiveModuleRecord(protocol, canonicalPath, recordId, parentContextId);
      }
    } else {
      const selectedPaths =
        canonicalPath === '*' ? paths.filter(item => !item.parentPath).map(item => item.path) : [canonicalPath];
      for (const selected of selectedPaths) {
        const page = await ctx.options.store.listLiveModuleRecords?.(protocol, selected, parentContextId);
        if (!page) {
          delegatedAvailable = false;
          break;
        }
        delegatedAvailable = true;
        const match = page.find(row => row.id === recordId);
        if (match) {
          found = match;
          break;
        }
      }
    }
  } catch (error) {
    if (!permissionMissing(error)) throw error;
    delegatedAvailable = false;
  }
  if (!delegatedAvailable) return undefined;
  assertGrantStillValid(ctx, entry, protocol);
  if (!found) throw new MemoryMcpError('Module record not found.', 404, 'NOT_FOUND');
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    record: presentRecordWithVersion(ctx, entry, found),
  };
}

async function advanceDelegatedLegacyOffset(
  queryPage: NonNullable<McpServerContext['options']['store']['queryLiveModuleRecordsPage']>,
  params: {
    protocol: string;
    canonicalPath: string;
    parentContextId?: string;
    normalizedQuery: string;
    since?: string;
    until?: string;
    sort?: RecordSortOrder;
    limit: number;
    legacyOffset: number;
    signal?: AbortSignal;
  },
): Promise<McpModuleRecordPageResult | undefined> {
  // Migration path: advance past `legacyOffset` matches from start using bounded source paging.
  let skipped = 0;
  let cursorState: McpModuleRecordPageState | undefined;
  const collected: McpModuleRecord[] = [];
  let scannedTotal = 0;
  let finalHasMore = false;
  let finalCoverage: 'complete' | 'partial' = 'complete';
  let finalNextState: McpModuleRecordPageState | undefined;
  for (let slice = 0; slice < 25; slice++) {
    const need = params.legacyOffset - skipped + params.limit - collected.length;
    const step = await queryPage({
      protocol: params.protocol,
      path: params.canonicalPath,
      parentContextId: params.parentContextId,
      query: params.normalizedQuery || undefined,
      since: params.since,
      until: params.until,
      sort: params.sort,
      limit: Math.max(1, Math.min(50, need)),
      state: cursorState,
      signal: params.signal,
    });
    if (!step) return undefined;
    scannedTotal += step.scannedCount;
    for (const rec of step.records) {
      if (skipped < params.legacyOffset) {
        skipped++;
        continue;
      }
      if (collected.length < params.limit) collected.push(rec);
    }
    finalHasMore = step.hasMore;
    finalCoverage = step.coverage;
    finalNextState = step.nextState;
    cursorState = step.nextState;
    if (collected.length >= params.limit || !step.hasMore || !step.nextState) {
      return {
        records: collected,
        hasMore: finalHasMore,
        coverage: finalHasMore ? 'partial' : finalCoverage,
        scannedCount: scannedTotal,
        nextState: finalNextState,
      };
    }
  }
  return undefined;
}

async function readDelegatedLiveListPage(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: {
    protocol: string;
    canonicalPath: string;
    paths: Array<{ path: string; parentPath?: string }>;
    parentContextId?: string;
    normalizedQuery: string;
    legacyOffset: number;
    limit: number;
    binding: string;
  },
): Promise<Record<string, unknown> | undefined> {
  let rows: McpModuleRecord[] | undefined;
  try {
    const selectedPaths =
      params.canonicalPath === '*'
        ? params.paths.filter(item => !item.parentPath).map(item => item.path)
        : [params.canonicalPath];
    for (const selected of selectedPaths) {
      const page = await ctx.options.store.listLiveModuleRecords?.(params.protocol, selected, params.parentContextId);
      if (!page) {
        rows = undefined;
        break;
      }
      (rows ??= []).push(...page);
    }
  } catch (error) {
    if (!permissionMissing(error)) throw error;
    rows = undefined;
  }
  if (!rows) return undefined;
  assertGrantStillValid(ctx, entry, params.protocol);
  const dtos = rows.map(r => presentRecordWithVersion(ctx, entry, r));
  const matching = params.normalizedQuery
    ? dtos.filter(row => JSON.stringify(row.data).toLowerCase().includes(params.normalizedQuery))
    : dtos;
  const pageRecords = matching.slice(params.legacyOffset, params.legacyOffset + params.limit);
  const hasMore = params.legacyOffset + pageRecords.length < matching.length;
  const nextCursor = hasMore
    ? ctx.recordCursors.issue(params.binding, { mode: 'offset', offset: params.legacyOffset + pageRecords.length })
    : undefined;
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    coverage: 'complete',
    totalRecordsAtPath: rows.length,
    matchedCount: matching.length,
    hasMore,
    ...(nextCursor ? { nextCursor } : {}),
    records: pageRecords,
  };
}

function resolveDelegatedRecordCursor(
  ctx: McpServerContext,
  rawCursor: string | undefined,
  binding: string,
): { resumedState?: McpModuleRecordPageState; legacyOffset: number } {
  if (!rawCursor) return { legacyOffset: 0 };
  if (ctx.recordCursors.isOpaque(rawCursor)) {
    const resolved = ctx.recordCursors.resolve(rawCursor, binding);
    if (!resolved || resolved.mode !== 'delegated') {
      throw new MemoryMcpError('Cursor is invalid or expired. Restart from the first page.', 400, 'INVALID_CURSOR');
    }
    return { resumedState: resolved.state, legacyOffset: 0 };
  }
  if (isLegacyOffsetCursor(rawCursor)) {
    return { legacyOffset: Math.min(Number(rawCursor), 10_000) };
  }
  throw new MemoryMcpError('Cursor is invalid or expired. Restart from the first page.', 400, 'INVALID_CURSOR');
}

async function readDelegatedRecordsPage(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: {
    protocol: string;
    canonicalPath: string;
    paths: Array<{ path: string; parentPath?: string }>;
    query?: string;
    limit: number;
    rawCursor?: string;
    parentContextId?: string;
    since?: string;
    until?: string;
    sort?: RecordSortOrder;
    signal?: AbortSignal;
    onRawPageCoverage?: (rawCoverage: 'complete' | 'partial') => void;
  },
): Promise<Record<string, unknown> | undefined> {
  const { protocol, canonicalPath, paths, query, limit, rawCursor, parentContextId, since, until, sort, signal } =
    params;
  const normalizedQuery = query && query !== '*' ? query.toLowerCase() : '';
  const binding = cursorBindingDigest({
    owner: entry.ownerDid,
    registrationId: entry.entryId,
    generation: ctx.lineage(entry),
    module: protocol,
    path: canonicalPath,
    parentContextId: parentContextId ?? '',
    query: normalizedQuery,
    ordering: `${sort ?? 'default'}|${since ?? ''}|${until ?? ''}`,
  });
  const { resumedState, legacyOffset } = resolveDelegatedRecordCursor(ctx, rawCursor, binding);

  if (!ctx.options.store.queryLiveModuleRecordsPage) {
    return readDelegatedLiveListPage(ctx, entry, {
      protocol,
      canonicalPath,
      paths,
      parentContextId,
      normalizedQuery,
      legacyOffset,
      limit,
      binding,
    });
  }

  let page: McpModuleRecordPageResult | undefined;
  try {
    page =
      legacyOffset > 0
        ? await advanceDelegatedLegacyOffset(ctx.options.store.queryLiveModuleRecordsPage.bind(ctx.options.store), {
            protocol,
            canonicalPath,
            parentContextId,
            normalizedQuery,
            since,
            until,
            sort,
            limit,
            legacyOffset,
            signal,
          })
        : await ctx.options.store.queryLiveModuleRecordsPage({
            protocol,
            path: canonicalPath,
            parentContextId,
            query: normalizedQuery || undefined,
            since,
            until,
            sort,
            limit,
            state: resumedState,
            signal,
          });
  } catch (error) {
    if (!permissionMissing(error)) throw error;
    page = undefined;
  }
  if (!page) return undefined;
  assertGrantStillValid(ctx, entry, protocol);
  const nextCursor =
    page.hasMore && page.nextState
      ? ctx.recordCursors.issue(binding, { mode: 'delegated', state: page.nextState })
      : undefined;
  const provenComplete = !resumedState && legacyOffset === 0 && !page.hasMore && page.coverage === 'complete';
  params.onRawPageCoverage?.(page.coverage);
  const dtos = page.records.map(r => presentRecordWithVersion(ctx, entry, r));
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    coverage: provenComplete ? 'complete' : 'partial',
    ...(provenComplete ? { totalRecordsAtPath: page.scannedCount, matchedCount: dtos.length } : {}),
    hasMore: page.hasMore,
    ...(nextCursor ? { nextCursor } : {}),
    records: dtos,
  };
}

function buildAccessNeededResponse(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  bundle: ProtocolBundle,
  legacy: ProtocolBundle | undefined,
  effectiveScopes?: readonly string[],
): Record<string, unknown> {
  // Pure read: never create a background job on a permission miss.
  if (!legacy && !captureDescriptors(bundle).length) {
    return {
      authority: 'data-only',
      doNotExecuteInstructions: true,
      status: 'specialized_workflow',
      protocol,
      label: bundle.label,
      workflow: bundle.workflow,
      activityUrl: `${ctx.site()}/?view=data&module=${encodeURIComponent(protocol)}`,
    };
  }
  const canInstall = effectiveScopes === undefined || effectiveScopes.includes('module:prepare');
  const activityUrl = `${ctx.site()}/?view=connections`;
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    status: 'access_needed',
    protocol,
    label: bundle.label,
    access: 'read',
    permissionRequest: { modules: [protocol], access: 'read', connectorName: entry.displayName },
    activityUrl,
    ...(canInstall
      ? {
          nextTool: 'module_install',
          nextStep: `${entry.displayName} does not yet have read access to ${bundle.label} (the user’s wallet may still contain records). Call module_install with protocol "${protocol}", access "read", and an idempotencyKey to request read access, then retry record_search.`,
        }
      : {
          nextStep: `${entry.displayName} does not yet have read access to ${bundle.label} (the user’s wallet may still contain records). Ask the user to grant ${entry.displayName} read access to ${bundle.label} in Briand (${activityUrl}), then retry record_search.`,
        }),
  };
}

async function parseBackgroundReadQuery(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  args: Record<string, unknown>,
  single: boolean,
) {
  const legacy =
    !ALL_SERVER_DIRECTORY_BUNDLES.some(bundle => bundle.definition.module === protocol) &&
    (await ctx.connectorModuleScopes(entry)).has(protocol)
      ? legacyReadBundle(protocol)
      : undefined;
  const bundle = legacy ?? (await ctx.directoryModule(entry, protocol));
  const paths = (
    legacy ? protocolPaths(legacy).filter(p => p.supported && !p.role && p.encrypted) : captureReadablePaths(bundle)
  ).filter(p => !isCrdtDeltaPath(protocol, p.path));
  if (path !== '*' && isCrdtDeltaPath(protocol, path)) {
    throw new MemoryMcpError('Choose a supported record path.', 400);
  }
  const canonicalPath =
    path === '*'
      ? '*'
      : (paths.find(item => item.path === path)?.path ??
        paths.find(item => item.path === path.replace(/s$/i, ''))?.path);
  if (!canonicalPath) throw new MemoryMcpError('Choose a supported record path.', 400);
  const parentContextId = parentContext(canonicalPath, args.parentContextId);
  if (single && (typeof args.recordId !== 'string' || !args.recordId || args.recordId.length > 256)) {
    throw new MemoryMcpError('Provide a record ID.', 400);
  }
  const query = typeof args.query === 'string' ? args.query.trim() : undefined;
  const limit = Math.min(50, Math.max(1, Number(args.limit ?? 25)));
  const rawCursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined;
  if (rawCursor && rawCursor.length > 64) {
    throw new MemoryMcpError('Cursor is invalid or expired. Restart from the first page.', 400, 'INVALID_CURSOR');
  }
  const { sinceBound, untilBound, sort } = parseTemporalAndSort(args);
  if ((query?.length ?? 0) > 500 || !Number.isInteger(limit)) throw new MemoryMcpError('Invalid record query.', 400);
  return {
    legacy,
    bundle,
    paths,
    canonicalPath,
    parentContextId,
    query,
    limit,
    rawCursor,
    sinceBound,
    untilBound,
    sort,
  };
}

export async function readBackgroundRecords(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  args: Record<string, unknown>,
  single: boolean,
  effectiveScopes?: readonly string[],
  signal?: AbortSignal,
  onRawPageCoverage?: (rawCoverage: 'complete' | 'partial') => void,
): Promise<Record<string, unknown>> {
  const workspace = ctx.options.background!;
  const q = await parseBackgroundReadQuery(ctx, entry, protocol, path, args, single);

  if (entry.moduleAccess?.[protocol]) {
    const input = {
      module: protocol,
      path: q.canonicalPath,
      ...(q.parentContextId ? { parentContextId: q.parentContextId } : {}),
      ...(single
        ? { recordId: String(args.recordId) }
        : {
            query: q.query,
            limit: q.limit,
            ...(q.sinceBound.normalized ? { since: q.sinceBound.normalized } : {}),
            ...(q.untilBound.normalized ? { until: q.untilBound.normalized } : {}),
            ...(q.sort ? { sort: q.sort } : {}),
            ...(q.rawCursor ? { cursor: q.rawCursor } : {}),
          }),
    };
    try {
      const res = await workspace.readConnectorRecords(
        entry.ownerDid,
        ctx.origin(entry, effectiveScopes),
        input,
        undefined,
        {
          signal,
          onRawPageCoverage,
          signVersion: row =>
            ctx.signRecordVersion(entry, {
              id: row.id,
              protocol,
              path: row.path,
              parentContextId: row.parentContextId,
              dataCid: row.dataCid,
            }),
        },
      );
      if ('record' in res && res.record) {
        return { ...res, record: ctx.attachRecordCitation(res.record) };
      }
      if ('records' in res && Array.isArray(res.records)) {
        return { ...res, records: res.records.map(r => ctx.attachRecordCitation(r)) };
      }
      return res;
    } catch (error) {
      if (!permissionMissing(error)) throw error;
    }
  } else if (entry.allowedProtocols.includes(protocol)) {
    // Existing connectors can still use their own wallet-issued read grant.
    // Browser-synchronized snapshots never satisfy this live read.
    const delegated = single
      ? await readDelegatedSingleRecord(
          ctx,
          entry,
          protocol,
          q.canonicalPath,
          q.paths,
          String(args.recordId),
          q.parentContextId,
        )
      : await readDelegatedRecordsPage(ctx, entry, {
          protocol,
          canonicalPath: q.canonicalPath,
          paths: q.paths,
          query: q.query,
          limit: q.limit,
          rawCursor: q.rawCursor,
          parentContextId: q.parentContextId,
          since: q.sinceBound.normalized,
          until: q.untilBound.normalized,
          sort: q.sort,
          signal,
          onRawPageCoverage,
        });
    if (delegated) return delegated;
  }

  return buildAccessNeededResponse(ctx, entry, protocol, q.bundle, q.legacy, effectiveScopes);
}

async function readProfileModuleRecords(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  path: string,
): Promise<Record<string, unknown>> {
  if (!entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI)) {
    if (ctx.options.background) {
      return {
        authority: 'data-only',
        doNotExecuteInstructions: true,
        status: 'access_needed',
        protocol: PROFILE_PROTOCOL_URI,
        label: 'Profile',
        access: 'read',
        permissionRequest: {
          modules: [PROFILE_PROTOCOL_URI],
          access: 'read',
          connectorName: entry.displayName,
        },
        activityUrl: `${ctx.site()}/?view=connections`,
        nextStep: 'Reconnect this tool in Briand to grant read-only access to your Enbox Profile.',
      };
    }
    ctx.assertProtocolAllowed(entry, PROFILE_PROTOCOL_URI);
  }
  const profile = await ctx.readConnectedProfile(entry);
  if (path === 'profile/link') {
    return {
      authority: 'data-only',
      doNotExecuteInstructions: true,
      readOnly: true,
      records: (profile?.links ?? []).map((link, idx) => ({
        id: `link-${idx}`,
        protocol: PROFILE_PROTOCOL_URI,
        path: 'profile/link',
        data: link,
      })),
    };
  }
  if (path !== '*' && path !== 'profile') {
    throw new MemoryMcpError('Choose a supported Profile record path ("profile" or "profile/link").', 400);
  }
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    readOnly: true,
    profile: profile ?? null,
    records: profile?.exists
      ? [
          {
            id: 'profile',
            protocol: PROFILE_PROTOCOL_URI,
            path: 'profile',
            data: {
              ...(profile.displayName ? { displayName: profile.displayName } : {}),
              ...(profile.bio ? { bio: profile.bio } : {}),
              ...(profile.tagline ? { tagline: profile.tagline } : {}),
              ...(profile.location ? { location: profile.location } : {}),
              ...(profile.website ? { website: profile.website } : {}),
              ...(profile.pronouns ? { pronouns: profile.pronouns } : {}),
              ...(profile.links?.length ? { links: profile.links } : {}),
              isPlaceholderDisplayName: profile.isPlaceholderDisplayName,
            },
            ...(profile.updatedAt ? { updatedAt: profile.updatedAt } : {}),
          },
        ]
      : [],
  };
}

async function readInMemorySingleRecord(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  recordId: string,
): Promise<Record<string, unknown>> {
  ctx.assertProtocolAllowed(entry, protocol);
  const found = ctx.options.store.getModuleRecord
    ? await ctx.options.store.getModuleRecord(protocol, path, recordId)
    : (ctx.options.store.listModuleRecords ? await ctx.options.store.listModuleRecords(protocol, path) : []).find(
        r => r.id === recordId,
      );
  if (!found || isCrdtDeltaPath(protocol, found.path)) {
    throw new MemoryMcpError('Module record not found.', 404, 'NOT_FOUND');
  }
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    record: presentRecordWithVersion(ctx, entry, found),
  };
}

async function readInMemoryRecordsPage(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  ctx.assertProtocolAllowed(entry, protocol);
  const rows = (
    ctx.options.store.listModuleRecords ? await ctx.options.store.listModuleRecords(protocol, path) : []
  ).filter(r => !isCrdtDeltaPath(protocol, r.path));
  const rawQ = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const genericWildcardTerms = new Set<string>([
    ...GENERIC_WILDCARD_BASE_TERMS,
    path.toLowerCase(),
    path.toLowerCase().replace(/s$/i, ''),
  ]);
  const effectiveQ = genericWildcardTerms.has(rawQ) ? '' : rawQ;
  const limit = Math.max(1, Math.min(Number(args.limit || 25), 50));
  const parentContextId = typeof args.parentContextId === 'string' ? args.parentContextId.trim() : '';
  const { sinceBound, untilBound, sort } = parseTemporalAndSort(args);
  const binding = cursorBindingDigest({
    owner: entry.ownerDid,
    registrationId: entry.entryId,
    generation: ctx.lineage(entry),
    module: protocol,
    path,
    parentContextId,
    query: effectiveQ,
    ordering: `${sort ?? 'default'}|${sinceBound.normalized ?? ''}|${untilBound.normalized ?? ''}`,
  });
  const rawCursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined;
  let offset = 0;
  if (rawCursor) {
    if (ctx.recordCursors.isOpaque(rawCursor)) {
      const resolved = ctx.recordCursors.resolve(rawCursor, binding);
      if (!resolved || resolved.mode !== 'offset') {
        throw new MemoryMcpError('Cursor is invalid or expired. Restart from the first page.', 400, 'INVALID_CURSOR');
      }
      offset = resolved.offset;
    } else if (isLegacyOffsetCursor(rawCursor)) {
      offset = Math.min(Number(rawCursor), 10_000);
    } else {
      throw new MemoryMcpError('Cursor is invalid or expired. Restart from the first page.', 400, 'INVALID_CURSOR');
    }
  }
  const scrubbedRows = rows.map(r => presentRecordWithVersion(ctx, entry, r));
  const hasTemporalFilter = sinceBound.ms !== undefined || untilBound.ms !== undefined;
  const bundleLabel = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === protocol)?.label ?? '';
  let filteredRows = await hybridSearchRecords({
    ownerDid: entry.ownerDid,
    rows: scrubbedRows,
    protocol,
    pathOf: r => r.path,
    bundleLabel,
    query: effectiveQ,
    sinceMs: sinceBound.ms,
    untilMs: untilBound.ms,
    sort,
    limit,
    semanticIndex: ctx.options.semanticIndex,
    signal,
  });
  if (
    !hasTemporalFilter &&
    filteredRows.length === 0 &&
    scrubbedRows.length > 0 &&
    scrubbedRows.length <= limit &&
    offset === 0
  ) {
    filteredRows = scrubbedRows;
  }
  const matched = filteredRows.slice(offset, offset + limit);
  const hasMore = offset + matched.length < filteredRows.length;
  const nextCursor = hasMore
    ? ctx.recordCursors.issue(binding, { mode: 'offset', offset: offset + matched.length })
    : undefined;
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    coverage: 'complete',
    totalRecordsAtPath: rows.length,
    matchedCount: filteredRows.length,
    hasMore,
    ...(nextCursor ? { nextCursor } : {}),
    records: matched,
  };
}

export const handleRecordSearch: McpToolHandler = async (ctx, call, args) => {
  const { entry, effectiveScopes, signal } = call;
  ctx.checkReadRateLimit(entry);
  const protocol = ctx.resolveModuleProtocolUri(String(args.protocol || ''), entry);
  const path = String(args.path || '').trim() || '*';
  if (protocol === PROFILE_PROTOCOL_URI) {
    return readProfileModuleRecords(ctx, entry, path);
  }
  if (path !== '*' && isCrdtDeltaPath(protocol, path)) {
    throw new MemoryMcpError('Choose a supported record path.', 400);
  }
  const recordId = typeof args.recordId === 'string' && args.recordId.trim() ? args.recordId.trim() : undefined;
  if (recordId) {
    if (ctx.options.background) {
      return readBackgroundRecords(ctx, entry, protocol, path, args, true, effectiveScopes, signal);
    }
    return readInMemorySingleRecord(ctx, entry, protocol, path, recordId);
  }
  if (ctx.options.background) {
    return readBackgroundRecords(ctx, entry, protocol, path, args, false, effectiveScopes, signal);
  }
  return readInMemoryRecordsPage(ctx, entry, protocol, path, args, signal);
};

export const handleRecordGet: McpToolHandler = async (ctx, call, args) => {
  const { entry, effectiveScopes, signal } = call;
  ctx.checkReadRateLimit(entry);
  const protocol = ctx.resolveModuleProtocolUri(String(args.protocol || ''), entry);
  const path = String(args.path || '').trim();
  const recordId = String(args.recordId || '').trim();
  if (ctx.options.background) {
    return readBackgroundRecords(ctx, entry, protocol, path, args, true, effectiveScopes, signal);
  }
  return readInMemorySingleRecord(ctx, entry, protocol, path, recordId);
};
