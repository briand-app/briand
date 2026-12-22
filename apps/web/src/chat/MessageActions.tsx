import { useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Database,
  ExternalLink,
  Globe,
  Inbox,
  LoaderCircle,
  ShieldCheck,
} from 'lucide-react';
import type { ProtocolAction } from '../api';
import { sanitizeWebSources } from '@briand/shared/web-sources';
import './message-sources.css';

export type PendingRecord = NonNullable<ProtocolAction['pendingRecord']>;

/** Records an assistant action proposes to save, whichever shape the action uses. */
export function actionRecords(action: ProtocolAction): PendingRecord[] {
  if (action.pendingRecords?.length) return action.pendingRecords;
  if (action.pendingRecord) return [action.pendingRecord];
  if (action.type === 'record_prepare' && action.path) {
    return [
      {
        path: action.path,
        data: action.data ?? {},
        recordId: action.recordId,
        parentContextId: action.parentContextId,
        recipient: action.recipient,
        protocolRole: action.protocolRole,
        tags: action.tags,
        dataFormat: action.dataFormat,
        idempotencyKey: action.id,
      },
    ];
  }
  return [];
}

/** A short human label for a proposed record, e.g. "NVDA · NVIDIA". */
function recordLabel(value: unknown) {
  const d = (value ?? {}) as Record<string, unknown>;
  const pair = (main: unknown, detail?: unknown, prefix = '') =>
    detail === undefined || detail === null || detail === ''
      ? String(main)
      : `${String(main)} · ${prefix}${String(detail)}`;
  if (d.symbol) return pair(d.symbol, d.name);
  if (d.displayName) return pair(d.displayName, d.location);
  if (d.fullName) return pair(d.fullName, d.licenseNumber ?? d.documentNumber, '#');
  if (d.merchant) return pair(d.merchant, d.total, '$');
  for (const key of ['title', 'name', 'label', 'timezone'])
    if (typeof d[key] === 'string' && d[key]) return String(d[key]);
  return JSON.stringify(d).slice(0, 90);
}

function RecordSaveCard({
  action,
  records,
  saved,
  saving,
  onSave,
  onEdit,
}: {
  action: ProtocolAction;
  records: PendingRecord[];
  saved: boolean;
  saving: boolean;
  onSave(): void;
  onEdit(): void;
}) {
  const label = action.moduleLabel || action.title || 'Your data';
  const one = records.length === 1;
  return (
    <div className={`save-card ${saved ? 'saved' : ''}`}>
      <div className="save-card-header">
        <span className="save-card-title">
          <Database size={16} /> {label}
        </span>
        <span className={`pill ${saved ? 'success' : action.authorized ? 'muted' : 'warn'}`}>
          {saved ? (
            <>
              <Check size={12} /> Saved
            </>
          ) : action.authorized ? (
            'Ready to save'
          ) : (
            'New collection'
          )}
        </span>
      </div>
      {!action.authorized && !saved && (
        <p className="save-card-note">
          Your wallet will ask to add <strong>{label}</strong> so Briand can save{' '}
          {one ? 'this item' : `these ${records.length} items`}.
        </p>
      )}
      <ul className="save-card-items">
        {records.map((record, index) => (
          <li key={index}>{recordLabel(record.data)}</li>
        ))}
      </ul>
      {!saved && (
        <div className="card-actions">
          <button type="button" className="button primary" disabled={saving} onClick={onSave}>
            {saving ? (
              <>
                <LoaderCircle size={14} className="spin" /> {action.authorized ? 'Saving…' : 'Opening wallet…'}
              </>
            ) : (
              <>
                <ShieldCheck size={14} />{' '}
                {action.authorized ? `Save ${one ? 'item' : `${records.length} items`}` : 'Install & Save'}
              </>
            )}
          </button>
          <button type="button" className="button secondary" onClick={onEdit}>
            Edit in Your data <ArrowRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

/** Cards for the saves and reviews an assistant reply proposes. */
export function MessageActions({
  actions,
  savedIds,
  savingId,
  onSave,
  onEdit,
  onReview,
  onOpenInbox,
}: {
  actions: ProtocolAction[];
  savedIds: Record<string, boolean>;
  savingId: string | null;
  onSave(action: ProtocolAction): void;
  /** Open a proposed record in the data editor. */
  onEdit(action: ProtocolAction): void;
  /** Open an action that needs wallet approval before its record can be saved. */
  onReview(action: ProtocolAction): void;
  onOpenInbox(): void;
}) {
  if (!actions.length) return null;
  return (
    <div className="protocol-chat-actions">
      {actions.map(action => {
        if (action.type === 'worker_proposal') {
          return (
            <button key={action.id} className="protocol-chat-action" onClick={onOpenInbox}>
              <Inbox size={18} />
              <span>
                {action.proposal?.title || action.title || 'Earlier background result'}
                <small>View this earlier result and its review history</small>
              </span>
              <ArrowRight size={16} />
            </button>
          );
        }
        const records = actionRecords(action);
        if (records.length) {
          return (
            <RecordSaveCard
              key={action.id}
              action={action}
              records={records}
              saved={!!savedIds[action.id]}
              saving={savingId === action.id}
              onSave={() => onSave(action)}
              onEdit={() => onEdit(action)}
            />
          );
        }
        const install = action.type === 'protocol_install';
        return (
          <button key={action.id} className="protocol-chat-action" onClick={() => onReview(action)}>
            <Database size={18} />
            <span>
              {action.title || (install ? 'Review collection access' : 'Review record')}
              <small>
                {!install
                  ? 'Check the fields before saving'
                  : action.pendingRecord
                    ? 'Approve in your wallet, then check the pre-filled item before saving'
                    : 'See what this collection stores and approve it in your wallet'}
              </small>
            </span>
            <ArrowRight size={16} />
          </button>
        );
      })}
    </div>
  );
}

/** Persisted DWN records are untrusted too; validate every rendered link. */
export function MessageSources({ sources }: { sources: unknown }) {
  const [expanded, setExpanded] = useState(false);
  const safe = sanitizeWebSources(sources);
  if (!safe.length) return null;
  const hosts = [...new Set(safe.map(source => new URL(source.url).hostname))];
  return (
    <section className="message-sources" aria-label="Sources">
      <button
        type="button"
        className="sources-toggle-chip"
        aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}
      >
        <span className="sources-toggle-title">
          <Globe size={14} aria-hidden="true" />
          <span className="sources-toggle-label">Sources ({safe.length})</span>
        </span>
        <span className="sources-host-chips">
          {hosts.slice(0, 3).map(host => (
            <span key={host} className="sources-host-chip">
              {host}
            </span>
          ))}
          {hosts.length > 3 && <span className="sources-host-chip is-more">+{hosts.length - 3}</span>}
        </span>
        <ChevronDown size={15} className={`sources-chevron${expanded ? ' is-open' : ''}`} aria-hidden="true" />
      </button>
      {expanded && (
        <ul className="message-sources-list">
          {safe.map(source => {
            const hostname = new URL(source.url).hostname;
            return (
              <li key={source.url}>
                <a href={source.url} target="_blank" rel="noopener noreferrer">
                  <span className="message-source-text">
                    <span className="message-source-title">{source.title || hostname}</span>
                    <span className="message-source-host">{hostname}</span>
                  </span>
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
