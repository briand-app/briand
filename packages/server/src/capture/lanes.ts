import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { captureDescriptors, type DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson } from '@briand/shared/record-schema';
import type { CaptureCandidate, CaptureReview } from '@briand/shared/workspace-protocol';
import {
  describeFailure,
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
} from '../background-job-runner.js';
import { ancestorChain, extractTypedRefs, readTypedRefValues, type TypedRef } from './links.js';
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

async function findSelfRefCoupling(
  candidates: CaptureCandidate[],
  rootSet: Set<CaptureCandidate>,
  directory: DirectoryModule[],
  getReviewRecord: (reviewId: string) => Promise<BackgroundDataRecord | undefined>,
): Promise<{
  selfRefCoupledIds: Set<string>;
  selfRefModules: Set<string>;
  effectiveDataById: Map<string, Record<string, unknown>>;
}> {
  const selfRefCoupledIds = new Set<string>();
  const selfRefModules = new Set<string>();
  const effectiveDataById = new Map<string, Record<string, unknown>>();
  // Identify only candidates that actually participate in a same-type self-reference chain
  // (either citing a self-ref field or targeted by a sibling in this batch) so independent
  // rows keep SAVE_CONCURRENCY parallelism while base->derived chains strictly serialize.
  const byModPath = new Map<string, CaptureCandidate[]>();
  for (const candidate of candidates) {
    if (rootSet.has(candidate)) continue;
    const mp = `${candidate.module}\0${candidate.path}`;
    const list = byModPath.get(mp) ?? [];
    list.push(candidate);
    byModPath.set(mp, list);
  }
  for (const [mp, group] of byModPath.entries()) {
    const [mod, pName] = mp.split('\0');
    const item = directory.find(entry => entry.bundle.definition.module === mod);
    const desc = item && captureDescriptors(item.bundle).find(p => p.path === pName);
    const selfRefs = extractTypedRefs(desc?.schema).filter(r => r.targetType === pName);
    if (!selfRefs.length) continue;
    const referencedVals = new Set<string>();
    for (const cand of group) {
      const rev = (await getReviewRecord(`capture-${cand.id}`))?.data as unknown as CaptureReview | undefined;
      effectiveDataById.set(cand.id, rev?.status === 'approved' ? rev.candidate.data : cand.data);
    }
    for (const cand of group) {
      const data = effectiveDataById.get(cand.id) ?? cand.data;
      for (const ref of selfRefs) {
        const vals = readTypedRefValues(data, ref);
        if (vals.length) {
          selfRefCoupledIds.add(cand.id);
          selfRefModules.add(mp);
          for (const v of vals) referencedVals.add(`${ref.targetField}:${v}`);
        }
      }
    }
    if (referencedVals.size) {
      for (const cand of group) {
        const data = effectiveDataById.get(cand.id) ?? cand.data;
        for (const ref of selfRefs) {
          const v = data[ref.targetField];
          if (typeof v === 'string' && referencedVals.has(`${ref.targetField}:${v.trim()}`)) {
            selfRefCoupledIds.add(cand.id);
          }
        }
      }
    }
  }
  return { selfRefCoupledIds, selfRefModules, effectiveDataById };
}

function topoSortSelfRefLane(
  lane: CaptureCandidate[],
  selfRefs: TypedRef[],
  effectiveDataById: Map<string, Record<string, unknown>>,
): CaptureCandidate[] {
  const byTargetVal = new Map<string, CaptureCandidate>();
  for (const cand of lane) {
    const data = effectiveDataById.get(cand.id) ?? cand.data;
    for (const ref of selfRefs) {
      const v = data[ref.targetField];
      if (typeof v === 'string' && v.trim()) byTargetVal.set(`${ref.targetField}:${v.trim()}`, cand);
    }
  }
  const ordered: CaptureCandidate[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (cand: CaptureCandidate) => {
    if (visited.has(cand.id) || visiting.has(cand.id)) return;
    visiting.add(cand.id);
    const data = effectiveDataById.get(cand.id) ?? cand.data;
    for (const ref of selfRefs) {
      for (const v of readTypedRefValues(data, ref)) {
        const dep = byTargetVal.get(`${ref.targetField}:${v}`);
        if (dep && dep.id !== cand.id) visit(dep);
      }
    }
    visiting.delete(cand.id);
    visited.add(cand.id);
    ordered.push(cand);
  };
  for (const cand of lane) visit(cand);
  return ordered;
}

/**
 * Groups leaf candidates into parallel execution lanes: two records that could be the same thing
 * (same record, same identity, identical fields, or coupled self-references) share a lane and take turns.
 */
export async function buildExecutionLanes(
  checkpoint: CaptureCheckpoint,
  directory: DirectoryModule[],
  rootSet: Set<CaptureCandidate>,
  getReviewRecord: (reviewId: string) => Promise<BackgroundDataRecord | undefined>,
): Promise<CaptureCandidate[][]> {
  const { selfRefCoupledIds, selfRefModules, effectiveDataById } = await findSelfRefCoupling(
    checkpoint.candidates,
    rootSet,
    directory,
    getReviewRecord,
  );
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
    const effectiveData = approvedCand?.data ?? effectiveDataById.get(candidate.id) ?? resolved?.data ?? candidate.data;
    const item = directory.find(entry => entry.bundle.definition.module === candidate.module);
    const identity = item?.bundle.source === 'imported' ? (item.capture.identityFields?.[candidate.path] ?? []) : [];
    const same = selfRefCoupledIds.has(candidate.id)
      ? `selfref:${candidate.path}`
      : effectiveRecordId
        ? `record:${effectiveRecordId}`
        : identity.length && identity.every(field => effectiveData[field] !== undefined && effectiveData[field] !== '')
          ? `identity:${canonicalJson(identity.map(field => effectiveData[field] ?? null))}`
          : `fields:${hash(canonicalJson(effectiveData))}`;
    const key = `${candidate.module}\0${candidate.path}\0${effectiveParentContextId ?? ''}\0${same}`;
    lanes.set(key, [...(lanes.get(key) ?? []), candidate]);
  }
  // For types with same-type self-references (e.g. release.baseReleaseIds -> release.releaseId),
  // topologically order referenced base candidates before derived candidates in their shared lane.
  for (const [laneKey, lane] of lanes.entries()) {
    const [mod, pName] = laneKey.split('\0');
    if (!selfRefModules.has(`${mod}\0${pName}`) || lane.length < 2) continue;
    const item = directory.find(entry => entry.bundle.definition.module === mod);
    const desc = item && captureDescriptors(item.bundle).find(p => p.path === pName);
    const selfRefs = extractTypedRefs(desc?.schema).filter(r => r.targetType === pName);
    if (!selfRefs.length) continue;
    lanes.set(laneKey, topoSortSelfRefLane(lane, selfRefs, effectiveDataById));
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
