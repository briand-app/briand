import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { captureReadablePaths, findModule } from '@briand/shared/module-directory';
import { isRecord, protocolPaths, validRecordParent } from '@briand/shared/record-schema';
import { fuseRecordRankings, summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import {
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
import { paginateModuleRecords } from '../mcp/stores/enbox-module-queries.js';
import type { BackgroundWorkspace } from './service.js';
import { requestedModule, type RecordCursorState, type WorkspaceOrigin } from './types.js';

export interface ReadConnectorRecordsOptions {
  signal?: AbortSignal;
  maxScanRows?: number;
  onRawPageCoverage?: (rawCoverage: 'complete' | 'partial') => void;
  signVersion?: (row: { id: string; path: string; parentContextId?: string; dataCid?: string }) => string | undefined;
}

export async function readConnectorRecords(
  host: BackgroundWorkspace,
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

  let cursorState: RecordCursorState | undefined;
  if (rawCursor) {
    cursorState = host.recordCursors.isOpaque(rawCursor) ? host.recordCursors.resolve(rawCursor, binding) : undefined;
    if (!cursorState) {
      throw new BackgroundJobError('Cursor is invalid or expired. Restart from the first page.', 'INVALID_CURSOR', 400);
    }
  }

  const resumedFromCursor = Boolean(cursorState);
  const useSemantic = Boolean(query && !resumedFromCursor && host.semanticIndex);
  const semanticCandidates: Array<{
    record: ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string };
    text: string;
  }> = [];
  const bundleLabel = findModule(module)?.bundle.label ?? '';

  const page = await paginateModuleRecords({
    paths,
    limit: Number(input.limit) || 25,
    maxScanRows: options?.maxScanRows,
    sort,
    state: cursorState,
    signal: options?.signal,
    fetchPage: async ({ path: currentPath, pageSize, providerCursor }) => {
      host.requireConnectorAccess(owner, origin, module, 'read');
      const res = await host.data(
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
      const matches: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }> = [];
      let scanned = 0;
      for (const row of res.records ?? []) {
        scanned++;
        const dto = toMcpRecordDto({ ...row, protocol: module });
        if (!matchesTemporalWindow(extractRecordTimestampMs(dto.data, row.updatedAt), sinceBound.ms, untilBound.ms)) {
          continue;
        }
        const matchesQuery = !query || matchesSearchQuery(query, [JSON.stringify(dto.data)]);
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
          });
        }
        if (matchesQuery) matches.push(record);
      }
      return { matches, scanned, cursor: res.cursor };
    },
    onStalledCursor: () =>
      new BackgroundJobError(
        'Record listing cursor did not advance. Restart from the first page.',
        'INVALID_CURSOR',
        400,
      ),
    transformResults: async ({ pageRecords, overflowQueue, collectedForSort, sortCollectAll, limit }) => {
      if (
        !useSemantic ||
        !host.semanticIndex ||
        semanticCandidates.length === 0 ||
        pageRecords.length >= limit ||
        options?.signal?.aborted
      ) {
        return;
      }
      const embedItems = semanticCandidates
        .filter(c => c.text.length > 0)
        .map(c => ({ id: c.record.id, text: c.text }));
      if (embedItems.length === 0) return;
      const semHits = await host.semanticIndex.rankItems({
        ownerDid: owner,
        query,
        items: embedItems,
        limit: Math.max(limit, 12),
        minCosine: 0.3,
        timeoutMs: 800,
        signal: options?.signal,
      });
      if (semHits.length === 0) return;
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
    },
  });

  host.requireConnectorAccess(owner, origin, module, 'read');
  const provenComplete = !resumedFromCursor && !page.hasMore && !page.hitScanBudget;
  const nextCursor = page.nextState ? host.recordCursors.issue(binding, page.nextState) : undefined;

  options?.onRawPageCoverage?.(page.hitScanBudget && !page.hasMore ? 'partial' : 'complete');
  return {
    ...base,
    coverage: (provenComplete ? 'complete' : 'partial') as 'complete' | 'partial',
    records: page.records,
    ...(provenComplete ? { totalRecordsAtPath: page.scannedCount, matchedCount: page.records.length } : {}),
    hasMore: page.hasMore,
    ...(nextCursor ? { nextCursor } : {}),
  };
}
