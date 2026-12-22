import { Fragment } from 'react';
import { Check, FileCode2, LoaderCircle, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import type { Memory } from '../api.js';
import { formatProtocolLabel, type PreparedModuleDraft, verifiedDomainLabel } from './connector-helpers';

interface ConnectorReviewSectionProps {
  suggestions: Memory[];
  memoryIds: ReadonlySet<string>;
  preparedDrafts: PreparedModuleDraft[];
  busyItemId: string | null;
  onConfirmMemory: (memory: Memory) => void;
  onDismissMemory: (memory: Memory) => void;
  onConfirmServerProposal: (memory: Memory) => void;
  onDismissServerProposal: (memory: Memory) => void;
  onSavePreparedDraft: (draft: PreparedModuleDraft) => void;
  onDismissPreparedDraft: (draft: PreparedModuleDraft) => void;
}

export function ConnectorReviewSection({
  suggestions,
  memoryIds,
  preparedDrafts,
  busyItemId,
  onConfirmMemory,
  onDismissMemory,
  onConfirmServerProposal,
  onDismissServerProposal,
  onSavePreparedDraft,
  onDismissPreparedDraft,
}: ConnectorReviewSectionProps) {
  if (!suggestions.length && !preparedDrafts.length) return null;

  return (
    <section className="page-section" aria-labelledby="tool-review-heading">
      <div className="section-heading">
        <div>
          <h2 id="tool-review-heading">Suggestions awaiting review ({suggestions.length + preparedDrafts.length})</h2>
          <p>Nothing a tool suggests is saved until you confirm it.</p>
        </div>
      </div>
      <div className="memory-list">
        {suggestions.map(suggestion => {
          const toolName = suggestion.provenance?.displayName || suggestion.provenance?.clientId || 'Connected tool';
          const verifiedDomain = verifiedDomainLabel(suggestion.provenance?.verifiedOrigin);
          const isBrowserSynced = memoryIds.has(suggestion.id);
          const isItemBusy = busyItemId === suggestion.id;
          return (
            <article
              key={suggestion.id}
              className="memory-card needs-review"
              data-testid={`suggestion-card-${suggestion.id}`}
            >
              <div className="suggestion-source">
                {verifiedDomain ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />}
                <span>
                  {verifiedDomain
                    ? `Suggested from ${verifiedDomain} (verified)`
                    : `Suggested from ${toolName} (unverified tool)`}
                </span>
              </div>
              <p>{suggestion.content}</p>
              <div className="memory-footer">
                <div className="memory-actions">
                  {isBrowserSynced ? (
                    <>
                      <button type="button" className="memory-confirm-btn" onClick={() => onConfirmMemory(suggestion)}>
                        <Check size={14} /> Confirm
                      </button>
                      <button type="button" onClick={() => onDismissMemory(suggestion)}>
                        <Trash2 size={14} /> Dismiss
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="memory-confirm-btn"
                        disabled={isItemBusy}
                        onClick={() => onConfirmServerProposal(suggestion)}
                      >
                        {isItemBusy ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />} Confirm
                      </button>
                      <button type="button" disabled={isItemBusy} onClick={() => onDismissServerProposal(suggestion)}>
                        <Trash2 size={14} /> Dismiss
                      </button>
                    </>
                  )}
                </div>
              </div>
            </article>
          );
        })}
        {preparedDrafts.map(draft => {
          const isDraftBusy = busyItemId === draft.draftId;
          return (
            <article
              key={draft.draftId}
              className="memory-card needs-review"
              data-testid={`draft-card-${draft.draftId}`}
            >
              <div className="suggestion-source">
                <FileCode2 size={13} />
                <span>
                  {formatProtocolLabel(draft.protocol)} · {draft.path}
                </span>
              </div>
              <dl className="kv">
                {Object.entries(draft.data)
                  .slice(0, 8)
                  .map(([field, value]) => (
                    <Fragment key={field}>
                      <dt>{field}</dt>
                      <dd>{typeof value === 'object' ? JSON.stringify(value) : String(value ?? '')}</dd>
                    </Fragment>
                  ))}
              </dl>
              <div className="memory-footer">
                <div className="memory-actions">
                  <button
                    type="button"
                    className="memory-confirm-btn"
                    disabled={isDraftBusy}
                    onClick={() => onSavePreparedDraft(draft)}
                  >
                    {isDraftBusy ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />} Save draft
                  </button>
                  <button type="button" disabled={isDraftBusy} onClick={() => onDismissPreparedDraft(draft)}>
                    <Trash2 size={14} /> Dismiss draft
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
