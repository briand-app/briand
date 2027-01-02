import { AlertCircle, LoaderCircle, Paperclip, Pencil, Upload } from 'lucide-react';
import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import {
  fieldShape,
  formatFieldPath,
  getAtPath,
  recordFacts,
  recordTitle,
  recordTitleField,
  resolvePathSchema,
  setAtPath,
  typeLabel,
} from '@briand/shared/record-display';
import { RecordEditor } from '../data/RecordEditor';
import { clearReviewFileLink } from '../review-file-utils';
import {
  COMPACT_DIFF_LIMIT,
  draftClientIssues,
  formatValidationIssue,
  reviewFieldDiffs,
  reviewUncertainFields,
  reviewValidationIssues,
  type ReviewDraftState,
} from '../review-wizard';
import {
  matchesFieldPath,
  ReviewFactSummary,
  ReviewInlinePopover,
  ReviewTitleControl,
  type ReviewInlineEditState,
} from './ReviewInlineEditor';
import { type PendingReview, reviewStanding } from './review-store';

export function ReviewItemRow({
  review,
  draft,
  schema,
  showCheckbox,
  showModulePill,
  moduleLabel,
  mixedOps,
  busy,
  approveBusyLabel,
  isEditing,
  inlineEdit,
  walletFiles,
  uploadingFileKey,
  onUpdateDraft,
  onSetEditing,
  onSetInlineEdit,
  onClearFileUploadError,
  onUploadRequestedFile,
}: {
  review: PendingReview;
  draft: ReviewDraftState;
  schema: JsonSchema;
  showCheckbox: boolean;
  showModulePill: boolean;
  moduleLabel: string;
  mixedOps: boolean;
  busy: boolean;
  approveBusyLabel: string;
  isEditing: boolean;
  inlineEdit: ReviewInlineEditState | null;
  walletFiles: ReadonlyArray<{ id: string; name: string }>;
  uploadingFileKey: string | null;
  onUpdateDraft(change: Partial<ReviewDraftState>): void;
  onSetEditing(editing: boolean): void;
  onSetInlineEdit(
    next: ReviewInlineEditState | null | ((prev: ReviewInlineEditState | null) => ReviewInlineEditState | null),
  ): void;
  onClearFileUploadError(): void;
  onUploadRequestedFile(field: string, file: File): void;
}) {
  const summaryFacts = recordFacts(draft.data, schema, { summary: true, limit: 4 });
  const fullFacts = recordFacts(draft.data, schema, { summary: false, limit: 24 });
  const linkLabels = new Map<string, string>();
  for (const file of walletFiles) {
    if (file.id && file.name && file.name !== file.id) linkLabels.set(file.id, file.name);
  }
  for (const file of review.retainedFiles ?? []) {
    if (file.recordId && file.name && file.name !== file.recordId) linkLabels.set(file.recordId, file.name);
  }
  for (const link of review.candidate.fileLinks ?? []) {
    if (link.targetRecordId && link.name && link.name !== link.targetRecordId) {
      linkLabels.set(link.targetRecordId, link.name);
    }
  }
  for (const link of Object.values(draft.fileLinks ?? {})) {
    if (link.recordId && link.name && link.name !== link.recordId) linkLabels.set(link.recordId, link.name);
  }
  for (const choice of review.recordChoices ?? []) {
    const label = choice.label.split(' · ')[0]?.trim();
    if (choice.recordId && label && label !== choice.recordId) linkLabels.set(choice.recordId, label);
  }
  const allDiffs = review.before
    ? reviewFieldDiffs(review.before, draft.data, schema, linkLabels.size ? { linkLabels } : undefined)
    : [];
  const showAllDiffs = Boolean(draft.showAllDiffs);
  const shownDiffs = showAllDiffs ? allDiffs : allDiffs.slice(0, COMPACT_DIFF_LIMIT);
  const hiddenDiffs = showAllDiffs ? [] : allDiffs.slice(COMPACT_DIFF_LIMIT);
  const hasMoreDiffs = allDiffs.length > COMPACT_DIFF_LIMIT;
  const hiddenDiffCount = hiddenDiffs.length;
  const hiddenRemovalCount = hiddenDiffs.filter(diff => diff.kind === 'removed').length;
  const normalizePath = (path: string) => path.replace(/^\/+/, '').replaceAll('/', '.');
  const verifiedList = draft.verifiedFields ?? [];
  const verifiedSet = new Set(verifiedList);
  const isVerifiedPath = (path: string) => verifiedList.some(v => path === v || path.startsWith(`${v}.`));
  const serverIssues = reviewValidationIssues(review).filter(issue => {
    const normalized = normalizePath(issue.path);
    const leaf = normalized.split('.').at(-1) ?? normalized;
    return !isVerifiedPath(normalized) && !verifiedSet.has(leaf);
  });
  const done = reviewStanding(review) !== 'pending';
  const isDeleteItem = review.candidate.operation === 'delete';
  const clientIssues = !done && !isDeleteItem ? draftClientIssues(draft.data, schema) : [];
  const seenIssueKeys = new Set<string>();
  const issues = [...clientIssues, ...serverIssues].filter(issue => {
    const key = `${issue.path}:${issue.message}`;
    if (seenIssueKeys.has(key)) return false;
    seenIssueKeys.add(key);
    return true;
  });
  const uncertainList = reviewUncertainFields(review)
    .map(item => ({ ...item, field: normalizePath(item.field) }))
    .filter(item => !isVerifiedPath(item.field));
  const uncertainSet = new Set(uncertainList.map(item => item.field));
  const uncertainReasons = new Map(uncertainList.map(item => [item.field, item.reason]));
  const canEdit = !done && !isDeleteItem && !isEditing;
  const activeInline = canEdit && inlineEdit?.reviewId === review.reviewId ? inlineEdit : null;
  const titleKey = recordTitleField(draft.data);
  const titleText = recordTitle(draft.data) ?? typeLabel(review.candidate.path);
  const surfacedFacts = fullFacts.filter(
    fact =>
      fact.key !== titleKey &&
      (uncertainList.some(item => matchesFieldPath(fact.key, item.field)) ||
        verifiedList.some(v => matchesFieldPath(fact.key, v))),
  );
  const collapsedFacts = surfacedFacts.length
    ? [...surfacedFacts, ...summaryFacts.filter(fact => !surfacedFacts.some(s => s.key === fact.key))]
    : summaryFacts;
  const hasMoreFields = fullFacts.length > collapsedFacts.length;
  const shownFacts = draft.showAllSummary ? fullFacts : collapsedFacts;
  const activeInlineSchema =
    activeInline && !activeInline.isTitle ? resolvePathSchema(schema, activeInline.field) : undefined;
  const activeInlineIsGroup = Boolean(
    activeInlineSchema && fieldShape(activeInlineSchema, schema).kind === 'Group of fields',
  );
  const isPathRequired = (path: string) => {
    const dot = path.lastIndexOf('.');
    const parent = dot === -1 ? resolveSchema(schema, schema) : resolvePathSchema(schema, path.slice(0, dot));
    return typeof parent === 'object' && !!parent.required?.includes(dot === -1 ? path : path.slice(dot + 1));
  };

  const markVerified = (field: string) => {
    const existing = draft.verifiedFields ?? [];
    return existing.includes(field) ? existing : [...existing, field];
  };
  const startFieldEdit = (next: ReviewInlineEditState) => {
    if (
      activeInline &&
      !activeInline.isTitle &&
      activeInline.field !== next.field &&
      JSON.stringify(getAtPath(draft.data, activeInline.field)) !== JSON.stringify(activeInline.originalValue)
    ) {
      onUpdateDraft({ verifiedFields: markVerified(activeInline.field) });
    }
    onSetInlineEdit(next);
  };
  const commitInlineField = (field: string) => {
    onUpdateDraft({ verifiedFields: markVerified(field) });
    onSetInlineEdit(null);
  };
  const commitInlineTitle = (nextText: string) => {
    if (!activeInline?.isTitle || !titleKey) return;
    const trimmed = nextText.trim();
    const nextData = setAtPath(draft.data, titleKey, trimmed || activeInline.originalValue);
    onUpdateDraft({ data: nextData, verifiedFields: markVerified(titleKey) });
    onSetInlineEdit(null);
  };
  const cancelInlineEdit = () => {
    if (!activeInline) return;
    const nextData = setAtPath(draft.data, activeInline.field, activeInline.originalValue);
    const nextVerified = activeInline.wasVerified
      ? draft.verifiedFields
      : (draft.verifiedFields ?? []).filter(field => field !== activeInline.field);
    onUpdateDraft({ data: nextData, verifiedFields: nextVerified });
    onSetInlineEdit(null);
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
    <li className={'review-item' + (draft.selected ? '' : ' is-skipped') + (isDeleteItem ? ' is-delete' : '')}>
      {showCheckbox && (
        <input
          type="checkbox"
          aria-label={`Include ${titleText}`}
          checked={draft.selected}
          disabled={busy || done}
          onChange={event => onUpdateDraft({ selected: event.target.checked })}
        />
      )}
      <div className="review-item-body">
        <div className="review-item-summary">
          <ReviewTitleControl
            reviewId={review.reviewId}
            titleKey={titleKey}
            titleText={titleText}
            titleValue={titleKey ? draft.data[titleKey] : undefined}
            canEdit={canEdit}
            busy={busy}
            activeInline={activeInline}
            verifiedSet={verifiedSet}
            onStartEdit={onSetInlineEdit}
            onChangeDraftTitle={draftTitle => onSetInlineEdit(prev => (prev ? { ...prev, draftTitle } : null))}
            onCommitTitle={commitInlineTitle}
            onCancel={cancelInlineEdit}
          />
          {showModulePill && <span className="pill muted">{moduleLabel}</span>}
          {opBadge && <span className={`pill ${isDeleteItem ? 'danger' : 'muted'}`}>{opBadge}</span>}
          <ReviewFactSummary
            reviewId={review.reviewId}
            data={draft.data}
            schema={schema}
            diffs={shownDiffs}
            hasMoreDiffs={hasMoreDiffs}
            hiddenDiffCount={hiddenDiffCount}
            hiddenRemovalCount={hiddenRemovalCount}
            showAllDiffs={showAllDiffs}
            shownFacts={shownFacts}
            hasMoreFields={hasMoreFields}
            hiddenCount={Math.max(0, fullFacts.length - collapsedFacts.length)}
            showAllSummary={Boolean(draft.showAllSummary)}
            canEdit={canEdit}
            isEditing={isEditing}
            busy={busy}
            activeInline={activeInline}
            verifiedSet={verifiedSet}
            uncertainSet={uncertainSet}
            uncertainReasons={uncertainReasons}
            onToggleShowAll={() => onUpdateDraft({ showAllSummary: !draft.showAllSummary })}
            onToggleShowAllDiffs={() => onUpdateDraft({ showAllDiffs: !draft.showAllDiffs })}
            onStartFieldEdit={startFieldEdit}
            onCommitField={commitInlineField}
          />
        </div>
        {activeInline && !activeInline.isTitle && activeInlineSchema && (
          <ReviewInlinePopover
            field={activeInline.field}
            propSchema={activeInlineSchema}
            rootSchema={schema}
            required={isPathRequired(activeInline.field)}
            uncertainSet={uncertainSet}
            value={getAtPath(draft.data, activeInline.field)}
            onChangeValue={nextVal =>
              onUpdateDraft({
                data: setAtPath(draft.data, activeInline.field, nextVal),
                ...(activeInlineIsGroup ? {} : { verifiedFields: markVerified(activeInline.field) }),
              })
            }
            onDone={() => commitInlineField(activeInline.field)}
            onCancel={cancelInlineEdit}
            onOpenAllFields={() => {
              onSetInlineEdit(null);
              onSetEditing(true);
            }}
          />
        )}
        {uncertainList.length > 0 && !done && (
          <p className="review-uncertain-note" role="status">
            <AlertCircle size={13} aria-hidden="true" />
            <span>
              Verify:{' '}
              {uncertainList
                .map(item => `${formatFieldPath(item.field)}${item.reason ? ` (${item.reason})` : ''}`)
                .join(', ')}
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
              onChange={event => onUpdateDraft({ keepOriginalFiles: event.target.checked })}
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
              onChange={event => onUpdateDraft({ recordId: event.target.value || undefined })}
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
              onChange={event => onUpdateDraft({ parentContextId: event.target.value || undefined })}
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
                        onClearFileUploadError();
                        const recordId = event.target.value;
                        const fileEntry = walletFiles.find(f => f.id === recordId);
                        onUpdateDraft({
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
                        {chosenFile?.name ? `Attached: ${chosenFile.name}` : isUploading ? 'Uploading…' : 'Upload file'}
                      </span>
                      <input
                        type="file"
                        hidden
                        accept={req.accept?.join(',')}
                        disabled={busy}
                        onChange={event => {
                          const picked = event.target.files?.[0];
                          if (picked) onUploadRequestedFile(req.field, picked);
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
                          onClearFileUploadError();
                          onUpdateDraft({ fileLinks: clearReviewFileLink(draft.fileLinks, req.field) });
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
              onChange={data => onUpdateDraft({ data })}
            />
            {!draft.allFields && (
              <button type="button" className="text-button" onClick={() => onUpdateDraft({ allFields: true })}>
                Add more details
              </button>
            )}
          </fieldset>
        )}
      </div>
      {done ? (
        reviewStanding(review) === 'approved' ? (
          <LoaderCircle className="spin" size={15} aria-label={approveBusyLabel} />
        ) : null
      ) : !isDeleteItem ? (
        <button
          type="button"
          className="text-button review-edit"
          disabled={busy}
          aria-expanded={isEditing}
          onClick={() => {
            if (!isEditing) onSetInlineEdit(null);
            onSetEditing(!isEditing);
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
}
