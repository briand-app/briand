import { useEffect, useSyncExternalStore } from 'react';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { getActiveBriandProtocolUri } from '../confidential/vault';
import type { ModuleAccess } from '@briand/shared/record-schema';
import { plural, typeLabel } from '@briand/shared/record-display';
import { ApiError } from '../api';
import { browserAttachments } from '../attachment-store';
import { backgroundApi, browserBackground } from '../background-client';
import { browserData } from '../enbox';
import { retrySignInNow } from '../inference-auth';
import { validateReviewUploadFile } from '../review-file-utils';
import type { ReviewDraftState } from '../review-wizard';
import { errorText } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import { type SharedPendingReview, useSharedReviews } from '../workspace-stores';

export type PendingReview = SharedPendingReview;
export type Verdict = 'approved' | 'dismissed';

/** Reviews still waiting for the owner, backed by the shared owner resource store + SSE stream. */
export function useReviews(owner: string | undefined, connected: boolean) {
  const shared = useSharedReviews(owner, connected);
  useEffect(() => {
    if (connected && owner && !shared.loading) {
      pruneSettledReviewEntries(shared.reviews);
    }
  }, [connected, owner, shared.loading, shared.reviews]);
  return shared;
}

/** Groups reviews by the request (job) that produced them, newest request first. */
export function reviewRequests(reviews: readonly PendingReview[]): PendingReview[][] {
  const byJob = new Map<string, PendingReview[]>();
  for (const review of reviews) byJob.set(review.jobId, [...(byJob.get(review.jobId) ?? []), review]);
  return [...byJob.values()].sort((a, b) => b[0].createdAt.localeCompare(a[0].createdAt));
}

/**
 * Decisions on their way to the wallet, shared by every card showing the same request. The chat and the
 * Inbox can both show it, and a card can be remounted while its save is still running; either way the
 * request stays locked until the save settles, so it cannot be edited or sent a second time.
 */
const inFlight = new Map<string, Verdict>();
/** Decisions the server accepted. The copy in hand (told apart by updatedAt) is out of date until the list catches up. */
const accepted = new Map<string, { updatedAt: string; verdict: Verdict }>();
/**
 * Why the last save of a review did not go through. Kept here, not in the card: when some records of a request
 * are saved and others fail, the request runs again and the card is replaced by a new one, which must still say
 * what went wrong with the rest instead of looking as if nothing had been pressed.
 */
const failed = new Map<string, string>();
const watchers = new Set<() => void>();
let revision = 0;
let staleReviewNotice: string | undefined;
const staleNoticeWatchers = new Set<() => void>();

function notifyStaleNotice() {
  for (const watcher of staleNoticeWatchers) watcher();
}

export function getStaleReviewNotice(): string | undefined {
  return staleReviewNotice;
}

export function dismissStaleReviewNotice(): void {
  if (!staleReviewNotice) return;
  staleReviewNotice = undefined;
  notifyStaleNotice();
}

export function subscribeStaleReviewNotice(watcher: () => void): () => void {
  staleNoticeWatchers.add(watcher);
  return () => {
    staleNoticeWatchers.delete(watcher);
  };
}

function changed() {
  revision++;
  for (const watcher of watchers) watcher();
}

const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
};

export function useReviewStoreSync() {
  useSyncExternalStore(watch, () => revision);
}

/** Where a review stands for the person looking at it: still theirs to decide, or already decided. */
export function reviewStanding(review: PendingReview): 'pending' | Verdict {
  if (review.status !== 'pending') return review.status === 'dismissed' ? 'dismissed' : 'approved';
  const decision = accepted.get(review.reviewId);
  return decision && decision.updatedAt === review.updatedAt ? decision.verdict : 'pending';
}

export function resetReviewStoreState(): void {
  const hadEntries = inFlight.size > 0 || accepted.size > 0 || failed.size > 0;
  inFlight.clear();
  accepted.clear();
  failed.clear();
  if (staleReviewNotice) {
    staleReviewNotice = undefined;
    notifyStaleNotice();
  }
  if (hadEntries) changed();
}

function pruneSettledReviewEntries(latestReviews: readonly PendingReview[]) {
  const presentById = new Map(latestReviews.map(review => [review.reviewId, review]));
  let mutated = false;
  for (const [reviewId, entry] of accepted.entries()) {
    const current = presentById.get(reviewId);
    if (!current || current.updatedAt !== entry.updatedAt || current.status !== 'pending') {
      accepted.delete(reviewId);
      mutated = true;
    }
  }
  for (const reviewId of failed.keys()) {
    if (!presentById.has(reviewId) && !inFlight.has(reviewId)) {
      failed.delete(reviewId);
      mutated = true;
    }
  }
  if (mutated) changed();
}

export function pruneStaleAcceptedReviews(reviews: readonly PendingReview[]) {
  let mutated = false;
  for (const review of reviews) {
    if (accepted.has(review.reviewId) && accepted.get(review.reviewId)!.updatedAt !== review.updatedAt) {
      accepted.delete(review.reviewId);
      mutated = true;
    }
  }
  if (mutated) changed();
}

export function getReviewRequestState(reviews: readonly PendingReview[]) {
  const error = reviews.map(review => failed.get(review.reviewId)).find(Boolean) || '';
  const flying = reviews.map(review => inFlight.get(review.reviewId)).filter(Boolean);
  const acting = flying.includes('approved') ? 'approved' : flying[0];
  return { error, acting };
}

export function summarizeReviewRequest(reviews: readonly PendingReview[], singleModule: boolean, moduleLabel: string) {
  const first = reviews[0];
  const allDelete = reviews.every(review => review.candidate.operation === 'delete');
  const hasDelete = reviews.some(review => review.candidate.operation === 'delete');
  const allUpdate =
    !hasDelete && reviews.every(review => review.candidate.operation === 'update' || Boolean(review.before));
  const mixedOps =
    !allDelete &&
    !allUpdate &&
    reviews.some(
      review =>
        review.candidate.operation === 'delete' || review.candidate.operation === 'update' || Boolean(review.before),
    );
  const kind = typeLabel(first.candidate.path).toLowerCase();
  const sameKind = reviews.every(review => review.candidate.path === first.candidate.path);
  const kinds = [...new Set(reviews.map(review => review.candidate.path))].map(path => {
    const count = reviews.filter(review => review.candidate.path === path).length;
    const name = typeLabel(path).toLowerCase();
    return count === 1 ? `${/^[aeiou]/.test(name) ? 'an' : 'a'} ${name}` : `${count} ${plural(name)}`;
  });
  const verb = allDelete ? 'Delete' : allUpdate ? 'Update' : 'Save';
  const prep = allDelete ? 'from' : allUpdate ? 'in' : 'to';
  const heading = !singleModule
    ? `${verb} ${kinds.slice(0, -1).join(', ')}${kinds.length > 1 ? ' and ' : ''}${kinds.at(-1)}`
    : reviews.length === 1
      ? `${verb} this ${kind} ${prep} ${moduleLabel}`
      : `${verb} ${reviews.length} ${sameKind ? plural(kind) : 'items'} ${prep} ${moduleLabel}`;
  const activeProgressText = allDelete ? 'Deleting…' : allUpdate ? 'Updating…' : 'Saving…';
  return { allDelete, allUpdate, mixedOps, verb, heading, activeProgressText };
}

export async function submitReviewDecisions({
  deciding,
  approving,
  approve,
  drafts,
  groups,
  automaticByModule,
  canAutomateModule,
  heading,
  onDecided,
}: {
  deciding: readonly PendingReview[];
  approving: readonly PendingReview[];
  approve: boolean;
  drafts: Record<string, ReviewDraftState>;
  groups: ReadonlyArray<{ module: string; hasDelete: boolean; sensitive: boolean }>;
  automaticByModule: Record<string, boolean>;
  canAutomateModule: (group: { module: string; hasDelete: boolean; sensitive: boolean }) => boolean;
  heading: string;
  onDecided(): void;
}): Promise<boolean> {
  const owner = browserData.getSnapshot().did;
  if (!owner) {
    for (const review of deciding) failed.set(review.reviewId, 'Connect your Enbox wallet first.');
    changed();
    return false;
  }
  const assertSameOwner = () => {
    if (browserData.getSnapshot().did !== owner) {
      throw new Error('The connected wallet changed.');
    }
  };
  for (const review of deciding) inFlight.set(review.reviewId, approving.includes(review) ? 'approved' : 'dismissed');
  for (const review of deciding) failed.delete(review.reviewId);
  changed();
  retrySignInNow();
  let submittedReviews = false;
  try {
    const accessRank: Record<ModuleAccess, number> = { read: 1, write: 2, delete: 3 };
    const accessMap: Record<string, ModuleAccess> = {};
    const mergeAccess = (mod: string, level: ModuleAccess) => {
      if (!accessMap[mod] || accessRank[level] > accessRank[accessMap[mod]]) accessMap[mod] = level;
    };
    for (const review of approving) {
      mergeAccess(review.candidate.module, review.candidate.operation === 'delete' ? 'delete' : 'write');
      for (const [mod, level] of Object.entries(review.requiredAccess ?? {})) {
        mergeAccess(mod, level);
      }
      const attached = Object.values(drafts[review.reviewId]?.fileLinks ?? {});
      const hasLinkedAttachments = Boolean(review.candidate.fileLinks?.some(link => link.kind === 'attachment'));
      const wantsKeepOriginal = Boolean(
        review.candidate.sourceAttachments?.length &&
          !review.candidate.fileLinks?.length &&
          drafts[review.reviewId]?.keepOriginalFiles !== false,
      );
      if (attached.some(item => item.kind === 'attachment') || hasLinkedAttachments || wantsKeepOriginal) {
        mergeAccess(getActiveBriandProtocolUri(), 'read');
        mergeAccess(FILES_PROTOCOL_URI, 'write');
      } else if (attached.length > 0 || review.candidate.fileLinks?.length) {
        mergeAccess(FILES_PROTOCOL_URI, 'read');
      }
    }
    const touched = Object.keys(accessMap);
    if (touched.length) {
      await withApprovalReason({ purpose: heading + '.' }, () => browserBackground.authorize(touched, true, accessMap));
      assertSameOwner();
    }
    if (approve) {
      for (const group of groups) {
        if (automaticByModule[group.module] && canAutomateModule(group) && touched.includes(group.module)) {
          assertSameOwner();
          await backgroundApi('/policies', {
            method: 'POST',
            body: JSON.stringify({ module: group.module, mode: 'automatic', requestId: crypto.randomUUID() }),
          });
          assertSameOwner();
        }
      }
    }
    assertSameOwner();
    const decisions = deciding.map(review => {
      const draft = drafts[review.reviewId];
      if (!approving.includes(review)) return { reviewId: review.reviewId, verdict: 'dismissed' };
      const chosenRecord = review.recordChoices?.length && draft?.recordId ? draft.recordId : undefined;
      const chosenParent = review.parentChoices?.length && draft?.parentContextId ? draft.parentContextId : undefined;
      const chosenFileLinks = Object.entries(draft?.fileLinks ?? {})
        .filter(([, item]) => Boolean(item?.recordId))
        .map(([field, item]) => ({ field, kind: item.kind, recordId: item.recordId }));
      const hasKeepChoice = Boolean(review.candidate.sourceAttachments?.length && !review.candidate.fileLinks?.length);
      return review.candidate.operation === 'delete'
        ? {
            reviewId: review.reviewId,
            verdict: 'approved',
            ...(chosenRecord ? { recordId: chosenRecord } : {}),
          }
        : {
            reviewId: review.reviewId,
            verdict: 'approved',
            data: draft?.data ?? review.candidate.data,
            ...(chosenRecord ? { recordId: chosenRecord } : {}),
            ...(chosenParent ? { parentContextId: chosenParent } : {}),
            ...(chosenFileLinks.length ? { fileLinks: chosenFileLinks } : {}),
            ...(hasKeepChoice ? { keepOriginalFiles: draft?.keepOriginalFiles !== false } : {}),
          };
    });
    submittedReviews = true;
    await backgroundApi('/reviews', {
      method: 'POST',
      body: JSON.stringify({ decisions, requestId: crypto.randomUUID() }),
    });
    if (browserData.getSnapshot().did !== owner) return false;
    for (const review of deciding) {
      const verdict = inFlight.get(review.reviewId);
      if (verdict) accepted.set(review.reviewId, { updatedAt: review.updatedAt, verdict });
    }
    onDecided();
    return true;
  } catch (problem) {
    if (browserData.getSnapshot().did === owner) {
      const code =
        problem instanceof ApiError
          ? problem.code
          : typeof (problem as { code?: unknown })?.code === 'string'
            ? (problem as { code: string }).code
            : undefined;
      const msg = problem instanceof Error ? problem.message : String(problem ?? '');
      const isStaleConfidentialReview =
        submittedReviews && (code === 'REVIEW_NOT_FOUND' || /review(?: item)? not found/i.test(msg));
      const displayError = isStaleConfidentialReview
        ? 'Your private session reset while idle, so this pending save expired — ask Briand to save it again.'
        : errorText(problem);
      if (isStaleConfidentialReview) {
        staleReviewNotice = displayError;
        notifyStaleNotice();
      }
      for (const review of deciding) failed.set(review.reviewId, displayError);
      // Even when POST /reviews fails partway through a batch (or expires after an idle reset), refresh so list updates.
      if (submittedReviews || isStaleConfidentialReview) onDecided();
    }
    return false;
  } finally {
    for (const review of deciding) inFlight.delete(review.reviewId);
    changed();
  }
}

export async function uploadReviewAttachment(
  file: File,
): Promise<{ kind: 'attachment'; recordId: string; name: string }> {
  const ownerDid = browserData.getSnapshot().did;
  if (!ownerDid) {
    throw new Error('Connect your Enbox wallet before uploading a file.');
  }
  const sizeError = validateReviewUploadFile(file.size);
  if (sizeError) {
    throw new Error(sizeError);
  }
  await withApprovalReason({ purpose: `Attach "${file.name}" to your Enbox record.` }, () =>
    browserAttachments.ensureAccess(ownerDid),
  );
  const uploadId = `rev_${crypto.randomUUID().replace(/-/g, '')}`;
  const saved = await browserAttachments.saveDraft(ownerDid, uploadId, file);
  return { kind: 'attachment', recordId: saved.recordId, name: saved.filename };
}
