import type { CaptureReview, CaptureUncertainField, CaptureValidationIssue } from '@briand/shared/workspace-protocol';
import type { JsonSchema } from '@briand/shared/json-schema';
import { displayValue, humanize, isTechnicalField } from '@briand/shared/record-display';

export interface ReviewDraftState {
  selected: boolean;
  data: Record<string, unknown>;
  recordId?: string;
  parentContextId?: string;
  fileLinks?: Record<string, { kind: 'file' | 'attachment'; recordId: string; name?: string }>;
  keepOriginalFiles?: boolean;
  allFields: boolean;
  showAllSummary?: boolean;
}

export interface ReviewCollectionGroup<T extends CaptureReview = CaptureReview> {
  module: string;
  reviews: T[];
  attentionCount: number;
  hasDelete: boolean;
  sensitive: boolean;
  needsWalletAccess: boolean;
}

export interface ReviewFieldDiff {
  key: string;
  label: string;
  kind: 'added' | 'changed' | 'removed';
  before?: string;
  after?: string;
}

export interface ReviewBadge {
  label: string;
  tone: 'warn' | 'danger' | 'accent' | 'muted';
}

export const WIZARD_PAGE_SIZE = 5;

export function reviewValidationIssues(review: CaptureReview): CaptureValidationIssue[] {
  if (review.validationIssues?.length) return review.validationIssues;
  return [];
}

export function reviewUncertainFields(review: CaptureReview): CaptureUncertainField[] {
  return Array.isArray(review.candidate.uncertainFields) ? review.candidate.uncertainFields : [];
}

export function reviewHasSchemaIssue(review: CaptureReview): boolean {
  return reviewValidationIssues(review).length > 0 || /schema|Correct the/i.test(review.reason);
}

export function reviewNeedsChoice(review: CaptureReview, draft?: Pick<ReviewDraftState, 'recordId' | 'parentContextId'>): boolean {
  return Boolean(
    (review.recordChoices?.length && !(draft?.recordId ?? review.candidate.recordId)) ||
    (review.parentChoices?.length && !(draft?.parentContextId ?? review.candidate.parentContextId)),
  );
}

export function reviewNeedsAttention(review: CaptureReview, draft?: Pick<ReviewDraftState, 'recordId' | 'parentContextId'>): boolean {
  return reviewHasSchemaIssue(review) || reviewUncertainFields(review).length > 0 || reviewNeedsChoice(review, draft) || review.candidate.operation === 'delete';
}

/**
 * Groups reviews by collection, sorting attention items to the front of each group
 * and putting groups that need fixes/choices ahead of clean groups.
 */
export function groupReviewsByCollection<T extends CaptureReview>(
  reviews: readonly T[],
  drafts: Record<string, Pick<ReviewDraftState, 'recordId' | 'parentContextId'> | undefined> = {},
): ReviewCollectionGroup<T>[] {
  const byModule = new Map<string, T[]>();
  for (const review of reviews) {
    const mod = review.candidate.module;
    const list = byModule.get(mod);
    if (list) list.push(review);
    else byModule.set(mod, [review]);
  }
  const groups: ReviewCollectionGroup<T>[] = [...byModule.entries()].map(([module, items]) => {
    const sorted = [...items].sort((a, b) => {
      const aAttn = reviewNeedsAttention(a, drafts[a.reviewId]) ? 0 : 1;
      const bAttn = reviewNeedsAttention(b, drafts[b.reviewId]) ? 0 : 1;
      if (aAttn !== bAttn) return aAttn - bAttn;
      // Keep parent candidates ahead of their nested children within the same collection.
      const aChild = a.candidate.parentCandidateId ? 1 : 0;
      const bChild = b.candidate.parentCandidateId ? 1 : 0;
      return aChild - bChild;
    });
    return {
      module,
      reviews: sorted,
      attentionCount: sorted.filter(item => reviewNeedsAttention(item, drafts[item.reviewId])).length,
      hasDelete: sorted.some(item => item.candidate.operation === 'delete'),
      sensitive: sorted.some(item => /sensitive/i.test(item.reason)),
      needsWalletAccess: sorted.some(item => /wallet access/i.test(item.reason)),
    };
  });
  // Preserve parent-before-child ordering across composed modules while surfacing attention first.
  const parentModules = new Set(
    reviews
      .filter(r => reviews.some(child => child.candidate.parentCandidateId === r.candidate.id))
      .map(r => r.candidate.module),
  );
  return groups.sort((a, b) => {
    const aParent = parentModules.has(a.module) ? 0 : 1;
    const bParent = parentModules.has(b.module) ? 0 : 1;
    if (aParent !== bParent) return aParent - bParent;
    const aAttn = a.attentionCount > 0 ? 0 : 1;
    const bAttn = b.attentionCount > 0 ? 0 : 1;
    return aAttn - bAttn;
  });
}

/** Use the stepped inline wizard when there are multiple collections or 4+ items. */
export function shouldUseReviewWizard(
  reviews: readonly CaptureReview[],
  groups: readonly ReviewCollectionGroup[],
): boolean {
  return groups.length >= 2 || reviews.length >= 4;
}

/** Fast-path 1-click Save All is offered only when every selected item is clean, valid, and non-destructive. */
export function canOneClickSaveAll(
  reviews: readonly CaptureReview[],
  drafts: Record<string, Pick<ReviewDraftState, 'selected' | 'recordId' | 'parentContextId'> | undefined>,
): boolean {
  const selected = reviews.filter(review => drafts[review.reviewId]?.selected !== false);
  if (selected.length < 2) return false;
  return selected.every(review =>
    review.candidate.operation !== 'delete'
    && !reviewHasSchemaIssue(review)
    && reviewUncertainFields(review).length === 0
    && !reviewNeedsChoice(review, drafts[review.reviewId]),
  );
}

/** Compact status pills replacing repetitive walls of prose. */
export function reviewBadges(
  reviews: readonly CaptureReview[],
  drafts: Record<string, Pick<ReviewDraftState, 'recordId' | 'parentContextId'> | undefined> = {},
): ReviewBadge[] {
  const badges: ReviewBadge[] = [];
  const fixCount = reviews.filter(reviewHasSchemaIssue).length;
  if (fixCount > 0) badges.push({ label: fixCount === 1 ? 'Needs 1 fix' : `Needs ${fixCount} fixes`, tone: 'warn' });
  const uncertainCount = reviews.reduce((sum, r) => sum + reviewUncertainFields(r).length, 0);
  if (uncertainCount > 0) badges.push({ label: 'Check details', tone: 'warn' });
  if (reviews.some(r => reviewNeedsChoice(r, drafts[r.reviewId]))) badges.push({ label: 'Choose match', tone: 'warn' });
  if (reviews.some(r => r.candidate.operation === 'delete')) badges.push({ label: 'Delete', tone: 'danger' });
  if (reviews.some(r => /sensitive/i.test(r.reason))) badges.push({ label: 'Sensitive', tone: 'accent' });
  if (reviews.some(r => /wallet access/i.test(r.reason))) badges.push({ label: 'Wallet approval', tone: 'muted' });
  return badges;
}

/** Short, plain-English single-sentence subtitle with zero Enbox Node / schema jargon. */
export function reviewSubtitle(reviews: readonly CaptureReview[], singleLabel?: string): string {
  if (!reviews.length) return '';
  if (reviews.every(r => r.candidate.operation === 'delete')) {
    return reviews.some(r => /changed while deleting/i.test(r.reason))
      ? 'This record changed recently — confirm before removing it.'
      : 'Confirm before removing — you can restore it from Inbox if needed.';
  }
  if (reviews.some(reviewHasSchemaIssue)) {
    return 'Fix the highlighted details before saving.';
  }
  if (reviews.some(r => r.parentChoices?.length)) {
    return 'Choose which parent record this belongs to before saving.';
  }
  if (reviews.some(r => /Several records match/i.test(r.reason))) {
    return 'Choose which existing item to update.';
  }
  if (reviews.some(r => /changed while saving/i.test(r.reason))) {
    return 'A record changed since this draft was prepared — double-check before saving.';
  }
  if (reviews.some(r => /sensitive/i.test(r.reason))) {
    return `${singleLabel ?? 'These collections'} can hold private details, so Briand checks first.`;
  }
  if (reviews.some(r => /interpretation needs confirmation/i.test(r.reason))) {
    return 'Double-check the details below before saving.';
  }
  return 'Check the items below, then save what you want to keep.';
}

/** Computes a compact before → after field diff for update reviews. */
export function reviewFieldDiffs(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
  schema?: JsonSchema,
  limit = 6,
): ReviewFieldDiff[] {
  if (!before) return [];
  const props = typeof schema === 'object' && schema?.properties ? schema.properties : undefined;
  const keys = new Set([...Object.keys(props ?? {}), ...Object.keys(before), ...Object.keys(after)]);
  const diffs: ReviewFieldDiff[] = [];
  for (const key of keys) {
    if (isTechnicalField(key)) continue;
    const fieldSchema = props?.[key];
    const prev = displayValue(before[key], fieldSchema, schema);
    const next = displayValue(after[key], fieldSchema, schema);
    if (prev === next) continue;
    if (!prev && next) {
      diffs.push({ key, label: humanize(key), kind: 'added', after: next });
    } else if (prev && !next) {
      diffs.push({ key, label: humanize(key), kind: 'removed', before: prev });
    } else if (prev && next) {
      diffs.push({ key, label: humanize(key), kind: 'changed', before: prev, after: next });
    }
    if (diffs.length >= limit) break;
  }
  return diffs;
}

export function formatValidationIssue(issue: CaptureValidationIssue): string {
  const field = issue.path ? humanize(issue.path.split('.').at(-1) ?? issue.path) : '';
  return field ? `${field}: ${issue.message}` : issue.message;
}
