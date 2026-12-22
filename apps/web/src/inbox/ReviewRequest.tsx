import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  LoaderCircle,
  Paperclip,
  Pencil,
  Trash2,
  Upload,
  Wallet,
} from 'lucide-react';
import type { CaptureReview } from '@briand/shared/workspace-protocol';
import { ATTACHMENT_PROTOCOL_URI } from '@briand/shared/attachment-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { clearReviewFileLink, validateReviewUploadFile } from '../review-file-utils';
export { clearReviewFileLink, validateReviewUploadFile };
import type { ModuleAccess, ProtocolDetail } from '@briand/shared/record-schema';
import { moduleTitle } from '@briand/shared/module-directory';
import { plural, recordFacts, recordTitle, recordTitleField, typeLabel } from '@briand/shared/record-display';
import { backgroundApi, browserBackground, useBackgroundConnection } from '../background-client';
import { retrySignInNow } from '../inference-auth';
import { browserData, browserProtocols } from '../enbox-client';
import { browserAttachments } from '../attachment-store';
import { findDirectoryBundle } from '../browser-protocols';
import { watchChanges } from '../change-stream';
import type { JsonSchema } from '../data/SchemaFields';
import { InlineFieldControl, RecordEditor, isInlineEditableKind } from '../data/RecordEditor';
import {
  canOneClickSaveAll,
  draftClientIssues,
  formatValidationIssue,
  groupReviewsByCollection,
  reviewBadges,
  reviewFieldDiffs,
  reviewHasSchemaIssue,
  reviewSubtitle,
  reviewUncertainFields,
  reviewValidationIssues,
  shouldUseReviewWizard,
  WIZARD_PAGE_SIZE,
  type ReviewDraftState,
} from '../review-wizard';
import '../data/records.css';
import { InitialTile, errorText } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';

export type PendingReview = CaptureReview & { id: string };

/** Reviews still waiting for the owner, kept current by the change stream (which usually carries the list). */
export function useReviews(owner: string | undefined, connected: boolean) {
  const connection = useBackgroundConnection();
  const [state, setState] = useState<{ owner?: string; reviews: PendingReview[]; error: string; loaded: boolean }>({
    reviews: [],
    error: '',
    loaded: false,
  });
  const refresh = useCallback(async () => {
    if (!connected || !owner) {
      setState({ owner, reviews: [], error: '', loaded: false });
      return;
    }
    try {
      const result = await backgroundApi<{ reviews: PendingReview[] }>('/reviews');
      setState({
        owner,
        reviews: result.reviews.filter(review => review.status === 'pending' || review.status === 'approved'),
        error: '',
        loaded: true,
      });
    } catch (problem) {
      setState(previous => ({
        owner,
        reviews: previous.owner === owner ? previous.reviews : [],
        error: errorText(problem),
        loaded: true,
      }));
    }
  }, [connected, owner]);
  useEffect(() => {
    void refresh();
    return connected && owner
      ? watchChanges(owner, 'reviews', detail => {
          if (detail?.reviews) {
            setState({
              owner,
              reviews: (detail.reviews as PendingReview[]).filter(
                review => review.status === 'pending' || review.status === 'approved',
              ),
              error: '',
              loaded: true,
            });
          } else {
            void refresh();
          }
        })
      : undefined;
  }, [refresh, connected, owner, connection.phase]);
  const active = Boolean(connected && owner && state.owner === owner);
  return {
    reviews: active ? state.reviews : [],
    error: active ? state.error : '',
    loading: Boolean(connected && owner && (!active || !state.loaded)),
    refresh,
  };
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
type Verdict = 'approved' | 'dismissed';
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
/** Where a review stands for the person looking at it: still theirs to decide, or already decided. */
function standing(review: PendingReview): 'pending' | Verdict {
  if (review.status !== 'pending') return review.status === 'dismissed' ? 'dismissed' : 'approved';
  const decision = accepted.get(review.reviewId);
  return decision && decision.updatedAt === review.updatedAt ? decision.verdict : 'pending';
}

/**
 * One save request: adapts between a crisp 1-step card (1–3 clean items in 1 collection)
 * and a stepped inline wizard (multiple collections or 4+ items) with a 1-click Save All fast-path.
 */
export function ReviewRequest({
  reviews,
  onDecided,
  inChat = false,
}: {
  reviews: PendingReview[];
  onDecided(): void;
  inChat?: boolean;
}) {
  const [modules, setModules] = useState<Record<string, ProtocolDetail>>({});
  const [drafts, setDrafts] = useState<Record<string, ReviewDraftState>>({});
  const [editingReviewId, setEditingReviewId] = useState<string | null>(null);
  const [inlineEdit, setInlineEdit] = useState<{
    reviewId: string;
    field: string;
    isTitle?: boolean;
    originalValue: unknown;
    wasVerified?: boolean;
    draftTitle?: string;
  } | null>(null);
  const [automaticByModule, setAutomaticByModule] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState(0);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [walletFiles, setWalletFiles] = useState<Array<{ id: string; name: string }>>([]);
  const [uploadingFileKey, setUploadingFileKey] = useState<string | null>(null);
  const [fileUploadError, setFileUploadError] = useState('');
  useSyncExternalStore(watch, () => revision);

  const error = fileUploadError || reviews.map(review => failed.get(review.reviewId)).find(Boolean) || '';
  const flying = reviews.map(review => inFlight.get(review.reviewId)).filter(Boolean);
  const acting = flying.includes('approved') ? 'approved' : flying[0];
  const busy = !!acting || !!uploadingFileKey;
  const moduleUris = useMemo(() => [...new Set(reviews.map(review => review.candidate.module))], [reviews]);
  const hasFileRequests = useMemo(
    () => reviews.some(review => Boolean(review.candidate.fileRequests?.length)),
    [reviews],
  );

  useEffect(() => {
    if (!hasFileRequests) return;
    let active = true;
    void backgroundApi<{ records?: Array<{ id: string; data?: Record<string, unknown> }> }>(
      `/records?module=${encodeURIComponent(FILES_PROTOCOL_URI)}&path=file`,
    )
      .then(result => {
        if (!active) return;
        const files = (result.records ?? []).map(rec => ({
          id: rec.id,
          name: String(rec.data?.name || rec.data?.title || rec.id),
        }));
        setWalletFiles(files);
      })
      .catch(() => {
        if (active) setWalletFiles([]);
      });
    return () => {
      active = false;
    };
  }, [hasFileRequests]);

  useEffect(() => {
    let active = true;
    void Promise.all(
      moduleUris.map(async uri => [uri, await browserProtocols.describe(uri).catch(() => undefined)] as const),
    ).then(entries => {
      if (active)
        setModules(Object.fromEntries(entries.filter((entry): entry is [string, ProtocolDetail] => !!entry[1])));
    });
    return () => {
      active = false;
    };
  }, [moduleUris.join(' ')]);

  useEffect(() => {
    for (const review of reviews) {
      if (accepted.has(review.reviewId) && accepted.get(review.reviewId)!.updatedAt !== review.updatedAt) {
        accepted.delete(review.reviewId);
      }
    }
  }, [reviews]);

  // New reviews join the request selected; edits to existing ones are kept.
  // Only the FIRST failing review opens its inline editor automatically (never a wall of forms).
  useEffect(() => {
    setDrafts(previous =>
      Object.fromEntries(
        reviews.map(review => [
          review.reviewId,
          previous[review.reviewId] ?? {
            selected: true,
            data: structuredClone(review.candidate.data),
            recordId: review.candidate.recordId,
            parentContextId: review.parentChoices?.length ? review.candidate.parentContextId : undefined,
            ...(review.candidate.sourceAttachments?.length && !review.candidate.fileLinks?.length
              ? { keepOriginalFiles: review.candidate.keepOriginalFiles ?? true }
              : {}),
            allFields: false,
            showAllSummary: false,
          },
        ]),
      ),
    );
    setEditingReviewId(current => {
      if (current && reviews.some(r => r.reviewId === current && standing(r) === 'pending')) return current;
      const firstFailing = reviews.find(
        r => standing(r) === 'pending' && r.candidate.operation !== 'delete' && reviewHasSchemaIssue(r),
      );
      return firstFailing?.reviewId ?? null;
    });
  }, [reviews]);

  const update = (id: string, change: Partial<ReviewDraftState>) =>
    setDrafts(previous => ({ ...previous, [id]: { ...previous[id], ...change } }));

  const schemaFor = (review: PendingReview): JsonSchema =>
    modules[review.candidate.module]?.paths.find(path => path.path === review.candidate.path)?.schema ?? {
      type: 'object',
      additionalProperties: true,
    };

  const labelOf = (moduleUri: string) => {
    if (modules[moduleUri]?.label) return modules[moduleUri].label;
    const bundle = findDirectoryBundle(moduleUri);
    return (bundle ? moduleTitle(bundle) : undefined) ?? 'Collection';
  };

  const groups = useMemo(() => groupReviewsByCollection(reviews, drafts), [reviews, drafts]);
  const isWizard = shouldUseReviewWizard(reviews, groups);
  const safeStep = Math.min(step, Math.max(0, groups.length - 1));
  const activeGroup = groups[safeStep] ?? groups[0];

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
  const singleModule = groups.length === 1;
  const moduleLabel = labelOf(first.candidate.module);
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

  const undecided = reviews.filter(review => standing(review) === 'pending');
  const saving = !undecided.length;
  const chosen = undecided.filter(review => drafts[review.reviewId]?.selected !== false);
  const needsChoice = chosen.some(
    review =>
      (review.recordChoices?.length && !drafts[review.reviewId]?.recordId) ||
      (review.parentChoices?.length && !drafts[review.reviewId]?.parentContextId) ||
      Boolean(
        review.candidate.fileRequests?.some(
          req =>
            !drafts[review.reviewId]?.fileLinks?.[req.field]?.recordId &&
            !review.candidate.fileLinks?.some(existing => existing.field === req.field),
        ),
      ),
  );
  const hasClientIssues = chosen.some(
    review =>
      review.candidate.operation !== 'delete' &&
      draftClientIssues(drafts[review.reviewId]?.data ?? review.candidate.data, schemaFor(review)).length > 0,
  );
  const fastPathSaveAll = isWizard && !saving && !hasClientIssues && canOneClickSaveAll(undecided, drafts);
  const badges = reviewBadges(reviews, drafts);

  const walletAccessCollections = [
    ...new Set(
      chosen.flatMap(r => {
        const fromRequired = Object.keys(r.requiredAccess ?? {});
        if (fromRequired.length) return fromRequired.map(labelOf);
        return /wallet access/i.test(r.reason) ? [labelOf(r.candidate.module)] : [];
      }),
    ),
  ];

  const canAutomateModule = (group: (typeof groups)[number]) => !group.hasDelete && !group.sensitive;

  async function decide(approve: boolean) {
    if (busy || !undecided.length) return;
    const deciding = undecided;
    const approving = approve ? chosen : [];
    for (const review of deciding) inFlight.set(review.reviewId, approving.includes(review) ? 'approved' : 'dismissed');
    for (const review of deciding) failed.delete(review.reviewId);
    changed();
    retrySignInNow();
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
          mergeAccess(ATTACHMENT_PROTOCOL_URI, 'read');
          mergeAccess(FILES_PROTOCOL_URI, 'write');
        } else if (attached.length > 0 || review.candidate.fileLinks?.length) {
          mergeAccess(FILES_PROTOCOL_URI, 'read');
        }
      }
      const touched = Object.keys(accessMap);
      if (touched.length)
        await withApprovalReason({ purpose: heading + '.' }, () =>
          browserBackground.authorize(touched, true, accessMap),
        );
      if (approve) {
        for (const group of groups) {
          if (automaticByModule[group.module] && canAutomateModule(group) && touched.includes(group.module)) {
            await backgroundApi('/policies', {
              method: 'POST',
              body: JSON.stringify({ module: group.module, mode: 'automatic', requestId: crypto.randomUUID() }),
            });
          }
        }
      }
      const decisions = deciding.map(review => {
        const draft = drafts[review.reviewId];
        if (!approving.includes(review)) return { reviewId: review.reviewId, verdict: 'dismissed' };
        const chosenParent = review.parentChoices?.length && draft?.parentContextId ? draft.parentContextId : undefined;
        const chosenFileLinks = Object.entries(draft?.fileLinks ?? {})
          .filter(([, item]) => Boolean(item?.recordId))
          .map(([field, item]) => ({ field, kind: item.kind, recordId: item.recordId }));
        const hasKeepChoice = Boolean(
          review.candidate.sourceAttachments?.length && !review.candidate.fileLinks?.length,
        );
        return review.candidate.operation === 'delete'
          ? { reviewId: review.reviewId, verdict: 'approved', ...(draft?.recordId ? { recordId: draft.recordId } : {}) }
          : {
              reviewId: review.reviewId,
              verdict: 'approved',
              data: draft?.data ?? review.candidate.data,
              ...(draft?.recordId ? { recordId: draft.recordId } : {}),
              ...(chosenParent ? { parentContextId: chosenParent } : {}),
              ...(chosenFileLinks.length ? { fileLinks: chosenFileLinks } : {}),
              ...(hasKeepChoice ? { keepOriginalFiles: draft?.keepOriginalFiles !== false } : {}),
            };
      });
      await backgroundApi('/reviews', {
        method: 'POST',
        body: JSON.stringify({ decisions, requestId: crypto.randomUUID() }),
      });
      for (const review of deciding)
        accepted.set(review.reviewId, { updatedAt: review.updatedAt, verdict: inFlight.get(review.reviewId)! });
      onDecided();
    } catch (problem) {
      for (const review of deciding) failed.set(review.reviewId, errorText(problem));
    } finally {
      for (const review of deciding) inFlight.delete(review.reviewId);
      changed();
    }
  }

  const setGroupSelection = (groupReviews: readonly PendingReview[], selected: boolean) => {
    setDrafts(previous => {
      const next = { ...previous };
      for (const item of groupReviews) {
        if (standing(item) !== 'pending') continue;
        const cur = next[item.reviewId];
        if (cur) next[item.reviewId] = { ...cur, selected };
      }
      return next;
    });
  };

  async function uploadRequestedFile(reviewId: string, field: string, file: File) {
    const ownerDid = browserData.getSnapshot().did;
    if (!ownerDid) {
      setFileUploadError('Connect your Enbox wallet before uploading a file.');
      return;
    }
    const sizeError = validateReviewUploadFile(file.size);
    if (sizeError) {
      setFileUploadError(sizeError);
      return;
    }
    const key = `${reviewId}:${field}`;
    setUploadingFileKey(key);
    setFileUploadError('');
    try {
      await withApprovalReason({ purpose: `Attach "${file.name}" to your Enbox record.` }, () =>
        browserAttachments.ensureAccess(ownerDid),
      );
      const uploadId = `rev_${crypto.randomUUID().replace(/-/g, '')}`;
      const saved = await browserAttachments.saveDraft(ownerDid, uploadId, file);
      setDrafts(previous => {
        const cur = previous[reviewId];
        if (!cur) return previous;
        return {
          ...previous,
          [reviewId]: {
            ...cur,
            fileLinks: {
              ...(cur.fileLinks ?? {}),
              [field]: { kind: 'attachment', recordId: saved.recordId, name: saved.filename },
            },
          },
        };
      });
    } catch (problem) {
      setFileUploadError(errorText(problem));
    } finally {
      setUploadingFileKey(current => (current === key ? null : current));
    }
  }

  const excerpt = first.candidate.evidence?.excerpt;
  const activeProgressText = allDelete ? 'Deleting…' : allUpdate ? 'Updating…' : 'Saving…';
  const approveBusyLabel = activeProgressText;
  const approveIdleLabel =
    chosen.length === reviews.length
      ? reviews.length === 1
        ? verb
        : `${verb} all ${reviews.length}`
      : `${verb} ${chosen.length} selected`;

  const renderRow = (review: PendingReview) => {
    const draft = drafts[review.reviewId];
    if (!draft) return null;
    const schema = schemaFor(review);
    const summaryFacts = recordFacts(draft.data, schema, { summary: true, limit: 4 });
    const fullFacts = recordFacts(draft.data, schema, { summary: false, limit: 24 });
    const hasMoreFields = fullFacts.length > summaryFacts.length;
    const shownFacts = draft.showAllSummary ? fullFacts : summaryFacts;
    const diffs = review.before ? reviewFieldDiffs(review.before, draft.data, schema, 6) : [];
    const verifiedSet = new Set(draft.verifiedFields ?? []);
    const serverIssues = reviewValidationIssues(review).filter(issue => {
      const leaf = issue.path.split('.').at(-1) ?? issue.path;
      return !verifiedSet.has(issue.path) && !verifiedSet.has(leaf);
    });
    const done = standing(review) !== 'pending';
    const isDeleteItem = review.candidate.operation === 'delete';
    const clientIssues = !done && !isDeleteItem ? draftClientIssues(draft.data, schema) : [];
    const seenIssueKeys = new Set<string>();
    const issues = [...clientIssues, ...serverIssues].filter(issue => {
      const key = `${issue.path}:${issue.message}`;
      if (seenIssueKeys.has(key)) return false;
      seenIssueKeys.add(key);
      return true;
    });
    const uncertainList = reviewUncertainFields(review).filter(item => !verifiedSet.has(item.field));
    const uncertainSet = new Set(uncertainList.map(item => item.field));
    const uncertainReasons = new Map(uncertainList.map(item => [item.field, item.reason]));
    const isEditing = editingReviewId === review.reviewId && !done && !isDeleteItem;
    const activeInline =
      !done && !isDeleteItem && !isEditing && inlineEdit?.reviewId === review.reviewId ? inlineEdit : null;
    const schemaProps = typeof schema === 'object' && schema?.properties ? schema.properties : {};
    const schemaRequired = new Set(
      typeof schema === 'object' && Array.isArray(schema?.required) ? schema.required : [],
    );
    const titleKey = recordTitleField(draft.data);
    const titleText = recordTitle(draft.data) ?? typeLabel(review.candidate.path);
    const markVerified = (field: string) => {
      const existing = draft.verifiedFields ?? [];
      return existing.includes(field) ? existing : [...existing, field];
    };
    const commitInlineTitle = (nextText: string) => {
      if (!activeInline?.isTitle || !titleKey) return;
      const trimmed = nextText.trim();
      const nextData = { ...draft.data };
      if (trimmed) nextData[titleKey] = trimmed;
      else nextData[titleKey] = activeInline.originalValue;
      update(review.reviewId, { data: nextData, verifiedFields: markVerified(titleKey) });
      setInlineEdit(null);
    };
    const cancelInlineEdit = () => {
      if (!activeInline) return;
      const nextData = { ...draft.data };
      if (activeInline.originalValue === undefined) delete nextData[activeInline.field];
      else nextData[activeInline.field] = activeInline.originalValue;
      const nextVerified = activeInline.wasVerified
        ? draft.verifiedFields
        : (draft.verifiedFields ?? []).filter(field => field !== activeInline.field);
      update(review.reviewId, { data: nextData, verifiedFields: nextVerified });
      setInlineEdit(null);
    };
    const opBadge =
      mixedOps && isDeleteItem
        ? 'Delete'
        : mixedOps && (review.candidate.operation === 'update' || Boolean(review.before))
          ? 'Update'
          : undefined;
    const autoLinkedFiles = (review.candidate.fileLinks ?? []).filter(link => link.name);
    const standaloneSources = !review.candidate.fileLinks?.length ? (review.candidate.sourceAttachments ?? []) : [];

    return (
      <li
        key={review.reviewId}
        className={'review-item' + (draft.selected ? '' : ' is-skipped') + (isDeleteItem ? ' is-delete' : '')}
      >
        {reviews.length > 1 && (
          <input
            type="checkbox"
            aria-label={`Include ${titleText}`}
            checked={draft.selected}
            disabled={busy || done}
            onChange={event => update(review.reviewId, { selected: event.target.checked })}
          />
        )}
        <div className="review-item-body">
          <div className="review-item-summary">
            {activeInline?.isTitle && titleKey ? (
              <input
                type="text"
                className="review-title-input"
                aria-label="Edit title"
                value={activeInline.draftTitle ?? ''}
                autoFocus
                onChange={event => setInlineEdit(prev => (prev ? { ...prev, draftTitle: event.target.value } : null))}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitInlineTitle(activeInline.draftTitle ?? '');
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    cancelInlineEdit();
                  }
                }}
                onBlur={() => commitInlineTitle(activeInline.draftTitle ?? '')}
              />
            ) : titleKey && !done && !isDeleteItem && !isEditing ? (
              <button
                type="button"
                className="review-title-button"
                disabled={busy}
                title="Click to edit title"
                onClick={() =>
                  setInlineEdit({
                    reviewId: review.reviewId,
                    field: titleKey,
                    isTitle: true,
                    originalValue: draft.data[titleKey],
                    wasVerified: verifiedSet.has(titleKey),
                    draftTitle: String(draft.data[titleKey] ?? ''),
                  })
                }
              >
                {titleText}
              </button>
            ) : (
              <strong>{titleText}</strong>
            )}
            {!singleModule && !isWizard && <span className="pill muted">{labelOf(review.candidate.module)}</span>}
            {opBadge && <span className={`pill ${isDeleteItem ? 'danger' : 'muted'}`}>{opBadge}</span>}
            {diffs.length > 0 ? (
              <span className="review-diffs">
                {diffs.map(diff => (
                  <span key={diff.key} className={`review-diff is-${diff.kind}`} title={diff.label}>
                    <em>{diff.label}:</em>{' '}
                    {diff.kind === 'changed' && (
                      <>
                        <del>{diff.before}</del> → <ins>{diff.after}</ins>
                      </>
                    )}
                    {diff.kind === 'added' && <ins>+ {diff.after}</ins>}
                    {diff.kind === 'removed' && <del>− {diff.before}</del>}
                  </span>
                ))}
              </span>
            ) : (
              shownFacts.length > 0 && (
                <span className="review-facts">
                  {shownFacts.map(fact => {
                    const propSchema = schemaProps[fact.key];
                    const canInline = !done && !isDeleteItem && !isEditing && isInlineEditableKind(propSchema, schema);
                    const isActiveChip = Boolean(
                      activeInline && !activeInline.isTitle && activeInline.field === fact.key,
                    );
                    const cls =
                      [
                        canInline ? 'review-fact-chip' : '',
                        uncertainSet.has(fact.key) ? 'is-uncertain' : '',
                        isActiveChip ? 'is-active' : '',
                      ]
                        .filter(Boolean)
                        .join(' ') || undefined;
                    if (canInline) {
                      return (
                        <button
                          key={fact.key}
                          type="button"
                          className={cls}
                          disabled={busy}
                          title={
                            uncertainReasons.get(fact.key)
                              ? `Click to edit · ${uncertainReasons.get(fact.key)}`
                              : `Click to edit ${fact.label}`
                          }
                          onClick={() => {
                            if (isActiveChip) {
                              update(review.reviewId, { verifiedFields: markVerified(fact.key) });
                              setInlineEdit(null);
                            } else {
                              setInlineEdit({
                                reviewId: review.reviewId,
                                field: fact.key,
                                originalValue: draft.data[fact.key],
                                wasVerified: verifiedSet.has(fact.key),
                              });
                            }
                          }}
                        >
                          {fact.value}
                        </button>
                      );
                    }
                    return (
                      <span key={fact.key} className={cls} title={uncertainReasons.get(fact.key) || fact.label}>
                        {fact.value}
                      </span>
                    );
                  })}
                </span>
              )
            )}
            {!isEditing && diffs.length === 0 && hasMoreFields && (
              <button
                type="button"
                className="text-button review-more-fields"
                onClick={() => update(review.reviewId, { showAllSummary: !draft.showAllSummary })}
              >
                {draft.showAllSummary ? 'Show less' : `+${fullFacts.length - summaryFacts.length} more`}
              </button>
            )}
          </div>
          {activeInline && !activeInline.isTitle && schemaProps[activeInline.field] && (
            <div
              className="review-inline-popover"
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  cancelInlineEdit();
                } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
                  event.preventDefault();
                  update(review.reviewId, { verifiedFields: markVerified(activeInline.field) });
                  setInlineEdit(null);
                }
              }}
            >
              <InlineFieldControl
                name={activeInline.field}
                schema={schemaProps[activeInline.field]!}
                root={schema}
                required={schemaRequired.has(activeInline.field)}
                uncertain={uncertainSet.has(activeInline.field)}
                value={draft.data[activeInline.field]}
                onChange={nextVal => {
                  const copy = { ...draft.data };
                  if (nextVal === undefined) delete copy[activeInline.field];
                  else copy[activeInline.field] = nextVal;
                  update(review.reviewId, { data: copy, verifiedFields: markVerified(activeInline.field) });
                }}
              />
              <div className="review-inline-popover-actions">
                <button
                  type="button"
                  className="button primary small"
                  onClick={() => {
                    update(review.reviewId, { verifiedFields: markVerified(activeInline.field) });
                    setInlineEdit(null);
                  }}
                >
                  Done
                </button>
                <button type="button" className="text-button" onClick={cancelInlineEdit}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setInlineEdit(null);
                    setEditingReviewId(review.reviewId);
                  }}
                >
                  All fields
                </button>
              </div>
            </div>
          )}
          {uncertainList.length > 0 && !done && (
            <p className="review-uncertain-note" role="status">
              <AlertCircle size={13} aria-hidden="true" />
              <span>
                Verify: {uncertainList.map(item => `${item.field}${item.reason ? ` (${item.reason})` : ''}`).join(', ')}
              </span>
            </p>
          )}
          {autoLinkedFiles.length > 0 && !done && (
            <div className="review-linked-files">
              {autoLinkedFiles.map(link => (
                <span key={`${link.field}:${link.targetRecordId}`} className="pill muted">
                  <Paperclip size={11} aria-hidden="true" /> Will link {link.name}
                </span>
              ))}
            </div>
          )}
          {standaloneSources.length > 0 && !done && (
            <label className="background-check review-keep-files">
              <input
                type="checkbox"
                checked={draft.keepOriginalFiles !== false}
                disabled={busy}
                onChange={event => update(review.reviewId, { keepOriginalFiles: event.target.checked })}
              />
              Also save original {standaloneSources.length === 1 ? 'file' : 'files'} (
              {standaloneSources.map(att => att.filename || 'attachment').join(', ')}) to Enbox Files
            </label>
          )}
          {issues.length > 0 && !done && (
            <ul className="review-issues" role="alert">
              {issues.map((issue, idx) => (
                <li key={`${issue.path}:${idx}`}>
                  <AlertCircle size={13} aria-hidden="true" />
                  <span>{formatValidationIssue(issue)}</span>
                </li>
              ))}
            </ul>
          )}
          {!!review.recordChoices?.length && (
            <label className="review-choice">
              Update which item?
              <select
                value={draft.recordId ?? ''}
                disabled={busy || done}
                onChange={event => update(review.reviewId, { recordId: event.target.value || undefined })}
              >
                <option value="">Choose an item</option>
                {review.recordChoices.map(choice => (
                  <option key={choice.recordId} value={choice.recordId}>
                    {choice.label.split(' · ')[0]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!!review.parentChoices?.length && (
            <label className="review-choice">
              Attach under which parent?
              <select
                value={draft.parentContextId ?? ''}
                disabled={busy || done}
                onChange={event => update(review.reviewId, { parentContextId: event.target.value || undefined })}
              >
                <option value="">Choose a parent record</option>
                {review.parentChoices.map(choice => (
                  <option key={choice.contextId} value={choice.contextId}>
                    {choice.label.split(' · ')[0]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!!review.candidate.fileRequests?.length && !done && (
            <div className="review-file-requests">
              {review.candidate.fileRequests.map(req => {
                const chosenFile = draft.fileLinks?.[req.field];
                const uploadKey = `${review.reviewId}:${req.field}`;
                const isUploading = uploadingFileKey === uploadKey;
                return (
                  <div key={req.field} className="review-choice">
                    <span>
                      <Paperclip size={13} aria-hidden="true" /> {req.label || `Attach ${req.field}`}
                    </span>
                    {walletFiles.length > 0 && (
                      <select
                        aria-label={req.label || `Choose file for ${req.field}`}
                        value={chosenFile?.kind === 'file' ? chosenFile.recordId : ''}
                        disabled={busy}
                        onChange={event => {
                          setFileUploadError('');
                          const recordId = event.target.value;
                          const fileEntry = walletFiles.find(f => f.id === recordId);
                          update(review.reviewId, {
                            fileLinks: recordId
                              ? {
                                  ...(draft.fileLinks ?? {}),
                                  [req.field]: { kind: 'file', recordId, name: fileEntry?.name },
                                }
                              : clearReviewFileLink(draft.fileLinks, req.field),
                          });
                        }}
                      >
                        <option value="">Choose from your Enbox Files…</option>
                        {walletFiles.map(fileItem => (
                          <option key={fileItem.id} value={fileItem.id}>
                            {fileItem.name}
                          </option>
                        ))}
                      </select>
                    )}
                    <div
                      className="review-file-actions"
                      style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center' }}
                    >
                      <label className="button secondary small">
                        {isUploading ? <LoaderCircle className="spin" size={13} /> : <Upload size={13} />}
                        <span>
                          {chosenFile?.name
                            ? `Attached: ${chosenFile.name}`
                            : isUploading
                              ? 'Uploading…'
                              : 'Upload file'}
                        </span>
                        <input
                          type="file"
                          hidden
                          accept={req.accept?.join(',')}
                          disabled={busy}
                          onChange={event => {
                            const picked = event.target.files?.[0];
                            if (picked) void uploadRequestedFile(review.reviewId, req.field, picked);
                            event.target.value = '';
                          }}
                        />
                      </label>
                      {chosenFile && (
                        <button
                          type="button"
                          className="text-button"
                          disabled={busy}
                          onClick={() => {
                            setFileUploadError('');
                            update(review.reviewId, { fileLinks: clearReviewFileLink(draft.fileLinks, req.field) });
                          }}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {isEditing && (
            <fieldset className="review-editor" disabled={busy}>
              <RecordEditor
                schema={schema}
                value={draft.data}
                everyField={draft.allFields}
                highlightedFields={uncertainSet}
                onChange={data => update(review.reviewId, { data })}
              />
              {!draft.allFields && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => update(review.reviewId, { allFields: true })}
                >
                  Add more details
                </button>
              )}
            </fieldset>
          )}
        </div>
        {done ? (
          standing(review) === 'approved' ? (
            <LoaderCircle className="spin" size={15} aria-label={approveBusyLabel} />
          ) : null
        ) : !isDeleteItem ? (
          <button
            type="button"
            className="text-button review-edit"
            disabled={busy}
            aria-expanded={isEditing}
            onClick={() => {
              if (!isEditing) setInlineEdit(null);
              setEditingReviewId(isEditing ? null : review.reviewId);
            }}
          >
            {isEditing ? (
              'Done'
            ) : (
              <>
                <Pencil size={13} /> Edit
              </>
            )}
          </button>
        ) : null}
      </li>
    );
  };

  const visibleGroup = isWizard && activeGroup ? activeGroup : groups[0];
  const groupExpanded = visibleGroup ? Boolean(expandedGroups[visibleGroup.module]) : true;
  const visibleItems = (() => {
    if (!isWizard) return groups.flatMap(g => g.reviews);
    if (!visibleGroup) return [];
    if (groupExpanded || visibleGroup.reviews.length <= WIZARD_PAGE_SIZE) return visibleGroup.reviews;
    // Always keep the currently edited item visible if it falls past the page fold.
    const head = visibleGroup.reviews.slice(0, WIZARD_PAGE_SIZE);
    if (editingReviewId && !head.some(r => r.reviewId === editingReviewId)) {
      const edited = visibleGroup.reviews.find(r => r.reviewId === editingReviewId);
      if (edited) return [...head, edited];
    }
    return head;
  })();
  const hiddenCount = isWizard && visibleGroup ? Math.max(0, visibleGroup.reviews.length - visibleItems.length) : 0;
  const stepSelectedCount = visibleGroup
    ? visibleGroup.reviews.filter(r => standing(r) === 'pending' && drafts[r.reviewId]?.selected !== false).length
    : 0;
  const stepPendingCount = visibleGroup ? visibleGroup.reviews.filter(r => standing(r) === 'pending').length : 0;
  const isLastStep = !isWizard || safeStep >= groups.length - 1;
  const nextGroup = isWizard && !isLastStep ? groups[safeStep + 1] : undefined;
  const primaryButtonClass = allDelete ? 'button destructive' : 'button primary';

  return (
    <article className={`review-request${isWizard ? ' is-wizard' : ''}`} aria-label={heading}>
      <header className="review-request-head">
        <InitialTile label={singleModule ? moduleLabel : 'Records'} hueKey={first.candidate.module} />
        <div className="review-request-head-copy">
          <h3>{heading}</h3>
          <p role={busy || saving ? 'status' : undefined}>
            {busy
              ? acting === 'approved'
                ? activeProgressText
                : 'Dismissing…'
              : saving
                ? reviews.some(review => standing(review) === 'approved')
                  ? activeProgressText
                  : 'Dismissing…'
                : reviewSubtitle(reviews, singleModule ? moduleLabel : undefined)}
          </p>
          {!busy && !saving && badges.length > 0 && (
            <div className="review-badges">
              {badges.map(badge => (
                <span key={badge.label} className={`review-badge is-${badge.tone}`}>
                  {badge.label}
                </span>
              ))}
            </div>
          )}
        </div>
      </header>

      {!inChat && excerpt && <blockquote className="review-source">{excerpt.slice(0, 300)}</blockquote>}

      {isWizard && !saving && (
        <div className="review-wizard-banner">
          <div className="review-wizard-summary">
            <span>
              <strong>{reviews.length} items</strong>
              {groups.length > 1
                ? ` across ${groups.length} collections · ${groups.map(g => labelOf(g.module)).join(', ')}`
                : ` in ${moduleLabel}`}
            </span>
            {fastPathSaveAll && (
              <button
                type="button"
                className="button primary small"
                disabled={busy || !chosen.length || needsChoice}
                onClick={() => void decide(true)}
              >
                {acting === 'approved' ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}
                {acting === 'approved' ? approveBusyLabel : approveIdleLabel}
              </button>
            )}
          </div>
          {groups.length > 1 && activeGroup && (
            <div className="app-question-stepper-head review-stepper-head">
              <h4>
                Step {safeStep + 1} of {groups.length} · {labelOf(activeGroup.module)} ({activeGroup.reviews.length})
              </h4>
              <div className="app-question-dots" role="tablist" aria-label="Collections to review">
                {groups.map((group, idx) => (
                  <button
                    key={group.module}
                    type="button"
                    role="tab"
                    aria-selected={idx === safeStep}
                    aria-label={`${labelOf(group.module)} (${group.reviews.length})`}
                    className={`review-step-dot${idx === safeStep ? ' is-current' : idx < safeStep ? ' is-done' : ''}`}
                    onClick={() => setStep(idx)}
                  />
                ))}
              </div>
            </div>
          )}
          {visibleGroup && stepPendingCount > 1 && (
            <div className="review-step-toolbar">
              <span>
                {stepSelectedCount} of {stepPendingCount} selected
              </span>
              <div className="review-step-toolbar-actions">
                {stepSelectedCount < stepPendingCount && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => setGroupSelection(visibleGroup.reviews, true)}
                  >
                    Select all
                  </button>
                )}
                {stepSelectedCount > 0 && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => setGroupSelection(visibleGroup.reviews, false)}
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <ul className="review-items">{visibleItems.map(renderRow)}</ul>

      {isWizard &&
        visibleGroup &&
        (hiddenCount > 0 || (groupExpanded && visibleGroup.reviews.length > WIZARD_PAGE_SIZE)) && (
          <div className="review-expand-row">
            <button
              type="button"
              className="text-button"
              onClick={() => setExpandedGroups(prev => ({ ...prev, [visibleGroup.module]: !groupExpanded }))}
            >
              <ChevronDown size={14} className={groupExpanded ? 'is-rotated' : undefined} />
              {groupExpanded
                ? `Show fewer ${labelOf(visibleGroup.module).toLowerCase()} items`
                : `Show ${hiddenCount} more ${hiddenCount === 1 ? 'item' : 'items'}`}
            </button>
          </div>
        )}

      {error && (
        <p className="background-error" role="alert">
          {error}
        </p>
      )}

      {!saving && (
        <footer className="review-request-actions">
          <div className="review-footer-meta">
            {visibleGroup && canAutomateModule(visibleGroup) && (
              <label className="background-check">
                <input
                  type="checkbox"
                  checked={Boolean(automaticByModule[visibleGroup.module])}
                  disabled={busy}
                  onChange={event =>
                    setAutomaticByModule(prev => ({ ...prev, [visibleGroup.module]: event.target.checked }))
                  }
                />
                Auto-save routine {labelOf(visibleGroup.module)} next time
              </label>
            )}
            {(isLastStep || fastPathSaveAll) && walletAccessCollections.length > 0 && (
              <p className="review-wallet-hint">
                <Wallet size={13} aria-hidden="true" />
                Your wallet will ask to allow access to {walletAccessCollections.join(' and ')} only when you save.
              </p>
            )}
          </div>
          <div className="review-actions">
            {isWizard && safeStep > 0 && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => setStep(s => Math.max(0, s - 1))}
              >
                <ArrowLeft size={14} /> Back
              </button>
            )}
            {!isLastStep && nextGroup ? (
              <button
                type="button"
                className="button primary"
                disabled={busy}
                onClick={() => setStep(s => Math.min(groups.length - 1, s + 1))}
              >
                Next: {labelOf(nextGroup.module)} <ArrowRight size={14} />
              </button>
            ) : (
              <button
                type="button"
                className={primaryButtonClass}
                disabled={busy || !chosen.length || needsChoice || hasClientIssues}
                title={hasClientIssues ? 'Fix the highlighted fields before saving.' : undefined}
                onClick={() => void decide(true)}
              >
                {acting === 'approved' ? (
                  <LoaderCircle className="spin" size={15} />
                ) : allDelete ? (
                  <Trash2 size={15} />
                ) : (
                  <Check size={15} />
                )}
                {acting === 'approved' ? approveBusyLabel : approveIdleLabel}
              </button>
            )}
            <button type="button" className="button secondary" disabled={busy} onClick={() => void decide(false)}>
              {busy && acting !== 'approved' ? (
                <>
                  <LoaderCircle className="spin" size={15} /> Dismissing…
                </>
              ) : reviews.length === 1 ? (
                'Dismiss'
              ) : (
                'Dismiss all'
              )}
            </button>
          </div>
        </footer>
      )}
    </article>
  );
}
