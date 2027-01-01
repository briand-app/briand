import { ChevronDown } from 'lucide-react';
import type { JsonSchema } from '@briand/shared/json-schema';
import type { recordFacts } from '@briand/shared/record-display';
import { InlineFieldControl, isInlineEditableKind } from '../data/RecordEditor';
import type { ReviewFieldDiff } from '../review-wizard';

type RecordFact = ReturnType<typeof recordFacts>[number];

export interface ReviewInlineEditState {
  reviewId: string;
  field: string;
  isTitle?: boolean;
  originalValue: unknown;
  wasVerified?: boolean;
  draftTitle?: string;
}

export function ReviewTitleControl({
  reviewId,
  titleKey,
  titleText,
  titleValue,
  canEdit,
  busy,
  activeInline,
  verifiedSet,
  onStartEdit,
  onChangeDraftTitle,
  onCommitTitle,
  onCancel,
}: {
  reviewId: string;
  titleKey: string | undefined;
  titleText: string;
  titleValue: unknown;
  canEdit: boolean;
  busy: boolean;
  activeInline: ReviewInlineEditState | null;
  verifiedSet: ReadonlySet<string>;
  onStartEdit(next: ReviewInlineEditState): void;
  onChangeDraftTitle(nextTitle: string): void;
  onCommitTitle(nextText: string): void;
  onCancel(): void;
}) {
  if (activeInline?.isTitle && titleKey) {
    return (
      <input
        type="text"
        className="review-title-input"
        aria-label="Edit title"
        value={activeInline.draftTitle ?? ''}
        autoFocus
        onChange={event => onChangeDraftTitle(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault();
            onCommitTitle(activeInline.draftTitle ?? '');
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
        }}
        onBlur={() => onCommitTitle(activeInline.draftTitle ?? '')}
      />
    );
  }
  if (titleKey && canEdit) {
    return (
      <button
        type="button"
        className="review-title-button"
        disabled={busy}
        title="Click to edit title"
        onClick={() =>
          onStartEdit({
            reviewId,
            field: titleKey,
            isTitle: true,
            originalValue: titleValue,
            wasVerified: verifiedSet.has(titleKey),
            draftTitle: String(titleValue ?? ''),
          })
        }
      >
        {titleText}
      </button>
    );
  }
  return <strong>{titleText}</strong>;
}

export function ReviewFactSummary({
  reviewId,
  data,
  schema,
  schemaProps,
  diffs,
  hasMoreDiffs,
  hiddenDiffCount,
  hiddenRemovalCount,
  showAllDiffs,
  shownFacts,
  hasMoreFields,
  hiddenCount,
  showAllSummary,
  canEdit,
  isEditing,
  busy,
  activeInline,
  verifiedSet,
  uncertainSet,
  uncertainReasons,
  onToggleShowAll,
  onToggleShowAllDiffs,
  onStartFieldEdit,
  onCommitField,
}: {
  reviewId: string;
  data: Record<string, unknown>;
  schema: JsonSchema;
  schemaProps: Record<string, JsonSchema>;
  diffs: readonly ReviewFieldDiff[];
  hasMoreDiffs: boolean;
  hiddenDiffCount: number;
  hiddenRemovalCount: number;
  showAllDiffs: boolean;
  shownFacts: readonly RecordFact[];
  hasMoreFields: boolean;
  hiddenCount: number;
  showAllSummary: boolean;
  canEdit: boolean;
  isEditing: boolean;
  busy: boolean;
  activeInline: ReviewInlineEditState | null;
  verifiedSet: ReadonlySet<string>;
  uncertainSet: ReadonlySet<string>;
  uncertainReasons: ReadonlyMap<string, string | undefined>;
  onToggleShowAll(): void;
  onToggleShowAllDiffs(): void;
  onStartFieldEdit(next: ReviewInlineEditState): void;
  onCommitField(field: string): void;
}) {
  const diffListId = `review-diffs-${reviewId}`;
  const moreDiffsLabel = (() => {
    if (showAllDiffs) return 'Show fewer changes';
    const base = `+${hiddenDiffCount} more ${hiddenDiffCount === 1 ? 'change' : 'changes'}`;
    if (hiddenRemovalCount > 0) {
      return `${base} (${hiddenRemovalCount} ${hiddenRemovalCount === 1 ? 'removal' : 'removals'})`;
    }
    return base;
  })();

  return (
    <>
      {diffs.length > 0 ? (
        <div className="review-diffs-block">
          <ul id={diffListId} className="review-diffs" aria-label="Proposed changes">
            {diffs.map(diff => (
              <li key={diff.key} className={`review-diff is-${diff.kind}`}>
                <span className="review-diff-label">{diff.label}</span>
                <span className="review-diff-values">
                  {diff.kind === 'changed' && (
                    <>
                      <del className="review-diff-before">{diff.before}</del>
                      <span className="review-diff-arrow" aria-hidden="true">
                        →
                      </span>
                      <ins className="review-diff-after">{diff.after}</ins>
                    </>
                  )}
                  {diff.kind === 'added' && <ins className="review-diff-after">+ {diff.after}</ins>}
                  {diff.kind === 'removed' && <del className="review-diff-before">− {diff.before}</del>}
                </span>
              </li>
            ))}
          </ul>
          {hasMoreDiffs && (
            <button
              type="button"
              className="text-button review-more-fields review-more-diffs"
              aria-expanded={showAllDiffs}
              aria-controls={diffListId}
              onClick={onToggleShowAllDiffs}
            >
              <ChevronDown size={13} aria-hidden="true" className={showAllDiffs ? 'is-rotated' : undefined} />
              <span>{moreDiffsLabel}</span>
            </button>
          )}
        </div>
      ) : (
        shownFacts.length > 0 && (
          <span className="review-facts">
            {shownFacts.map(fact => {
              const propSchema = schemaProps[fact.key];
              const canInline = canEdit && isInlineEditableKind(propSchema, schema);
              const isActiveChip = Boolean(activeInline && !activeInline.isTitle && activeInline.field === fact.key);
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
                        onCommitField(fact.key);
                      } else {
                        onStartFieldEdit({
                          reviewId,
                          field: fact.key,
                          originalValue: data[fact.key],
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
        <button type="button" className="text-button review-more-fields" onClick={onToggleShowAll}>
          {showAllSummary ? 'Show less' : `+${hiddenCount} more`}
        </button>
      )}
    </>
  );
}

export function ReviewInlinePopover({
  field,
  propSchema,
  rootSchema,
  required,
  uncertain,
  value,
  onChangeValue,
  onDone,
  onCancel,
  onOpenAllFields,
}: {
  field: string;
  propSchema: JsonSchema;
  rootSchema: JsonSchema;
  required: boolean;
  uncertain: boolean;
  value: unknown;
  onChangeValue(nextVal: unknown): void;
  onDone(): void;
  onCancel(): void;
  onOpenAllFields(): void;
}) {
  return (
    <div
      className="review-inline-popover"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onCancel();
        } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          onDone();
        }
      }}
    >
      <InlineFieldControl
        name={field}
        schema={propSchema}
        root={rootSchema}
        required={required}
        uncertain={uncertain}
        value={value}
        onChange={onChangeValue}
      />
      <div className="review-inline-popover-actions">
        <button type="button" className="button primary small" onClick={onDone}>
          Done
        </button>
        <button type="button" className="text-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="text-button" onClick={onOpenAllFields}>
          All fields
        </button>
      </div>
    </div>
  );
}
