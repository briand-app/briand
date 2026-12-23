import { createHash } from 'node:crypto';
import { MAX_BACKGROUND_FILE_BYTES, schemaAllowsFileReference } from '@briand/shared/files-protocol';
import { captureDescriptors } from '@briand/shared/module-directory';
import type { CaptureFileLink, CaptureReceipt, CaptureReview } from '@briand/shared/workspace-protocol';
import { JobExecutionError } from '../background-job-runner.js';
import type { BackgroundWorkspace } from './service.js';
import type { ReviewDecision, ReviewFileAttachmentChoice } from './types.js';

/** Reads bounded file or attachment metadata (16 MiB cap + SHA-256) for review links. */
async function readAttachedFileMetadata(
  host: BackgroundWorkspace,
  owner: string,
  kind: 'file' | 'attachment',
  recordId: string,
): Promise<
  | { ok: true; name?: string; mediaType?: string; byteLength: number; sha256?: string }
  | { ok: false; reason: 'not_found' | 'too_large'; message: string }
> {
  if (kind === 'file') {
    const read = await host.data(owner, {
      operation: 'read-file',
      recordId,
      maxBytes: MAX_BACKGROUND_FILE_BYTES,
    });
    if (!read.file) {
      return { ok: false, reason: 'not_found', message: 'Selected file was not found in your Files collection.' };
    }
    if (read.file.byteLength <= 0 || read.file.byteLength > MAX_BACKGROUND_FILE_BYTES) {
      return { ok: false, reason: 'too_large', message: 'Selected file exceeds the 16 MiB limit.' };
    }
    return {
      ok: true,
      name: read.file.name,
      mediaType: read.file.mediaType,
      byteLength: read.file.byteLength,
      sha256: read.file.sha256,
    };
  }
  const read = await host.data(owner, { operation: 'attachment', recordId });
  if (!read.attachment?.data) {
    return { ok: false, reason: 'not_found', message: 'Selected attachment was not found.' };
  }
  const buf = Buffer.from(read.attachment.data, 'base64');
  if (buf.byteLength <= 0 || buf.byteLength > MAX_BACKGROUND_FILE_BYTES) {
    return { ok: false, reason: 'too_large', message: 'Selected attachment exceeds the 16 MiB limit.' };
  }
  return {
    ok: true,
    name: read.attachment.filename,
    mediaType: read.attachment.mimeType,
    byteLength: buf.byteLength,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

/** Records every decision first, then resumes each affected job once, so a request saves as a whole. */
export async function decideReviews(
  host: BackgroundWorkspace,
  owner: string,
  decisions: ReviewDecision[],
  requestId: string,
): Promise<CaptureReview[]> {
  const pending = new Map((await host.capture.reviews(owner)).map(review => [review.reviewId, review]));
  for (const decision of decisions) {
    const review = pending.get(decision.reviewId);
    if (review && host.coordinator.jobs.get(owner, review.jobId).status === 'cancelled')
      throw new JobExecutionError(
        'REVIEW_CANCELLED',
        'This captured change was cancelled or its source was forgotten.',
        false,
      );
  }
  const resolveAttachedFileLinks = async (
    review: CaptureReview | undefined,
    choices: readonly ReviewFileAttachmentChoice[] | undefined,
  ): Promise<CaptureFileLink[] | undefined> => {
    if (!review || !choices?.length) return undefined;
    const directory = await host.capture.directory(owner);
    const bundle = directory.find(item => item.bundle.definition.module === review.candidate.module)?.bundle;
    const pathSchema = bundle
      ? captureDescriptors(bundle).find(p => p.path === review.candidate.path)?.schema
      : undefined;
    if (!pathSchema) {
      throw new JobExecutionError(
        'INVALID_FILE_LINK_FIELD',
        'Could not verify target record schema for attached files.',
        false,
      );
    }
    const resolved: CaptureFileLink[] = [];
    for (const choice of choices.slice(0, 8)) {
      const fieldCheck = schemaAllowsFileReference(pathSchema, choice.field);
      if (!fieldCheck.allowed) {
        throw new JobExecutionError(
          'INVALID_FILE_LINK_FIELD',
          `Field "${choice.field}" does not accept a Files RecordReference.`,
          false,
        );
      }
      const fileMeta = await readAttachedFileMetadata(host, owner, choice.kind, choice.recordId);
      if (!fileMeta.ok) {
        throw new JobExecutionError(
          fileMeta.reason === 'not_found' ? 'FILE_NOT_FOUND' : 'FILE_TOO_LARGE',
          fileMeta.message,
          false,
        );
      }
      resolved.push({
        field: choice.field,
        kind: choice.kind,
        targetRecordId: choice.recordId,
        isArray: fieldCheck.isArray,
        ...(fileMeta.name ? { name: fileMeta.name } : {}),
        ...(fileMeta.mediaType ? { mediaType: fileMeta.mediaType } : {}),
        byteLength: fileMeta.byteLength,
        ...(fileMeta.sha256 ? { sha256: fileMeta.sha256 } : {}),
      });
    }
    return resolved;
  };

  const decided: CaptureReview[] = [];
  const failures: unknown[] = [];
  let next = 0;
  const work = async () => {
    while (next < decisions.length) {
      const index = next++;
      const decision = decisions[index];
      try {
        const verifiedFiles =
          decision.verdict === 'approved'
            ? await resolveAttachedFileLinks(pending.get(decision.reviewId), decision.fileLinks)
            : undefined;
        decided.push(
          await host.capture.decideReview(
            owner,
            decision.reviewId,
            decision.verdict,
            `${requestId}:${index}`,
            decision.data,
            decision.recordId,
            decision.parentContextId,
            verifiedFiles,
            decision.keepOriginalFiles,
          ),
        );
      } catch (error) {
        failures.push(error);
      }
    }
  };
  host.deciding.set(owner, (host.deciding.get(owner) ?? 0) + 1);
  try {
    await Promise.all(Array.from({ length: Math.min(4, decisions.length) }, work));
  } finally {
    const left = host.deciding.get(owner)! - 1;
    if (left > 0) host.deciding.set(owner, left);
    else host.deciding.delete(owner);
  }
  if (failures.length)
    console.warn(
      JSON.stringify({
        event: 'review_decisions',
        asked: decisions.length,
        decided: decided.length,
        failed: failures.length,
        codes: [
          ...new Set(
            failures.map(failure =>
              String((failure as { code?: unknown })?.code ?? (failure instanceof Error ? failure.name : 'unknown')),
            ),
          ),
        ],
      }),
    );
  for (const jobId of new Set(decided.map(review => review.jobId))) {
    if (host.coordinator.jobs.get(owner, jobId).status === 'waiting_review') host.coordinator.jobs.resume(owner, jobId);
  }
  host.coordinator.jobRunner.tick();
  if (failures.length) throw failures[0];
  return decided;
}

export function continueDecidedReviews(
  host: BackgroundWorkspace,
  owner: string,
  reviews: readonly CaptureReview[],
): void {
  if (host.deciding.has(owner)) return;
  const byJob = new Map<string, CaptureReview[]>();
  for (const review of reviews) byJob.set(review.jobId, [...(byJob.get(review.jobId) ?? []), review]);
  const now = Date.now();
  let resumed = false;
  for (const [jobId, list] of byJob) {
    if (
      list.some(review => review.status === 'pending') ||
      !list.some(review => review.status === 'approved' || review.status === 'dismissed')
    )
      continue;
    if (now - (host.continued.get(jobId) ?? 0) < 60_000) continue;
    try {
      const job = host.coordinator.jobs.get(owner, jobId);
      if (job.status !== 'waiting_review' || now - Date.parse(job.updatedAt) < host.decidedGraceMs) continue;
      host.continued.set(jobId, now);
      host.coordinator.jobs.resume(owner, jobId);
      resumed = true;
      console.warn(JSON.stringify({ event: 'decided_request_continued', job: jobId }));
    } catch {
      /* The job is gone; its reviews are filtered out below. */
    }
  }
  if (host.continued.size > 500)
    for (const [jobId, at] of host.continued) if (now - at > 60_000) host.continued.delete(jobId);
  if (resumed) host.coordinator.jobRunner.tick();
}

export function filterActionableReviews<T extends CaptureReview>(
  host: BackgroundWorkspace,
  owner: string,
  reviews: T[],
): T[] {
  return reviews.filter(review => {
    if (review.status !== 'pending' && review.status !== 'approved') return false;
    try {
      return host.coordinator.jobs.get(owner, review.jobId).status !== 'cancelled';
    } catch {
      return false;
    }
  });
}

export function redactForgottenReceipt<T extends CaptureReceipt>(
  host: BackgroundWorkspace,
  owner: string,
  receipt: T,
): T {
  const evidence = receipt.evidence;
  const forgotten = [evidence.sourceId, evidence.conversationId, evidence.messageId].some(
    id => id && host.coordinator.jobs.isForgottenSource(owner, id),
  );
  return forgotten ? { ...receipt, evidence: { ...evidence, excerpt: '' } } : receipt;
}
