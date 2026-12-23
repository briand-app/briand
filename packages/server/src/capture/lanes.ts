import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson } from '@briand/shared/record-schema';
import type { CaptureCandidate, CaptureReview } from '@briand/shared/workspace-protocol';
import {
  describeFailure,
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
} from '../background-job-runner.js';
import { ancestorChain } from './links.js';
import { hash, SAVE_CONCURRENCY, type CaptureCheckpoint } from './types.js';

/**
 * Parent records a request creates must exist before the nested children that go in them
 * (including multi-level chains and cross-module parents). Leaf records run in parallel lanes.
 */
export function orderParentCandidates(checkpoint: CaptureCheckpoint, directory: DirectoryModule[]): CaptureCandidate[] {
  const candidateById = new Map(checkpoint.candidates.map(candidate => [candidate.id, candidate]));
  const parentIds = new Set(
    checkpoint.candidates.map(candidate => candidate.parentCandidateId).filter((id): id is string => Boolean(id)),
  );
  const unplacedAncestorKeys = new Set<string>();
  for (const candidate of checkpoint.candidates) {
    if (candidate.parentContextId || candidate.parentCandidateId) continue;
    const item = directory.find(entry => entry.bundle.definition.module === candidate.module);
    if (!item) continue;
    for (const step of ancestorChain(item.bundle, candidate.path, directory)) {
      unplacedAncestorKeys.add(`${step.module}\0${step.path}`);
    }
  }
  const linkDepthOf = (candidate: CaptureCandidate): number => {
    let depth = 0;
    let current: CaptureCandidate | undefined = candidate;
    const visited = new Set<string>();
    while (current?.parentCandidateId && !visited.has(current.id)) {
      visited.add(current.id);
      current = candidateById.get(current.parentCandidateId);
      depth++;
    }
    return depth;
  };
  const schemaDepthOf = (candidate: CaptureCandidate): number => {
    const item = directory.find(entry => entry.bundle.definition.module === candidate.module);
    if (item) return ancestorChain(item.bundle, candidate.path, directory).length;
    return Math.max(0, candidate.path.split('/').length - 1);
  };
  const depthOf = (candidate: CaptureCandidate): number => Math.max(linkDepthOf(candidate), schemaDepthOf(candidate));
  return checkpoint.candidates
    .filter(
      candidate => parentIds.has(candidate.id) || unplacedAncestorKeys.has(`${candidate.module}\0${candidate.path}`),
    )
    .sort((a, b) => depthOf(a) - depthOf(b) || schemaDepthOf(a) - schemaDepthOf(b) || linkDepthOf(a) - linkDepthOf(b));
}

/**
 * Groups leaf candidates into parallel execution lanes: two records that could be the same thing
 * (same record, same identity, or identical fields) share a lane and take turns.
 */
export async function buildExecutionLanes(
  checkpoint: CaptureCheckpoint,
  directory: DirectoryModule[],
  rootSet: Set<CaptureCandidate>,
  getReviewRecord: (reviewId: string) => Promise<BackgroundDataRecord | undefined>,
): Promise<CaptureCandidate[][]> {
  const lanes = new Map<string, CaptureCandidate[]>();
  const leafCandidates = checkpoint.candidates.filter(candidate => !rootSet.has(candidate));
  const reviewRecords: Array<BackgroundDataRecord | undefined> = new Array(leafCandidates.length);
  let nextIdx = 0;
  const loadReviewsWorker = async () => {
    while (nextIdx < leafCandidates.length) {
      const idx = nextIdx++;
      reviewRecords[idx] = await getReviewRecord(`capture-${leafCandidates[idx]!.id}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, leafCandidates.length) }, loadReviewsWorker));
  for (let i = 0; i < leafCandidates.length; i++) {
    const candidate = leafCandidates[i]!;
    const review = reviewRecords[i]?.data as unknown as CaptureReview | undefined;
    const approvedCand = review?.status === 'approved' ? review.candidate : undefined;
    const resolved = checkpoint.resolved[candidate.id];
    const effectiveRecordId = approvedCand?.recordId ?? resolved?.recordId ?? candidate.recordId;
    const effectiveParentContextId = approvedCand?.parentContextId ?? candidate.parentContextId;
    const effectiveData = approvedCand?.data ?? resolved?.data ?? candidate.data;
    const item = directory.find(entry => entry.bundle.definition.module === candidate.module);
    const identity = item?.bundle.source === 'imported' ? (item.capture.identityFields?.[candidate.path] ?? []) : [];
    const same = effectiveRecordId
      ? `record:${effectiveRecordId}`
      : identity.length && identity.every(field => effectiveData[field] !== undefined && effectiveData[field] !== '')
        ? `identity:${canonicalJson(identity.map(field => effectiveData[field] ?? null))}`
        : `fields:${hash(canonicalJson(effectiveData))}`;
    const key = `${candidate.module}\0${candidate.path}\0${effectiveParentContextId ?? ''}\0${same}`;
    lanes.set(key, [...(lanes.get(key) ?? []), candidate]);
  }
  return [...lanes.values()];
}

export async function runLanesWithRetry(
  lanes: CaptureCandidate[][],
  save: (candidate: CaptureCandidate, first: boolean) => Promise<void>,
  context: JobExecutionContext,
): Promise<void> {
  const waiting = [...lanes];
  let failure: { error: unknown } | undefined;
  // Records that failed for a reason that may pass (the worker or the wallet stumbling while several writes
  // were under way). Each is tried once more, alone, after the rest; failing the whole attempt for one of
  // them used up the request's few attempts and, live, did so on every save.
  const again: CaptureCandidate[] = [];
  const drain = async () => {
    for (let lane = waiting.shift(); lane && !failure; lane = waiting.shift()) {
      for (const [index, candidate] of lane.entries()) {
        if (failure) return;
        try {
          await save(candidate, index === 0);
        } catch (error) {
          // Waiting on the owner, something that cannot succeed, or the request having ended: stop, as before.
          if (
            error instanceof JobWaitError ||
            (error instanceof JobExecutionError && !error.retryable) ||
            context.signal?.aborted
          ) {
            failure ??= { error };
            return;
          }
          console.warn(
            JSON.stringify({ event: 'record_save_retried', module: candidate.module, ...describeFailure(error) }),
          );
          // The rest of its lane waits behind it, in order.
          again.push(...lane.slice(index));
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, waiting.length) }, drain));
  if (failure) throw failure.error;
  for (const candidate of again) await save(candidate, false);
}
