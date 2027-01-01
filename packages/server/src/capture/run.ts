import { randomUUID } from 'node:crypto';
import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { captureDescriptors, type DirectoryModule } from '@briand/shared/module-directory';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { CaptureTrace } from '@briand/shared/traces';
import {
  WORKSPACE_PROTOCOL_URI,
  type CaptureCandidate,
  type CapturePolicy,
  type CaptureReview,
} from '@briand/shared/workspace-protocol';
import {
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import { errorOrigin } from '../error-origin.js';
import { runWithMeteringContext } from '../inference.js';
import { suppressedDigestsFromPurgeRows } from '../memory.js';
import { completeDateTimes } from '../record-repair.js';
import { validateImportedSchema } from '../schema-validation.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import { resolvePendingParentLink } from './candidate-access.js';
import { processDeleteCandidate } from './candidate-delete.js';
import { processSaveCandidate } from './candidate-save.js';
import { buildExecutionLanes, orderParentCandidates, runLanesWithRetry } from './lanes.js';
import { evaluateCandidateReviewPolicy } from './policy-helpers.js';
import type { CaptureService } from './service.js';
import {
  ACCESS_RANK,
  buildPermissionWaitError,
  buildReviewWaitError,
  extractPermissionRequest,
  hash,
  safetyKey,
  type AccessLevel,
  type CandidateExecutionContext,
  type CaptureCheckpoint,
  type CaptureInput,
  type CaptureRunOptions,
  type ReviewWait,
} from './types.js';
import { validateCaptureInput } from './validation.js';

function buildCandidates(input: CaptureInput): CaptureCandidate[] {
  const extracted = input.candidates;
  if (!extracted?.length) return [];
  const candidates = extracted.map((item, index) => ({
    id: hash(
      `${input.actorId ?? 'owner'}:${input.source}:${input.sourceId}:${index}:${item.operation && item.operation !== 'save' ? `${item.operation}:` : ''}${item.module}:${item.path}:${item.recordId ?? ''}:${item.expectedDataCid ?? ''}:${canonicalJson(item.data)}:${canonicalJson(item.fileLinks ?? [])}:${canonicalJson(item.fileRequests ?? [])}${item.parentContextId ? ':' + item.parentContextId : ''}`,
    ),
    ...(item.operation && item.operation !== 'save' ? { operation: item.operation } : {}),
    ...(item.replaceData ? { replaceData: true } : {}),
    module: item.module,
    path: item.path,
    data: item.data,
    ...(item.recordId ? { recordId: item.recordId } : {}),
    ...(item.parentContextId ? { parentContextId: item.parentContextId } : {}),
    ...(item.parentCandidateId ? { parentCandidateId: item.parentCandidateId } : {}),
    ...(item.expectedDataCid ? { expectedDataCid: item.expectedDataCid } : {}),
    ...(item.requireReview ? { requireReview: true } : {}),
    ...(item.fileLinks?.length ? { fileLinks: item.fileLinks } : {}),
    ...(item.fileRequests?.length ? { fileRequests: item.fileRequests } : {}),
    ...(item.uncertainFields?.length
      ? {
          uncertainFields: item.uncertainFields.map(entry => ({
            field: entry.field.trim(),
            ...(entry.reason?.trim() ? { reason: entry.reason.trim().slice(0, 160) } : {}),
          })),
        }
      : {}),
    ...(item.sourceAttachments?.length
      ? {
          sourceAttachments: item.sourceAttachments.map(att => ({
            recordId: att.recordId.trim(),
            ...(att.filename ? { filename: att.filename.slice(0, 255) } : {}),
            ...(att.mimeType ? { mimeType: att.mimeType.slice(0, 120) } : {}),
          })),
        }
      : {}),
    ...(item.keepOriginalFiles !== undefined ? { keepOriginalFiles: item.keepOriginalFiles } : {}),
    confidence:
      typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? Math.max(0, Math.min(1, item.confidence))
        : 0,
    ambiguous: Boolean(item.ambiguous),
    evidence: {
      source: input.source,
      sourceId: input.sourceId,
      excerpt: typeof item.excerpt === 'string' ? item.excerpt.slice(0, 4000) : '',
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.actorId ? { actorId: input.actorId } : {}),
    },
  }));
  const keyed = new Map<string, string>();
  extracted.forEach((item, index) => {
    if (item.key) keyed.set(item.key, candidates[index].id);
  });
  return candidates.map((candidate, index) => {
    const parentKey = extracted[index]?.parentKey;
    if (parentKey && keyed.has(parentKey)) return { ...candidate, parentCandidateId: keyed.get(parentKey) };
    return candidate;
  });
}

async function isSourceSuppressed(
  host: CaptureService,
  owner: string,
  input: CaptureInput,
  options: CaptureRunOptions,
  context: JobExecutionContext,
): Promise<boolean> {
  const purgeRows = options.prefetched?.purgeRows ?? (await host.records(owner, BRIAND_PROTOCOL_URI, 'purge', context));
  const suppressed = suppressedDigestsFromPurgeRows(purgeRows);
  return Boolean(
    (input.conversationId && suppressed.has(await purgeTargetDigest('conversation', input.conversationId))) ||
      (input.messageId && suppressed.has(await purgeTargetDigest('message', input.messageId))),
  );
}

function prepareCheckpointCandidates(
  input: CaptureInput,
  context: JobExecutionContext,
  state: CaptureRunState,
): CaptureCheckpoint {
  if (!state.checkpoint?.candidates) {
    const candidates = buildCandidates(input);
    const checkpoint: CaptureCheckpoint = { candidates, results: [], resolved: {} };
    state.checkpoint = checkpoint;
    context.checkpoint('extracted', checkpoint);
    return checkpoint;
  }
  return state.checkpoint;
}

function createDeleteAccessChecker(
  host: CaptureService,
  owner: string,
  context: JobExecutionContext,
): (module: string) => Promise<boolean> {
  const deleteChecks = new Map<string, Promise<boolean>>();
  return module => {
    let checked = deleteChecks.get(module);
    if (!checked) {
      checked = host.options.data(owner, { operation: 'check-access', module, access: 'delete' }, context).then(
        result => Boolean(result.ready),
        error => {
          if (error instanceof JobWaitError) {
            if (extractPermissionRequest(error)) return false;
            throw error;
          }
          const code = String((error as { code?: unknown })?.code ?? '');
          const status = Number((error as { status?: unknown })?.status ?? 0);
          if (
            code === 'BACKGROUND_PERMISSION_REQUIRED' ||
            (status === 403 &&
              ![
                'NO_DELEGATED_SESSION',
                'REVOKED',
                'BACKGROUND_MODULE_OUTDATED',
                'BACKGROUND_ENCRYPTION_REQUIRED',
              ].includes(code))
          ) {
            return false;
          }
          throw error;
        },
      );
      deleteChecks.set(module, checked);
    }
    return checked;
  };
}

function createExecutionContext(
  host: CaptureService,
  owner: string,
  input: CaptureInput,
  options: CaptureRunOptions,
  directory: DirectoryModule[],
  context: JobExecutionContext,
  checkpoint: CaptureCheckpoint,
): CandidateExecutionContext {
  // Every candidate is prepared in one pass: records that can be saved are saved, and
  // the rest wait together, so the owner reviews (or grants access for) a whole
  // request at once instead of one record per round trip.
  const reviewWaits: ReviewWait[] = [];
  const permissionModules = new Map<string, { connectorName?: string; access: AccessLevel }>();
  const hasDeleteAccess = createDeleteAccessChecker(host, owner, context);
  // Read once for the whole request. Each was a round trip to the worker for every record: saving nine
  // records asked eighteen times for two answers that do not change while it runs.
  let policiesOnce: Promise<CapturePolicy[]> | undefined;
  let accessOnce: Promise<BackgroundDataResult> | undefined = options.prefetched?.status
    ? Promise.resolve(options.prefetched.status)
    : undefined;
  const reviewRecordCache = new Map<string, Promise<BackgroundDataRecord | undefined>>();
  // What is already in a collection, read once and shared by the records that could not be the same thing
  // as one another (see the lanes below). A record that follows another in its lane reads afresh.
  const collections = new Map<string, Promise<BackgroundDataRecord[]>>();
  // The schema checker allows few checks at once across the whole service, so a request takes them in turn.
  let checking: Promise<unknown> = Promise.resolve();

  return {
    host,
    owner,
    input,
    options,
    directory,
    context,
    checkpoint,
    reviewWaits,
    permissionModules,
    isMcpChannel: context.lease.job.origin?.channel === 'mcp',
    isFreshReceiptWrite: context.lease.job.attempts <= 1,
    safetyPrechecked: new Set<string>(),
    addPermissionWait(module, access, connectorName) {
      const previous = permissionModules.get(module);
      permissionModules.set(module, {
        connectorName: connectorName ?? previous?.connectorName,
        access: previous && ACCESS_RANK[previous.access] > ACCESS_RANK[access] ? previous.access : access,
      });
    },
    hasDeleteAccess,
    waitForReview(code, message, reviewId, issues, requiredAccess) {
      reviewWaits.push({
        code,
        message,
        reviewId,
        ...(issues ? { issues } : {}),
        ...(requiredAccess && Object.keys(requiredAccess).length ? { requiredAccess } : {}),
      });
    },
    policies: () => (policiesOnce ??= host.policies(owner, context)),
    worker: () => (accessOnce ??= host.options.data(owner, { operation: 'status' }, context)),
    getReviewRecord(reviewId) {
      let cached = reviewRecordCache.get(reviewId);
      if (!cached) {
        cached = host
          .records(owner, WORKSPACE_PROTOCOL_URI, 'review', context, { key: hash(reviewId) })
          .then(rows => rows[0]);
        reviewRecordCache.set(reviewId, cached);
      }
      return cached;
    },
    collection(candidate, shared) {
      const read = () =>
        host.records(owner, candidate.module, candidate.path, context, undefined, candidate.parentContextId);
      if (!shared) return read();
      const key = `${candidate.module}\0${candidate.path}\0${candidate.parentContextId ?? ''}`;
      let known = collections.get(key);
      if (!known) collections.set(key, (known = read()));
      return known;
    },
    invalidateCollection(module, path, parentContextId) {
      if (!module || !path) {
        collections.clear();
        return;
      }
      collections.delete(`${module}\0${path}\0${parentContextId ?? ''}`);
    },
    validate(...args) {
      const check = checking.then(() => validateImportedSchema(...args));
      checking = check.catch(() => {});
      return check;
    },
  };
}

/** Batch safety checks across multi-record requests so saving 10-50 records pays 1 classifier call instead of N. */
async function precheckBatchSafety(exec: CandidateExecutionContext): Promise<void> {
  if (!exec.host.options.safety || exec.options.preVetted || exec.checkpoint.candidates.length <= 1) return;
  const pendingCandidates = exec.checkpoint.candidates.filter(
    c => !exec.checkpoint.results.some(r => r.candidateId === c.id),
  );
  if (pendingCandidates.length <= 1) return;

  const [policyList, accessStatus, reviewRows] = await Promise.all([
    exec.policies(),
    exec.worker(),
    Promise.all(pendingCandidates.map(c => exec.getReviewRecord(`capture-${c.id}`))),
  ]);
  const batchOps: Array<{ key: string; payload: Record<string, unknown> }> = [];
  for (const [idx, original] of pendingCandidates.entries()) {
    const item = exec.directory.find(entry => entry.bundle.definition.module === original.module);
    if (!item) continue;
    const policy = policyList.find(p => p.module === original.module);
    if (policy?.mode === 'disabled') continue;
    const review = reviewRows[idx]?.data as unknown as CaptureReview | undefined;
    if (review?.status === 'dismissed') continue;
    const candidate = review?.status === 'approved' ? review.candidate : original;
    if (candidate.operation === 'delete') {
      if (review?.status !== 'approved') continue;
      const data = exec.checkpoint.resolved[candidate.id]?.before ?? candidate.data;
      batchOps.push({
        key: safetyKey('delete', candidate.id, data),
        payload: {
          operation: 'delete',
          module: candidate.module,
          path: candidate.path,
          recordId: candidate.recordId,
          data,
          source: candidate.evidence,
        },
      });
      continue;
    }
    if (!accessStatus.modules?.includes(candidate.module)) continue;
    const path = captureDescriptors(item.bundle).find(p => p.path === candidate.path);
    if (!path?.schema) continue;
    const willReview =
      (!review || review.status === 'pending') &&
      evaluateCandidateReviewPolicy({ exec, item, candidate, policy }).needsReview;
    if (willReview) continue;
    const normalizedData = completeDateTimes(candidate.data, path.schema, exec.input.timeZone);
    batchOps.push({
      key: safetyKey('save', candidate.id, normalizedData),
      payload: {
        module: candidate.module,
        path: candidate.path,
        data: normalizedData,
        source: candidate.evidence,
      },
    });
  }
  if (batchOps.length <= 1) return;

  const checkBatch = () =>
    exec.host.options.safety!.check({
      stage: 'tool',
      intent:
        "authorized_first_party_user_record_batch: save or remove the authenticated owner's supported facts in their encrypted DWN under their module consent policy.",
      content: { operations: batchOps.map(op => op.payload) },
      signal: exec.context.signal,
      ...(exec.isMcpChannel ? { isolateCache: true } : {}),
    });
  const verdict = exec.isMcpChannel
    ? await runWithMeteringContext(
        { taskId: `mcp-capture-safety-${randomUUID()}`, category: 'safety', singleCall: true },
        checkBatch,
      )
    : await checkBatch();
  if (!verdict.allowed)
    throw new JobExecutionError(
      'CAPTURE_POLICY_BLOCKED',
      'These records could not pass the hosted policy checks.',
      false,
    );
  for (const op of batchOps) exec.safetyPrechecked.add(op.key);
}

/** Prepares one record and saves it, or leaves it waiting with the others. `first`: nothing in its lane went before it. */
async function processCandidate(
  exec: CandidateExecutionContext,
  original: CaptureCandidate,
  first: boolean,
): Promise<void> {
  if (exec.checkpoint.results.some(result => result.candidateId === original.id)) return;
  if (await resolvePendingParentLink(exec, original)) return;

  const item = exec.directory.find(entry => entry.bundle.definition.module === original.module);
  if (!item) {
    throw new JobExecutionError('MODULE_NOT_FOUND', 'An extracted module is no longer in the directory.', false);
  }
  const policy = (await exec.policies()).find(entry => entry.module === original.module);
  if (policy?.mode === 'disabled') {
    exec.checkpoint.results.push({ candidateId: original.id, module: original.module, status: 'disabled' });
    exec.context.checkpoint('capturing', exec.checkpoint);
    return;
  }
  const reviewId = `capture-${original.id}`;
  const reviewRecord = await exec.getReviewRecord(reviewId);
  const review = reviewRecord?.data as unknown as CaptureReview | undefined;
  if (review?.status === 'dismissed') {
    exec.checkpoint.results.push({ candidateId: original.id, module: original.module, status: 'disabled' });
    exec.context.checkpoint('capturing', exec.checkpoint);
    return;
  }
  const candidate: CaptureCandidate =
    review?.status === 'approved'
      ? {
          ...review.candidate,
          ...(original.parentContextId && !review.candidate.parentContextId
            ? { parentContextId: original.parentContextId }
            : {}),
          ...(original.recordId && !review.candidate.recordId ? { recordId: original.recordId } : {}),
        }
      : original;
  if (candidate.operation === 'delete') {
    await processDeleteCandidate(exec, item, candidate, reviewId, review, reviewRecord, first);
    return;
  }
  await processSaveCandidate(exec, item, original, candidate, policy, reviewId, review, reviewRecord, first);
}

function throwAggregatedWaits(
  directory: DirectoryModule[],
  permissionModules: Map<string, { connectorName?: string; access: AccessLevel }>,
  reviewWaits: ReviewWait[],
): void {
  if (permissionModules.size) {
    const perModule = new Map<string, AccessLevel>();
    let connectorName: string | undefined;
    for (const [module, info] of permissionModules.entries()) {
      perModule.set(module, info.access);
      if (!connectorName && info.connectorName) connectorName = info.connectorName;
    }
    throw buildPermissionWaitError(perModule, directory, connectorName);
  }
  if (reviewWaits.length) {
    throw buildReviewWaitError(reviewWaits);
  }
}

type CaptureRunState = { checkpoint: CaptureCheckpoint | undefined };

function createCaptureTracePersister(
  host: CaptureService,
  owner: string,
  input: CaptureInput,
  context: JobExecutionContext,
  captureStartedAt: string,
  captureStartMs: number,
  traceId: string,
  state: CaptureRunState,
) {
  return async (
    status: CaptureTrace['status'],
    extra: { reviewIds?: string[]; outcomes?: unknown[]; error?: CaptureTrace['error'] } = {},
  ) => {
    const receiptIds =
      state.checkpoint?.results?.filter(r => r.status === 'saved' && r.recordId).map(r => r.candidateId) ?? [];
    const trace: CaptureTrace = {
      schemaVersion: 1,
      traceId,
      kind: 'capture.records',
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      source: input.source,
      sourceId: input.sourceId,
      status,
      durationMs: Math.max(0, Date.now() - captureStartMs),
      ...(state.checkpoint?.candidates ? { extractedCount: state.checkpoint.candidates.length } : {}),
      ...(extra.reviewIds?.length ? { reviewIds: extra.reviewIds } : {}),
      ...(receiptIds.length ? { receiptIds } : {}),
      ...(extra.outcomes?.length ? { outcomes: extra.outcomes } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      createdAt: captureStartedAt,
      updatedAt: new Date().toISOString(),
    };
    await writeTraceBestEffort({ capture: host }, owner, trace, context);
  };
}

async function persistCaptureErrorTrace(
  persistCaptureTrace: ReturnType<typeof createCaptureTracePersister>,
  context: JobExecutionContext,
  state: CaptureRunState,
  error: unknown,
): Promise<void> {
  const waitErr = error instanceof JobWaitError ? error : undefined;
  const status: CaptureTrace['status'] =
    waitErr && (waitErr.status === 'waiting_permission' || waitErr.status === 'waiting_review')
      ? waitErr.status
      : context.signal.aborted
        ? 'cancelled'
        : 'failed';
  const waitReviews =
    waitErr && isRecord(waitErr.result) && Array.isArray(waitErr.result.reviewIds)
      ? waitErr.result.reviewIds.filter((id): id is string => typeof id === 'string')
      : waitErr && isRecord(waitErr.result) && typeof waitErr.result.reviewId === 'string'
        ? [waitErr.result.reviewId]
        : undefined;
  await persistCaptureTrace(status, {
    ...(waitReviews?.length ? { reviewIds: waitReviews } : {}),
    ...(state.checkpoint?.results?.length ? { outcomes: state.checkpoint.results } : {}),
    ...(!waitErr
      ? {
          error: {
            ...(typeof (error as { code?: string }).code === 'string'
              ? { code: (error as { code?: string }).code }
              : {}),
            message: error instanceof Error ? error.message.slice(0, 500) : 'Record capture failed.',
            ...(errorOrigin(error) ? { at: errorOrigin(error) } : {}),
          },
        }
      : {}),
  });
}

export async function runCapture(
  host: CaptureService,
  raw: unknown,
  context: JobExecutionContext,
  options: CaptureRunOptions = {},
): Promise<JobOutcome> {
  if (host.options.requireSafety && !host.options.safety)
    throw new JobWaitError(
      'waiting_configuration',
      'SAFETY_UNAVAILABLE',
      'The safety classifier must be configured before automatic capture can continue.',
    );
  const input = validateCaptureInput(raw);
  const owner = context.lease.ownerDid;
  const captureStartedAt = context.lease.job.createdAt;
  const captureStartMs = Date.now();
  const traceId =
    context.lease.job.kind === 'capture.records'
      ? context.lease.job.id
      : `${context.lease.job.id}:capture:${hash(canonicalJson({ sourceId: input.sourceId, candidates: input.candidates ?? null })).slice(0, 12)}`;
  const state: CaptureRunState = {
    checkpoint: context.lease.checkpoint as CaptureCheckpoint | undefined,
  };
  const persistCaptureTrace = createCaptureTracePersister(
    host,
    owner,
    input,
    context,
    captureStartedAt,
    captureStartMs,
    traceId,
    state,
  );

  try {
    if (await isSourceSuppressed(host, owner, input, options, context)) {
      await persistCaptureTrace('completed', { outcomes: [{ skipped: 'source-forgotten' }] });
      return { result: { records: [], skipped: 'source-forgotten' } };
    }
    const directory = options.prefetched?.directory ?? (await host.directory(owner, context));
    const activeCheckpoint = prepareCheckpointCandidates(input, context, state);
    const exec = createExecutionContext(host, owner, input, options, directory, context, activeCheckpoint);
    await precheckBatchSafety(exec);

    const save = (candidate: CaptureCandidate, first: boolean) => processCandidate(exec, candidate, first);
    const parentsOrdered = orderParentCandidates(activeCheckpoint, directory);
    for (const parentCandidate of parentsOrdered) {
      await save(parentCandidate, true);
      exec.invalidateCollection(parentCandidate.module, parentCandidate.path, parentCandidate.parentContextId);
    }
    if (parentsOrdered.length) exec.invalidateCollection();
    const lanes = await buildExecutionLanes(activeCheckpoint, directory, new Set(parentsOrdered), exec.getReviewRecord);
    await runLanesWithRetry(lanes, save, context);

    // In the order the records were asked for, whatever order they finished in.
    const asked = new Map(activeCheckpoint.candidates.map((candidate, index) => [candidate.id, index]));
    activeCheckpoint.results.sort((a, b) => (asked.get(a.candidateId) ?? 0) - (asked.get(b.candidateId) ?? 0));
    exec.reviewWaits.sort(
      (a, b) =>
        (asked.get(a.reviewId.replace(/^capture-/, '')) ?? 0) - (asked.get(b.reviewId.replace(/^capture-/, '')) ?? 0),
    );
    throwAggregatedWaits(directory, exec.permissionModules, exec.reviewWaits);

    const records = activeCheckpoint.results;
    await persistCaptureTrace('completed', { outcomes: records });
    return { result: { records } };
  } catch (error) {
    await persistCaptureErrorTrace(persistCaptureTrace, context, state, error);
    throw error;
  }
}
