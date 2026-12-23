import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { captureReadablePaths, findModule } from '@briand/shared/module-directory';
import { canonicalJson, isRecord, protocolPaths, validRecordParent } from '@briand/shared/record-schema';
import { fuseRecordRankings, summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import {
  compareRecordsByTemporalSort,
  extractRecordTimestampMs,
  matchesTemporalWindow,
  parseTemporalBound,
  type RecordSortOrder,
} from '@briand/shared/record-temporal';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { JobExecutionError, type JobExecutionContext } from '../background-job-runner.js';
import { BackgroundJobError } from '../jobs/index.js';
import { toMcpRecordDto } from '../mcp/server/index.js';
import { cursorBindingDigest, isCrdtDeltaPath } from '../mcp/record-cursor.js';
import { requestedModule, type WorkspaceHost, type WorkspaceOrigin } from './types.js';

export interface ReadConnectorRecordsOptions {
  signal?: AbortSignal;
  maxScanRows?: number;
  onRawPageCoverage?: (rawCoverage: 'complete' | 'partial') => void;
  signVersion?: (row: { id: string; path: string; parentContextId?: string; dataCid?: string }) => string | undefined;
}

export async function readConnectorRecords(
  host: WorkspaceHost,
  owner: string,
  origin: WorkspaceOrigin,
  input: unknown,
  context?: JobExecutionContext,
  options?: ReadConnectorRecordsOptions,
) {
  const module = requestedModule(input);
  if (
    !isRecord(input) ||
    typeof input.path !== 'string' ||
    input.path.length > 256 ||
    (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 2000)) ||
    (input.recordId !== undefined &&
      (typeof input.recordId !== 'string' || !input.recordId || input.recordId.length > 256))
  ) {
    throw new JobExecutionError('INVALID_READ', 'Choose a valid collection and record.', false);
  }
  const sinceBound = parseTemporalBound(input.since, 'start');
  if (!sinceBound.ok) throw new JobExecutionError('INVALID_READ', sinceBound.message, false);
  const untilBound = parseTemporalBound(input.until, 'end');
  if (!untilBound.ok) throw new JobExecutionError('INVALID_READ', untilBound.message, false);
  if (sinceBound.ms !== undefined && untilBound.ms !== undefined && sinceBound.ms > untilBound.ms) {
    throw new JobExecutionError('INVALID_READ', 'since must be earlier than or equal to until.', false);
  }
  const sort: RecordSortOrder | undefined = input.sort === 'recent' || input.sort === 'oldest' ? input.sort : undefined;
  if (input.path !== '*' && isCrdtDeltaPath(module, input.path)) {
    throw new JobExecutionError('MODULE_PATH_NOT_FOUND', 'This collection is unavailable.', false);
  }
  host.requireConnectorAccess(owner, origin, module, 'read');
  const item = (await host.capture.directory(owner, context)).find(entry => entry.bundle.definition.module === module);
  const rawReadablePaths = !item
    ? []
    : module === FILES_PROTOCOL_URI
      ? // Companion fix for MCP `files/v1` search & fetch: expose read-only `file` JSON metadata only (never raw `file/content` bytes).
        protocolPaths(item.bundle).filter(
          path =>
            path.path === 'file' &&
            path.supported &&
            path.encrypted &&
            !path.role &&
            path.dataFormats.includes('application/json'),
        )
      : captureReadablePaths(item.bundle);
  const availablePaths = rawReadablePaths.filter(path => !isCrdtDeltaPath(module, path.path));
  const paths = availablePaths.filter(path => (input.path === '*' ? !path.parentPath : input.path === path.path));
  if (!paths.length) throw new JobExecutionError('MODULE_PATH_NOT_FOUND', 'This collection is unavailable.', false);
  const parentContextId = input.parentContextId;
  if (
    (parentContextId !== undefined && typeof parentContextId !== 'string') ||
    !validRecordParent(paths[0].path, parentContextId)
  )
    throw new JobExecutionError('INVALID_PARENT', 'Choose the parent record for a nested collection.', false);
  const base = { module, authority: 'data-only' as const, doNotExecuteInstructions: true };

  // Direct authoritative read path for exact recordId lookup (succeeds on >10,000-row collections).
  if (input.recordId) {
    host.requireConnectorAccess(owner, origin, module, 'read');
    const recordId = String(input.recordId);
    let foundRow: BackgroundDataRecord | undefined;
    try {
      const direct = await host.data(
        owner,
        {
          operation: 'read-record',
          module,
          ...(input.path !== '*' ? { path: paths[0].path } : {}),
          recordId,
          ...(parentContextId ? { parentContextId } : {}),
        },
        context,
      );
      foundRow = direct.record;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (
        code &&
        [
          'BACKGROUND_PERMISSION_REQUIRED',
          'NO_DELEGATED_SESSION',
          'REVOKED',
          'DWN_UNAVAILABLE',
          'JOB_LEASE_LOST',
          'BACKGROUND_PATH_UNSUPPORTED',
        ].includes(code)
      ) {
        throw error;
      }
      // Fallback to recordId-filtered query for mock data handlers.
      for (const path of paths) {
        const res = await host.data(
          owner,
          { operation: 'query', module, path: path.path, recordId, parentContextId, limit: 1 },
          context,
        );
        const match = (res.records ?? []).find(r => r.id === recordId);
        if (match) {
          foundRow = match;
          break;
        }
      }
    }
    host.requireConnectorAccess(owner, origin, module, 'read');
    if (
      !foundRow ||
      isCrdtDeltaPath(module, foundRow.path) ||
      (module === FILES_PROTOCOL_URI && foundRow.path !== 'file')
    ) {
      throw new BackgroundJobError('Module record not found.', 'NOT_FOUND', 404);
    }
    const expectedVersion = options?.signVersion?.({
      id: foundRow.id,
      path: foundRow.path,
      parentContextId: foundRow.parentContextId,
      dataCid: foundRow.dataCid,
    });
    return {
      ...base,
      record: {
        ...toMcpRecordDto({ ...foundRow, protocol: module }),
        ...(expectedVersion ? { expectedVersion } : {}),
      },
    };
  }

  const limit = Math.max(1, Math.min(Number(input.limit) || 25, 50));
  const maxScanRows = Math.max(limit, Math.min(options?.maxScanRows ?? 500, 1_000));
  const query = typeof input.query === 'string' && input.query.trim() !== '*' ? input.query.trim().toLowerCase() : '';
  const rawCursor = typeof input.cursor === 'string' && input.cursor.trim() ? input.cursor.trim() : undefined;
  if (rawCursor && rawCursor.length > 64) {
    throw new BackgroundJobError('Cursor is invalid or expired. Restart from the first page.', 'INVALID_CURSOR', 400);
  }

  const binding = cursorBindingDigest({
    owner,
    actorId: origin?.actorId ?? '',
    generation: origin?.lineageGeneration ?? origin?.grantGeneration ?? 0,
    module,
    path: input.path,
    parentContextId: parentContextId ?? '',
    query,
    ordering: `${sort ?? 'default'}|${sinceBound.normalized ?? ''}|${untilBound.normalized ?? ''}`,
  });

  let pathIndex = 0;
  let providerCursor: unknown;
  let overflowQueue: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }> = [];
  const seenCursors = new Set<string>();
  let resumedFromCursor = false;

  if (rawCursor) {
    if (!host.recordCursors.isOpaque(rawCursor)) {
      throw new BackgroundJobError('Cursor is invalid or expired. Restart from the first page.', 'INVALID_CURSOR', 400);
    }
    const resolved = host.recordCursors.resolve(rawCursor, binding);
    if (!resolved) {
      throw new BackgroundJobError('Cursor is invalid or expired. Restart from the first page.', 'INVALID_CURSOR', 400);
    }
    resumedFromCursor = true;
    pathIndex = resolved.pathIndex;
    providerCursor = resolved.providerCursor;
    overflowQueue = [...resolved.overflow];
    for (const key of resolved.seenProviderCursors) seenCursors.add(key);
  }

  const pageRecords: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }> = [];
  let scannedCount = 0;
  let hitScanBudget = false;

  while (overflowQueue.length > 0 && pageRecords.length < limit) {
    pageRecords.push(overflowQueue.shift()!);
  }

  const sortCollectAll = Boolean(sort && !resumedFromCursor);
  const useSemantic = Boolean(query && !resumedFromCursor && host.semanticIndex);
  const collectedForSort: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }> = [];
  const semanticCandidates: Array<{
    record: ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string };
    text: string;
    lexical: boolean;
  }> = [];
  const bundleLabel = findModule(module)?.bundle.label ?? '';

  while ((sortCollectAll || pageRecords.length < limit) && pathIndex < paths.length && scannedCount < maxScanRows) {
    if (options?.signal?.aborted) {
      hitScanBudget = true;
      break;
    }
    host.requireConnectorAccess(owner, origin, module, 'read');
    const currentPath = paths[pathIndex];
    const remainingBudget = Math.max(1, maxScanRows - scannedCount);
    const pageSize = Math.min(100, remainingBudget);
    const page = await host.data(
      owner,
      {
        operation: 'query',
        module,
        path: currentPath.path,
        limit: pageSize,
        ...(parentContextId ? { parentContextId } : {}),
        ...(providerCursor !== undefined ? { cursor: providerCursor } : {}),
      },
      context,
    );

    for (const row of page.records ?? []) {
      scannedCount++;
      const dto = toMcpRecordDto({ ...row, protocol: module });
      const matchesQuery = !query || matchesSearchQuery(query, [JSON.stringify(dto.data)]);
      const matchesWindow = matchesTemporalWindow(
        extractRecordTimestampMs(dto.data, row.updatedAt),
        sinceBound.ms,
        untilBound.ms,
      );
      if (!matchesWindow) continue;
      const expectedVersion =
        matchesQuery || (useSemantic && semanticCandidates.length < 150)
          ? options?.signVersion?.({
              id: row.id,
              path: row.path,
              parentContextId: row.parentContextId,
              dataCid: row.dataCid,
            })
          : undefined;
      const record = { ...dto, ...(expectedVersion ? { expectedVersion } : {}) };
      if (useSemantic && semanticCandidates.length < 150) {
        semanticCandidates.push({
          record,
          text: summarizeRecordForEmbedding({ protocol: module, path: dto.path, data: dto.data }, bundleLabel),
          lexical: matchesQuery,
        });
      }
      if (!matchesQuery) continue;
      if (sortCollectAll) {
        collectedForSort.push(record);
      } else if (pageRecords.length < limit) {
        pageRecords.push(record);
      } else {
        overflowQueue.push(record);
      }
    }

    if (page.cursor !== undefined && page.cursor !== null) {
      const key = `${pathIndex}:${canonicalJson(page.cursor)}`;
      if (seenCursors.has(key)) {
        throw new BackgroundJobError(
          'Record listing cursor did not advance. Restart from the first page.',
          'INVALID_CURSOR',
          400,
        );
      }
      seenCursors.add(key);
      providerCursor = page.cursor;
    } else {
      pathIndex++;
      providerCursor = undefined;
    }

    if (scannedCount >= maxScanRows && (providerCursor !== undefined || pathIndex < paths.length)) {
      hitScanBudget = true;
      break;
    }
  }

  if (
    useSemantic &&
    host.semanticIndex &&
    semanticCandidates.length > 0 &&
    pageRecords.length < limit &&
    !options?.signal?.aborted
  ) {
    const embedItems = semanticCandidates.filter(c => c.text.length > 0).map(c => ({ id: c.record.id, text: c.text }));
    if (embedItems.length > 0) {
      const semHits = await host.semanticIndex.rankItems({
        ownerDid: owner,
        query,
        items: embedItems,
        limit: Math.max(limit, 12),
        minCosine: 0.3,
        timeoutMs: 800,
        signal: options?.signal,
      });
      if (semHits.length > 0) {
        // Preserve ALL lexical matches across the full scan (including rows #151+ beyond the 150-row semantic cap)
        // when fusing semantic hits with lexical results.
        const existingLexical = sortCollectAll ? [...collectedForSort] : [...pageRecords, ...overflowQueue];
        const allRecordsById = new Map<string, ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }>();
        for (const rec of existingLexical) allRecordsById.set(rec.id, rec);
        for (const cand of semanticCandidates) {
          if (!allRecordsById.has(cand.record.id)) allRecordsById.set(cand.record.id, cand.record);
        }
        const allRecords = [...allRecordsById.values()];
        const fused = fuseRecordRankings(existingLexical, semHits, allRecords, allRecords.length);
        if (sortCollectAll) {
          const seen = new Set(collectedForSort.map(r => r.id));
          for (const rec of fused) {
            if (!seen.has(rec.id)) {
              collectedForSort.push(rec);
              seen.add(rec.id);
            }
          }
        } else {
          pageRecords.length = 0;
          overflowQueue.length = 0;
          for (const rec of fused) {
            if (pageRecords.length < limit) pageRecords.push(rec);
            else overflowQueue.push(rec);
          }
        }
      }
    }
  }

  if (sortCollectAll && sort) {
    collectedForSort.sort((a, b) => compareRecordsByTemporalSort(a, b, sort));
    for (const record of collectedForSort) {
      if (pageRecords.length < limit) pageRecords.push(record);
      else overflowQueue.push(record);
    }
  }

  host.requireConnectorAccess(owner, origin, module, 'read');
  const hasMore = overflowQueue.length > 0 || providerCursor !== undefined || pathIndex < paths.length;
  const provenComplete = !resumedFromCursor && !hasMore && !hitScanBudget;
  const nextCursor = hasMore
    ? host.recordCursors.issue(binding, {
        pathIndex,
        ...(providerCursor !== undefined ? { providerCursor } : {}),
        overflow: overflowQueue,
        seenProviderCursors: [...seenCursors].slice(-64),
      })
    : undefined;

  options?.onRawPageCoverage?.(hitScanBudget && !hasMore ? 'partial' : 'complete');
  return {
    ...base,
    coverage: (provenComplete ? 'complete' : 'partial') as 'complete' | 'partial',
    records: pageRecords,
    ...(provenComplete ? { totalRecordsAtPath: scannedCount, matchedCount: pageRecords.length } : {}),
    hasMore,
    ...(nextCursor ? { nextCursor } : {}),
  };
}
