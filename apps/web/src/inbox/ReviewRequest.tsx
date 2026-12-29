import { useEffect, useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import type { JsonSchema } from '@briand/shared/json-schema';
import { moduleTitle } from '@briand/shared/module-directory';
import type { ProtocolDetail } from '@briand/shared/record-schema';
import { backgroundApi } from '../background-client';
import { findDirectoryBundle } from '../browser-protocols';
import { SharedCollectionWarning } from '../confidential/SharedCollectionWarning';
import '../data/records.css';
import { browserProtocols } from '../enbox';
import { hapticTap } from '../pwa';
import {
  canOneClickSaveAll,
  draftClientIssues,
  groupReviewsByCollection,
  reviewBadges,
  reviewHasSchemaIssue,
  reviewSubtitle,
  shouldUseReviewWizard,
  WIZARD_PAGE_SIZE,
  type ReviewDraftState,
} from '../review-wizard';
import { InitialTile, errorText } from '../shared/ui';
import type { ReviewInlineEditState } from './ReviewInlineEditor';
import { ReviewItemRow } from './ReviewItemRow';
import { ReviewRequestFooter, ReviewWizardBanner } from './ReviewRequestChrome';
import {
  getReviewRequestState,
  pruneStaleAcceptedReviews,
  reviewStanding,
  submitReviewDecisions,
  summarizeReviewRequest,
  uploadReviewAttachment,
  useReviewStoreSync,
  type PendingReview,
} from './review-store';

export { reviewRequests, useReviews, type PendingReview } from './review-store';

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
  const [inlineEdit, setInlineEdit] = useState<ReviewInlineEditState | null>(null);
  const [automaticByModule, setAutomaticByModule] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState(0);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [walletFiles, setWalletFiles] = useState<Array<{ id: string; name: string }>>([]);
  const [uploadingFileKey, setUploadingFileKey] = useState<string | null>(null);
  const [fileUploadError, setFileUploadError] = useState('');
  useReviewStoreSync();

  const { error: storeError, acting } = getReviewRequestState(reviews);
  const error = fileUploadError || storeError;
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
        setWalletFiles(
          (result.records ?? []).map(rec => ({
            id: rec.id,
            name: String(rec.data?.name || rec.data?.title || rec.id),
          })),
        );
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
    pruneStaleAcceptedReviews(reviews);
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
      if (current && reviews.some(r => r.reviewId === current && reviewStanding(r) === 'pending')) return current;
      const firstFailing = reviews.find(
        r => reviewStanding(r) === 'pending' && r.candidate.operation !== 'delete' && reviewHasSchemaIssue(r),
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
  const singleModule = groups.length === 1;
  const moduleLabel = labelOf(first.candidate.module);
  const { allDelete, mixedOps, verb, heading, activeProgressText } = summarizeReviewRequest(
    reviews,
    singleModule,
    moduleLabel,
  );

  const undecided = reviews.filter(review => reviewStanding(review) === 'pending');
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

  const canAutomateModule = (group: { hasDelete: boolean; sensitive: boolean }) => !group.hasDelete && !group.sensitive;

  async function decide(approve: boolean) {
    if (busy || !undecided.length) return;
    const ok = await submitReviewDecisions({
      deciding: undecided,
      approving: approve ? chosen : [],
      approve,
      drafts,
      groups,
      automaticByModule,
      canAutomateModule,
      heading,
      onDecided,
    });
    if (approve && ok) hapticTap('success');
  }

  const setGroupSelection = (groupReviews: readonly PendingReview[], selected: boolean) => {
    setDrafts(previous => {
      const next = { ...previous };
      for (const item of groupReviews) {
        if (reviewStanding(item) !== 'pending') continue;
        const cur = next[item.reviewId];
        if (cur) next[item.reviewId] = { ...cur, selected };
      }
      return next;
    });
  };

  async function uploadRequestedFile(reviewId: string, field: string, file: File) {
    const key = `${reviewId}:${field}`;
    setUploadingFileKey(key);
    setFileUploadError('');
    try {
      const link = await uploadReviewAttachment(file);
      setDrafts(previous => {
        const cur = previous[reviewId];
        if (!cur) return previous;
        return {
          ...previous,
          [reviewId]: { ...cur, fileLinks: { ...(cur.fileLinks ?? {}), [field]: link } },
        };
      });
    } catch (problem) {
      setFileUploadError(errorText(problem));
    } finally {
      setUploadingFileKey(current => (current === key ? null : current));
    }
  }

  const excerpt = first.candidate.evidence?.excerpt;
  const approveBusyLabel = activeProgressText;
  const approveIdleLabel =
    chosen.length === reviews.length
      ? reviews.length === 1
        ? verb
        : `${verb} all ${reviews.length}`
      : `${verb} ${chosen.length} selected`;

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
    ? visibleGroup.reviews.filter(r => reviewStanding(r) === 'pending' && drafts[r.reviewId]?.selected !== false).length
    : 0;
  const stepPendingCount = visibleGroup ? visibleGroup.reviews.filter(r => reviewStanding(r) === 'pending').length : 0;
  const isLastStep = !isWizard || safeStep >= groups.length - 1;
  const nextGroup = isWizard && !isLastStep ? groups[safeStep + 1] : undefined;
  const canApprove = Boolean(chosen.length && !needsChoice);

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
                ? reviews.some(review => reviewStanding(review) === 'approved')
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

      <SharedCollectionWarning
        moduleUris={moduleUris}
        labels={Object.fromEntries(moduleUris.map(uri => [uri, labelOf(uri)]))}
      />

      {isWizard && !saving && (
        <ReviewWizardBanner
          totalCount={reviews.length}
          groups={groups}
          activeGroup={activeGroup}
          visibleGroup={visibleGroup}
          safeStep={safeStep}
          moduleLabel={moduleLabel}
          labelOf={labelOf}
          fastPathSaveAll={fastPathSaveAll}
          busy={busy}
          acting={acting}
          canApprove={canApprove}
          approveBusyLabel={approveBusyLabel}
          approveIdleLabel={approveIdleLabel}
          stepSelectedCount={stepSelectedCount}
          stepPendingCount={stepPendingCount}
          onSelectStep={setStep}
          onApproveAll={() => void decide(true)}
          onSetGroupSelection={setGroupSelection}
        />
      )}

      <ul className="review-items">
        {visibleItems.map(review => {
          const draft = drafts[review.reviewId];
          if (!draft) return null;
          const done = reviewStanding(review) !== 'pending';
          const isDeleteItem = review.candidate.operation === 'delete';
          return (
            <ReviewItemRow
              key={review.reviewId}
              review={review}
              draft={draft}
              schema={schemaFor(review)}
              showCheckbox={reviews.length > 1}
              showModulePill={!singleModule && !isWizard}
              moduleLabel={labelOf(review.candidate.module)}
              mixedOps={mixedOps}
              busy={busy}
              approveBusyLabel={approveBusyLabel}
              isEditing={editingReviewId === review.reviewId && !done && !isDeleteItem}
              inlineEdit={inlineEdit}
              walletFiles={walletFiles}
              uploadingFileKey={uploadingFileKey}
              onUpdateDraft={change => update(review.reviewId, change)}
              onSetEditing={editing => setEditingReviewId(editing ? review.reviewId : null)}
              onSetInlineEdit={setInlineEdit}
              onClearFileUploadError={() => setFileUploadError('')}
              onUploadRequestedFile={(field, file) => void uploadRequestedFile(review.reviewId, field, file)}
            />
          );
        })}
      </ul>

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
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}

      {!saving && (
        <ReviewRequestFooter
          totalCount={reviews.length}
          isWizard={isWizard}
          safeStep={safeStep}
          isLastStep={isLastStep}
          nextGroup={nextGroup}
          visibleGroup={visibleGroup}
          canAutomate={Boolean(visibleGroup && canAutomateModule(visibleGroup))}
          automaticChecked={Boolean(visibleGroup && automaticByModule[visibleGroup.module])}
          fastPathSaveAll={fastPathSaveAll}
          walletAccessCollections={walletAccessCollections}
          labelOf={labelOf}
          busy={busy}
          acting={acting}
          allDelete={allDelete}
          canApprove={canApprove}
          hasClientIssues={hasClientIssues}
          approveBusyLabel={approveBusyLabel}
          approveIdleLabel={approveIdleLabel}
          onToggleAutomatic={checked => {
            if (visibleGroup) setAutomaticByModule(prev => ({ ...prev, [visibleGroup.module]: checked }));
          }}
          onBack={() => setStep(s => Math.max(0, s - 1))}
          onNext={() => setStep(s => Math.min(groups.length - 1, s + 1))}
          onApprove={() => void decide(true)}
          onDismiss={() => void decide(false)}
        />
      )}
    </article>
  );
}
