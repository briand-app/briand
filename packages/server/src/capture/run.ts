import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import {
  captureDescriptors,
  hasSensitiveFields,
  moduleFingerprintSource,
  type DirectoryModule,
} from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { canonicalJson, isRecord, validRecordParent } from '@briand/shared/record-schema';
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
import { completeDateTimes } from '../record-repair.js';
import { WATCHLIST_MODULE, WATCHLIST_STOCK_PATH, watchlistCandidates } from '../record-requests.js';
import { validateImportedSchema } from '../schema-validation.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import { withUsageScope } from '../usage-meter.js';
import { resolvePendingParentLink } from './candidate-access.js';
import { processDeleteCandidate } from './candidate-delete.js';
import { processSaveCandidate } from './candidate-save.js';
import { extractCandidates } from './extract.js';
import { buildExecutionLanes, orderParentCandidates, runLanesWithRetry } from './lanes.js';
import { isExcerptSupported } from './parsing.js';
import { createSyntheticWatchlistRoot, placeNested } from './placement.js';
import {
  ACCESS_RANK,
  extractPermissionRequest,
  hash,
  mergeAccessLevel,
  safetyKey,
  type AccessLevel,
  type CandidateExecutionContext,
  type CaptureCheckpoint,
  type CaptureCheckpointTrace,
  type CaptureHost,
  type CaptureInput,
  type CaptureRunOptions,
  type ReviewWait,
} from './types.js';
import { validateCaptureInput } from './validation.js';

async function isSourceSuppressed(
  host: CaptureHost,
  owner: string,
  input: CaptureInput,
  options: CaptureRunOptions,
  context: JobExecutionContext,
): Promise<boolean> {
  const purgeRows = options.prefetched?.purgeRows ?? (await host.records(owner, DATA_PROTOCOL_URI, 'purge', context));
  const suppressed = new Set(
    purgeRows
      .flatMap(record => [
        record.data.targetDigest,
        ...(Array.isArray(record.data.cascadedDigests) ? record.data.cascadedDigests : []),
      ])
      .filter((value): value is string => typeof value === 'string'),
  );
  return Boolean(
    (input.conversationId && suppressed.has(await purgeTargetDigest('conversation', input.conversationId))) ||
      (input.messageId && suppressed.has(await purgeTargetDigest('message', input.messageId))),
  );
}

async function prepareCheckpointCandidates(
  host: CaptureHost,
  owner: string,
  input: CaptureInput,
  options: CaptureRunOptions,
  directory: DirectoryModule[],
  context: JobExecutionContext,
  state: { checkpoint: CaptureCheckpoint | undefined; traceMeta: CaptureCheckpointTrace },
): Promise<CaptureCheckpoint> {
  if (!state.checkpoint?.candidates) {
    state.traceMeta = {};
    const candidates = await extractCandidates(host, input, directory, context, state.traceMeta);
    const checkpoint: CaptureCheckpoint = { candidates, results: [], resolved: {}, trace: state.traceMeta };
    state.checkpoint = checkpoint;
    // Explicit ticker lists may arrive from MCP before its wallet has a watchlist.
    // Pin the root choice in this job before writing any stocks.
    if (
      options.directRequest &&
      input.source === 'mcp' &&
      watchlistCandidates(input.text) &&
      checkpoint.candidates.length &&
      checkpoint.candidates.every(
        candidate =>
          candidate.module === WATCHLIST_MODULE &&
          candidate.path === WATCHLIST_STOCK_PATH &&
          !candidate.parentContextId,
      )
    ) {
      const policy = (await host.policies(owner, context)).find(item => item.module === WATCHLIST_MODULE);
      if (policy?.mode !== 'disabled') {
        await host.options.data(
          owner,
          { operation: 'check-access', module: WATCHLIST_MODULE, access: 'write' },
          context,
        );
        const roots = await host.records(owner, WATCHLIST_MODULE, 'watchlist', context);
        if (roots.length > 1)
          throw new JobExecutionError(
            'WATCHLIST_PARENT_REQUIRED',
            'Choose a watchlist with record_search, then submit the symbols with its parentContextId and a new request ID.',
            false,
          );
        if (roots.length) {
          const parent = roots[0].contextId;
          if (!validRecordParent(WATCHLIST_STOCK_PATH, parent))
            throw new JobExecutionError('INVALID_PARENT', 'The watchlist has no usable record context.', false);
          for (const candidate of checkpoint.candidates) candidate.parentContextId = parent;
        } else {
          const root = createSyntheticWatchlistRoot(input);
          checkpoint.watchlistRootCandidateId = root.id;
          checkpoint.candidates.unshift(root);
        }
      }
    }
    const watchlistRootIndex = input.candidates?.findIndex(candidate => candidate.key === 'watchlist-root') ?? -1;
    if (watchlistRootIndex >= 0) checkpoint.watchlistRootCandidateId = checkpoint.candidates[watchlistRootIndex]?.id;
    const hasUnplacedNested = checkpoint.candidates.some(candidate => {
      if (candidate.parentContextId || candidate.parentCandidateId) return false;
      if (
        candidate.module === WATCHLIST_MODULE &&
        candidate.path === WATCHLIST_STOCK_PATH &&
        checkpoint.watchlistRootCandidateId
      )
        return false;
      const item = directory.find(entry => entry.bundle.definition.module === candidate.module);
      return Boolean(item && appPathParent(item.bundle, candidate.path));
    });
    const interactivePlacement = options.directRequest === true || context.lease.job.origin?.channel === 'mcp';
    if (!input.candidates || hasUnplacedNested) {
      await placeNested(host, owner, input, checkpoint, directory, context, interactivePlacement);
    }
    context.checkpoint('extracted', checkpoint);
    return checkpoint;
  }
  if (state.checkpoint.candidates.some(candidate => candidate.needsPlacement)) {
    const interactivePlacement = options.directRequest === true || context.lease.job.origin?.channel === 'mcp';
    await placeNested(host, owner, input, state.checkpoint, directory, context, interactivePlacement);
    context.checkpoint('placed', state.checkpoint);
  }
  return state.checkpoint;
}

function createDeleteAccessChecker(
  host: CaptureHost,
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
  host: CaptureHost,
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
    const automatic =
      (exec.options.directRequest === true && (!policy || policy.mode === 'requested')) ||
      (policy?.mode === 'automatic' && policy.moduleFingerprint === hash(moduleFingerprintSource(item.bundle)));
    const willReview =
      (!review || review.status === 'pending') &&
      (!automatic ||
        candidate.ambiguous ||
        candidate.confidence < 0.9 ||
        !isExcerptSupported(exec.input.text, candidate.evidence.excerpt) ||
        hasSensitiveFields(candidate.data, item.capture));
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

  const verdict = await exec.host.options.safety.check({
    stage: 'tool',
    intent:
      "authorized_first_party_user_record_batch: save or remove the authenticated owner's supported facts in their encrypted DWN under their module consent policy.",
    content: { operations: batchOps.map(op => op.payload) },
    signal: exec.context.signal,
  });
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
          ...(original.defaultedFields?.length && !review.candidate.defaultedFields?.length
            ? { defaultedFields: original.defaultedFields }
            : {}),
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
    const entries = [...permissionModules.entries()];
    const labels = entries.map(
      ([module]) => directory.find(item => item.bundle.definition.module === module)?.bundle.label ?? module,
    );
    const connectorName = entries.map(([, info]) => info.connectorName).find(Boolean);
    const access = entries.some(([, info]) => info.access === 'delete')
      ? 'delete'
      : entries.some(([, info]) => info.access === 'write')
        ? 'write'
        : 'read';
    const distinctAccess = new Set(entries.map(([, info]) => info.access));
    const moduleAccess =
      distinctAccess.size > 1 ? Object.fromEntries(entries.map(([module, info]) => [module, info.access])) : undefined;
    const message = moduleAccess
      ? `Allow access to ${labels.join(' and ')} to complete the requested changes.`
      : `Allow ${labels.join(' and ')} access to ${access === 'delete' ? 'remove' : access === 'read' ? 'read' : 'save'} the requested records.`;
    throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', message, {
      permissionRequest: {
        modules: entries.map(([module]) => module),
        access,
        ...(moduleAccess ? { moduleAccess } : {}),
        ...(connectorName ? { connectorName } : {}),
      },
    });
  }
  if (reviewWaits.length) {
    const [first] = reviewWaits;
    const mergedRequiredAccess: Record<string, AccessLevel> = {};
    for (const wait of reviewWaits) {
      for (const [mod, level] of Object.entries(wait.requiredAccess ?? {})) {
        mergeAccessLevel(mergedRequiredAccess, mod, level);
      }
    }
    throw new JobWaitError(
      'waiting_review',
      first.code,
      reviewWaits.length === 1 ? first.message : `${reviewWaits.length} records are waiting for your review.`,
      {
        reviewId: first.reviewId,
        reviewIds: reviewWaits.map(wait => wait.reviewId),
        ...(first.issues ? { issues: first.issues } : {}),
        ...(Object.keys(mergedRequiredAccess).length ? { requiredAccess: mergedRequiredAccess } : {}),
      },
    );
  }
}

type CaptureRunState = { checkpoint: CaptureCheckpoint | undefined; traceMeta: CaptureCheckpointTrace };

function createCaptureTracePersister(
  host: CaptureHost,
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
      ...(state.traceMeta.model ? { model: state.traceMeta.model } : {}),
      ...(state.traceMeta.usage ? { usage: state.traceMeta.usage } : {}),
      durationMs: Math.max(0, Date.now() - captureStartMs),
      ...(state.traceMeta.generationId ? { generationId: state.traceMeta.generationId } : {}),
      ...(state.traceMeta.finishReason ? { finishReason: state.traceMeta.finishReason } : {}),
      ...(state.traceMeta.reasoningDetails?.length ? { reasoningDetails: state.traceMeta.reasoningDetails } : {}),
      ...(state.traceMeta.policy ? { policy: state.traceMeta.policy } : {}),
      ...(state.traceMeta.rawOutput ? { rawOutput: state.traceMeta.rawOutput } : {}),
      ...(state.checkpoint?.candidates ? { extractedCount: state.checkpoint.candidates.length } : {}),
      ...(state.traceMeta.rejectedCandidates?.length ? { rejectedCandidates: state.traceMeta.rejectedCandidates } : {}),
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
  host: CaptureHost,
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
  return withUsageScope({ accountId: owner, operationId: context.lease.job.id, purpose: 'memory' }, async () => {
    const captureStartedAt = context.lease.job.createdAt;
    const captureStartMs = Date.now();
    const traceId =
      context.lease.job.kind === 'capture.records'
        ? context.lease.job.id
        : `${context.lease.job.id}:capture:${hash(canonicalJson({ sourceId: input.sourceId, candidates: input.candidates ?? null })).slice(0, 12)}`;
    const initialCheckpoint = context.lease.checkpoint as CaptureCheckpoint | undefined;
    const state: CaptureRunState = {
      checkpoint: initialCheckpoint,
      traceMeta: initialCheckpoint?.trace ?? {},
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
      const activeCheckpoint = await prepareCheckpointCandidates(
        host,
        owner,
        input,
        options,
        directory,
        context,
        state,
      );
      const exec = createExecutionContext(host, owner, input, options, directory, context, activeCheckpoint);
      await precheckBatchSafety(exec);

      const save = (candidate: CaptureCandidate, first: boolean) => processCandidate(exec, candidate, first);
      const parentsOrdered = orderParentCandidates(activeCheckpoint, directory);
      for (const parentCandidate of parentsOrdered) await save(parentCandidate, true);
      const lanes = await buildExecutionLanes(
        activeCheckpoint,
        directory,
        new Set(parentsOrdered),
        exec.getReviewRecord,
      );
      await runLanesWithRetry(lanes, save, context);

      // In the order the records were asked for, whatever order they finished in.
      const asked = new Map(activeCheckpoint.candidates.map((candidate, index) => [candidate.id, index]));
      activeCheckpoint.results.sort((a, b) => (asked.get(a.candidateId) ?? 0) - (asked.get(b.candidateId) ?? 0));
      exec.reviewWaits.sort(
        (a, b) =>
          (asked.get(a.reviewId.replace(/^capture-/, '')) ?? 0) - (asked.get(b.reviewId.replace(/^capture-/, '')) ?? 0),
      );
      throwAggregatedWaits(directory, exec.permissionModules, exec.reviewWaits);

      const records = activeCheckpoint.results.filter(
        result => result.candidateId !== activeCheckpoint.watchlistRootCandidateId,
      );
      const modules = [
        ...new Set(
          records
            .filter(result => result.status === 'saved' || result.status === 'duplicate')
            .map(result => result.module),
        ),
      ];
      await persistCaptureTrace('completed', { outcomes: records });
      return {
        result: { records },
        ...(modules.length
          ? {
              followups: [
                {
                  kind: 'apps.suggest' as const,
                  title: 'Find useful apps for your data',
                  input: { modules },
                  idempotencyKey: `suggest:${context.lease.job.id}`,
                },
              ],
            }
          : {}),
      };
    } catch (error) {
      await persistCaptureErrorTrace(persistCaptureTrace, context, state, error);
      throw error;
    }
  });
}
