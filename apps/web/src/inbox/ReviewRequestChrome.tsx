import { ArrowLeft, ArrowRight, Check, LoaderCircle, Trash2, Wallet } from 'lucide-react';
import type { PendingReview, Verdict } from './review-store';

export interface ReviewGroupSummary {
  module: string;
  reviews: PendingReview[];
  hasDelete: boolean;
  sensitive: boolean;
}

export function ReviewWizardBanner({
  totalCount,
  groups,
  activeGroup,
  visibleGroup,
  safeStep,
  moduleLabel,
  labelOf,
  fastPathSaveAll,
  busy,
  acting,
  canApprove,
  approveBusyLabel,
  approveIdleLabel,
  stepSelectedCount,
  stepPendingCount,
  onSelectStep,
  onApproveAll,
  onSetGroupSelection,
}: {
  totalCount: number;
  groups: readonly ReviewGroupSummary[];
  activeGroup?: ReviewGroupSummary;
  visibleGroup?: ReviewGroupSummary;
  safeStep: number;
  moduleLabel: string;
  labelOf(moduleUri: string): string;
  fastPathSaveAll: boolean;
  busy: boolean;
  acting?: Verdict;
  canApprove: boolean;
  approveBusyLabel: string;
  approveIdleLabel: string;
  stepSelectedCount: number;
  stepPendingCount: number;
  onSelectStep(index: number): void;
  onApproveAll(): void;
  onSetGroupSelection(groupReviews: readonly PendingReview[], selected: boolean): void;
}) {
  return (
    <div className="review-wizard-banner">
      <div className="review-wizard-summary">
        <span>
          <strong>{totalCount} items</strong>
          {groups.length > 1
            ? ` across ${groups.length} collections · ${groups.map(g => labelOf(g.module)).join(', ')}`
            : ` in ${moduleLabel}`}
        </span>
        {fastPathSaveAll && (
          <button type="button" className="button primary small" disabled={busy || !canApprove} onClick={onApproveAll}>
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
                onClick={() => onSelectStep(idx)}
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
                onClick={() => onSetGroupSelection(visibleGroup.reviews, true)}
              >
                Select all
              </button>
            )}
            {stepSelectedCount > 0 && (
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => onSetGroupSelection(visibleGroup.reviews, false)}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function ReviewRequestFooter({
  totalCount,
  isWizard,
  safeStep,
  isLastStep,
  nextGroup,
  visibleGroup,
  canAutomate,
  automaticChecked,
  fastPathSaveAll,
  walletAccessCollections,
  labelOf,
  busy,
  acting,
  allDelete,
  canApprove,
  hasClientIssues,
  approveBusyLabel,
  approveIdleLabel,
  onToggleAutomatic,
  onBack,
  onNext,
  onApprove,
  onDismiss,
}: {
  totalCount: number;
  isWizard: boolean;
  safeStep: number;
  isLastStep: boolean;
  nextGroup?: ReviewGroupSummary;
  visibleGroup?: ReviewGroupSummary;
  canAutomate: boolean;
  automaticChecked: boolean;
  fastPathSaveAll: boolean;
  walletAccessCollections: readonly string[];
  labelOf(moduleUri: string): string;
  busy: boolean;
  acting?: Verdict;
  allDelete: boolean;
  canApprove: boolean;
  hasClientIssues: boolean;
  approveBusyLabel: string;
  approveIdleLabel: string;
  onToggleAutomatic(checked: boolean): void;
  onBack(): void;
  onNext(): void;
  onApprove(): void;
  onDismiss(): void;
}) {
  const primaryButtonClass = allDelete ? 'button destructive' : 'button primary';

  return (
    <footer className="review-request-actions">
      <div className="review-footer-meta">
        {visibleGroup && canAutomate && (
          <label className="background-check">
            <input
              type="checkbox"
              checked={automaticChecked}
              disabled={busy}
              onChange={event => onToggleAutomatic(event.target.checked)}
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
          <button type="button" className="button secondary" disabled={busy} onClick={onBack}>
            <ArrowLeft size={14} /> Back
          </button>
        )}
        {!isLastStep && nextGroup ? (
          <button type="button" className="button primary" disabled={busy} onClick={onNext}>
            Next: {labelOf(nextGroup.module)} <ArrowRight size={14} />
          </button>
        ) : (
          <button
            type="button"
            className={primaryButtonClass}
            disabled={busy || !canApprove || hasClientIssues}
            title={hasClientIssues ? 'Fix the highlighted fields before saving.' : undefined}
            onClick={onApprove}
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
        <button type="button" className="button secondary" disabled={busy} onClick={onDismiss}>
          {busy && acting !== 'approved' ? (
            <>
              <LoaderCircle className="spin" size={15} /> Dismissing…
            </>
          ) : totalCount === 1 ? (
            'Dismiss'
          ) : (
            'Dismiss all'
          )}
        </button>
      </div>
    </footer>
  );
}
