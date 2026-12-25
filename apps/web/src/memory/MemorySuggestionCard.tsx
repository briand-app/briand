import type { ReactNode } from 'react';
import { Check, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import type { Memory } from '../api';
import { formatHost } from '../format';

export function memoryProvenanceBadge(memory: Memory): { label: string; verified: boolean } | null {
  const isExternal = memory.originClass === 'agent' || memory.originClass === 'external';
  if (!isExternal) return null;
  const prov = memory.provenance;
  const verifiedDomain = prov?.verifiedOrigin ? formatHost(prov.verifiedOrigin) : null;
  if (verifiedDomain) return { label: `Suggested from ${verifiedDomain} (verified)`, verified: true };
  const toolName = prov?.displayName?.trim() || prov?.clientId?.trim();
  if (toolName) return { label: `Suggested from ${toolName} (unverified tool)`, verified: false };
  return { label: 'Suggested from connected tool', verified: false };
}

export interface MemorySuggestionCardProps {
  memory: Memory;
  variant: 'connector' | 'inbox' | 'memory';
  disabled?: boolean;
  cited?: boolean;
  header?: ReactNode;
  beforeContent?: ReactNode;
  footerStart?: ReactNode;
  extraActions?: ReactNode;
  onConfirm: (memory: Memory) => void;
  onDismiss?: (memory: Memory) => void;
}

/** Shared card for unreviewed memory suggestions across Connected tools, Inbox, and Memory. */
export function MemorySuggestionCard({
  memory,
  variant,
  disabled = false,
  cited = false,
  header,
  beforeContent,
  footerStart,
  extraActions,
  onConfirm,
  onDismiss,
}: MemorySuggestionCardProps) {
  if (variant === 'inbox') {
    return (
      <article className="capture-review-card">
        <div>
          <span className="pill">Suggested memory</span>
          <p>{memory.content}</p>
        </div>
        <div className="review-actions">
          <button type="button" className="button primary" disabled={disabled} onClick={() => onConfirm(memory)}>
            Confirm
          </button>
          {onDismiss && (
            <button type="button" className="button secondary" disabled={disabled} onClick={() => onDismiss(memory)}>
              Dismiss
            </button>
          )}
        </div>
      </article>
    );
  }

  const badge = variant === 'connector' ? memoryProvenanceBadge(memory) : null;

  return (
    <article
      className={`memory-card needs-review${cited ? ' is-cited' : ''}`}
      data-testid={variant === 'connector' ? `suggestion-card-${memory.id}` : undefined}
      data-memory-id={variant === 'memory' ? memory.id : undefined}
      data-cited={cited ? 'true' : undefined}
      tabIndex={cited ? -1 : undefined}
    >
      {variant === 'connector' && (
        <div className="suggestion-source">
          {badge?.verified ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />}
          <span>{badge?.label ?? 'Suggested from Connected tool (unverified tool)'}</span>
        </div>
      )}
      {header}
      {beforeContent}
      <p>{memory.content}</p>
      <div className="memory-footer">
        {footerStart}
        <div className="memory-actions">
          <button type="button" className="memory-confirm-btn" disabled={disabled} onClick={() => onConfirm(memory)}>
            <Check size={14} /> Confirm
          </button>
          {onDismiss && (
            <button type="button" disabled={disabled} onClick={() => onDismiss(memory)}>
              <Trash2 size={14} /> Dismiss
            </button>
          )}
          {extraActions}
        </div>
      </div>
    </article>
  );
}
