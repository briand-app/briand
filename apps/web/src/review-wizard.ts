import type { CaptureReview, CaptureUncertainField, CaptureValidationIssue } from '@briand/shared/workspace-protocol';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { displayValue, fieldShape, humanize, isTechnicalField } from '@briand/shared/record-display';
import { safeWebSourceUrl } from '@briand/shared/web-sources';

export interface ReviewDraftState {
  selected: boolean;
  data: Record<string, unknown>;
  recordId?: string;
  parentContextId?: string;
  fileLinks?: Record<string, { kind: 'file' | 'attachment'; recordId: string; name?: string }>;
  keepOriginalFiles?: boolean;
  verifiedFields?: string[];
  allFields: boolean;
  showAllSummary?: boolean;
}

interface ReviewCollectionGroup<T extends CaptureReview = CaptureReview> {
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

interface ReviewBadge {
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

function reviewNeedsChoice(
  review: CaptureReview,
  draft?: Pick<ReviewDraftState, 'recordId' | 'parentContextId'>,
): boolean {
  return Boolean(
    (review.recordChoices?.length && !(draft?.recordId ?? review.candidate.recordId)) ||
      (review.parentChoices?.length && !(draft?.parentContextId ?? review.candidate.parentContextId)),
  );
}

function reviewNeedsAttention(
  review: CaptureReview,
  draft?: Pick<ReviewDraftState, 'recordId' | 'parentContextId'>,
): boolean {
  return (
    reviewHasSchemaIssue(review) ||
    reviewUncertainFields(review).length > 0 ||
    reviewNeedsChoice(review, draft) ||
    review.candidate.operation === 'delete'
  );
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
  return selected.every(
    review =>
      review.candidate.operation !== 'delete' &&
      !reviewHasSchemaIssue(review) &&
      reviewUncertainFields(review).length === 0 &&
      !reviewNeedsChoice(review, drafts[review.reviewId]),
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

const MAX_DIFF_DEPTH = 6;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isAtomicObject = (value: Record<string, unknown>): boolean =>
  ((typeof value.amount === 'string' || typeof value.amount === 'number') && typeof value.currency === 'string') ||
  typeof value.frequency === 'string' ||
  typeof value.recordId === 'string';

const isEmptyDiffValue = (value: unknown): boolean => value === undefined || value === null || value === '';

const resolveDiffSchema = (
  schema: JsonSchema | undefined,
  root: JsonSchema | undefined,
): Exclude<JsonSchema, boolean> | undefined => {
  if (!schema) return undefined;
  const resolved = root ? resolveSchema(schema, root) : schema;
  return typeof resolved === 'object' ? resolved : undefined;
};

const childDiffSchema = (resolved: Exclude<JsonSchema, boolean> | undefined, key: string): JsonSchema | undefined => {
  if (!resolved) return undefined;
  if (resolved.properties && Object.hasOwn(resolved.properties, key)) {
    return resolved.properties[key];
  }
  if (resolved.additionalProperties && typeof resolved.additionalProperties === 'object') {
    return resolved.additionalProperties;
  }
  return undefined;
};

const formatDiffLabel = (path: readonly string[]): string => {
  const parts = path.length > 1 && path[0] === 'fields' ? path.slice(1) : path;
  return parts.map(humanize).join(' › ');
};

function formatDiffValue(
  value: unknown,
  fieldSchema: JsonSchema | undefined,
  rootSchema: JsonSchema | undefined,
  depth = 0,
  seen = new WeakSet<object>(),
): string | undefined {
  if (value === undefined || value === null || value === '' || depth > MAX_DIFF_DEPTH + 2) return undefined;
  if (typeof value !== 'object') return displayValue(value, fieldSchema, rootSchema);
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    const resolved = resolveDiffSchema(fieldSchema, rootSchema);
    if (Array.isArray(value)) {
      const parts = value
        .map(item => formatDiffValue(item, resolved?.items, rootSchema, depth + 1, seen))
        .filter((part): part is string => Boolean(part));
      return parts.length ? parts.join(', ') : undefined;
    }
    if (!isPlainObject(value)) return undefined;
    if (isAtomicObject(value)) return displayValue(value, fieldSchema, rootSchema);
    const props = resolved?.properties;
    const schemaKeys = props ? Object.keys(props).filter(key => Object.hasOwn(value, key)) : [];
    const extraKeys = Object.keys(value)
      .filter(key => !props || !Object.hasOwn(props, key))
      .sort();
    const parts = [...schemaKeys, ...extraKeys]
      .filter(key => !isTechnicalField(key))
      .map(key => {
        const text = formatDiffValue(value[key], childDiffSchema(resolved, key), rootSchema, depth + 1, seen);
        return text ? `${humanize(key)}: ${text}` : undefined;
      })
      .filter((part): part is string => Boolean(part));
    return parts.length ? parts.join(' · ') : undefined;
  } finally {
    seen.delete(value);
  }
}

/** Computes a before → after leaf-level field diff for update reviews, recursing into nested objects. */
export function reviewFieldDiffs(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
  schema?: JsonSchema,
  limit = 6,
): ReviewFieldDiff[] {
  if (!before) return [];
  const diffs: ReviewFieldDiff[] = [];
  const beforeSeen = new WeakSet<object>([before]);
  const afterSeen = new WeakSet<object>([after]);

  const walk = (
    prevObj: Record<string, unknown>,
    nextObj: Record<string, unknown>,
    currentSchema: JsonSchema | undefined,
    path: readonly string[],
    depth: number,
  ): void => {
    if (diffs.length >= limit) return;
    const resolved = resolveDiffSchema(currentSchema, schema);
    const props = resolved?.properties;
    const keys = new Set([...Object.keys(props ?? {}), ...Object.keys(prevObj), ...Object.keys(nextObj)]);
    for (const key of keys) {
      if (diffs.length >= limit) return;
      if (isTechnicalField(key)) continue;
      const prevVal = prevObj[key];
      const nextVal = nextObj[key];
      if (Object.is(prevVal, nextVal)) continue;
      const fieldSchema = childDiffSchema(resolved, key);
      const nextPath = [...path, key];
      const prevGroup = isPlainObject(prevVal) && !isAtomicObject(prevVal);
      const nextGroup = isPlainObject(nextVal) && !isAtomicObject(nextVal);
      const canRecurse =
        depth < MAX_DIFF_DEPTH &&
        ((prevGroup && (nextGroup || isEmptyDiffValue(nextVal))) || (nextGroup && isEmptyDiffValue(prevVal)));
      if (canRecurse) {
        const prevRec = prevGroup ? prevVal : {};
        const nextRec = nextGroup ? nextVal : {};
        if ((prevGroup && beforeSeen.has(prevRec)) || (nextGroup && afterSeen.has(nextRec))) continue;
        if (prevGroup) beforeSeen.add(prevRec);
        if (nextGroup) afterSeen.add(nextRec);
        try {
          walk(prevRec, nextRec, fieldSchema, nextPath, depth + 1);
        } finally {
          if (prevGroup) beforeSeen.delete(prevRec);
          if (nextGroup) afterSeen.delete(nextRec);
        }
        continue;
      }
      const prev = formatDiffValue(prevVal, fieldSchema, schema);
      const next = formatDiffValue(nextVal, fieldSchema, schema);
      if (prev === next) continue;
      const diffKey = nextPath.join('.');
      const label = formatDiffLabel(nextPath);
      if (!prev && next) {
        diffs.push({ key: diffKey, label, kind: 'added', after: next });
      } else if (prev && !next) {
        diffs.push({ key: diffKey, label, kind: 'removed', before: prev });
      } else if (prev && next) {
        diffs.push({ key: diffKey, label, kind: 'changed', before: prev, after: next });
      }
    }
  };

  walk(before, after, schema, [], 0);
  return diffs;
}

export function formatValidationIssue(issue: CaptureValidationIssue): string {
  const field = issue.path ? humanize(issue.path.split('.').at(-1) ?? issue.path) : '';
  return field ? `${field}: ${issue.message}` : issue.message;
}

const MONEY_AMOUNT_RE = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const CURRENCY_CODE_RE = /^[A-Za-z]{3}$/;
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Lightweight synchronous validation for inline edits inside approval cards. */
export function draftClientIssues(data: Record<string, unknown>, schema: JsonSchema): CaptureValidationIssue[] {
  const resolved = resolveSchema(schema, schema);
  if (!resolved || typeof resolved !== 'object') return [];
  const props = resolved.properties ?? {};
  const required = new Set(resolved.required ?? []);
  const issues: CaptureValidationIssue[] = [];

  for (const key of required) {
    if (isTechnicalField(key)) continue;
    const val = data[key];
    const propSchema = props[key];
    const shape = propSchema ? fieldShape(propSchema, schema) : undefined;
    if (val === undefined || val === null || (typeof val === 'string' && !val.trim())) {
      issues.push({ path: key, message: 'is required' });
      continue;
    }
    if (shape?.kind === 'Amount and currency') {
      const obj = typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined;
      if (!obj || obj.amount === undefined || String(obj.amount).trim() === '') {
        issues.push({ path: key, message: 'amount is required' });
      }
    }
  }

  for (const [key, propSchema] of Object.entries(props)) {
    if (isTechnicalField(key) || !(key in data)) continue;
    const val = data[key];
    if (val === undefined || val === null || val === '') continue;
    const shape = fieldShape(propSchema, schema);
    if (shape.kind === 'Amount and currency') {
      if (typeof val !== 'object' || Array.isArray(val)) {
        issues.push({ path: key, message: 'enter an amount and 3-letter currency' });
        continue;
      }
      const obj = val as Record<string, unknown>;
      const amt = obj.amount === undefined ? '' : String(obj.amount).trim();
      const cur = obj.currency === undefined ? '' : String(obj.currency).trim();
      if (amt && !MONEY_AMOUNT_RE.test(amt)) {
        issues.push({ path: key, message: 'enter a valid non-negative amount' });
      }
      if (amt && !CURRENCY_CODE_RE.test(cur)) {
        issues.push({ path: key, message: 'use a 3-letter currency code (e.g. USD)' });
      } else if (cur && !CURRENCY_CODE_RE.test(cur)) {
        issues.push({ path: key, message: 'use a 3-letter currency code (e.g. USD)' });
      }
    } else if (shape.kind === 'Email address' && typeof val === 'string' && !BASIC_EMAIL_RE.test(val.trim())) {
      issues.push({ path: key, message: 'enter a valid email address' });
    } else if (shape.kind === 'Web address' && typeof val === 'string') {
      if (!safeWebSourceUrl(val.trim())) {
        issues.push({ path: key, message: 'use a valid http:// or https:// web address' });
      }
    }
  }

  return issues;
}
