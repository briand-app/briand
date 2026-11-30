import { useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  Clock,
  EyeOff,
  MessageCircle,
  Pencil,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Wallet,
} from 'lucide-react';
import type { Conversation, Memory } from './api';
import { detectSlotConflicts, isActiveMemory, resolveMemorySet } from '@briand/shared/memory';
import { EmptyState, PageHeader, PanelFallback } from './ui';

export type MemoryFilterTab = 'all' | 'decisions' | 'preferences' | 'review';

export interface MemoryPanelProps {
  memories: Memory[];
  conversations: Conversation[];
  connected: boolean;
  loading?: boolean;
  busy: boolean;
  memoryBusy: boolean;
  onConnect: () => void;
  onConfirm: (memory: Memory) => void;
  onEdit: (memory: Memory) => void;
  onHide: (memory: Memory) => void;
  onForget: (memory: Memory) => void;
  onOpenConversation: (conversationId: string) => void;
}

function niceDate(date: string) {
  const parsed = Date.parse(date);
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function kindLabel(kind?: string, category?: string): string {
  if (kind === 'decision') return 'Decision';
  if (kind === 'constraint') return 'Rule';
  if (kind === 'preference' || category === 'preference') return 'Preference';
  if (category === 'profile') return 'About you';
  if (category === 'project') return 'Project';
  return category ? category[0].toUpperCase() + category.slice(1) : 'Note';
}

function connectorBadge(memory: Memory): { label: string; verified: boolean } | null {
  const prov = memory.provenance;
  const isExternal =
    memory.originClass === 'agent' ||
    memory.originClass === 'external' ||
    prov?.workloadKind === 'connector';
  if (!isExternal) return null;

  if (prov?.verifiedOrigin) {
    try {
      const host = new URL(prov.verifiedOrigin).hostname;
      return { label: `Suggested from ${host} (verified)`, verified: true };
    } catch {
      // Fall through to unverified label
    }
  }
  if (prov?.displayName && prov.displayName.trim()) {
    return { label: `Suggested from ${prov.displayName.trim()} (unverified tool)`, verified: false };
  }
  return { label: 'Suggested from connected tool', verified: false };
}

/** Full-page view of what Briand remembers about the user across chats and connected tools. */
export default function MemoryPanel({
  memories,
  conversations,
  connected,
  loading = false,
  busy,
  memoryBusy,
  onConnect,
  onConfirm,
  onEdit,
  onHide,
  onForget,
  onOpenConversation,
}: MemoryPanelProps) {
  const [filter, setFilter] = useState<MemoryFilterTab>('all');
  const [query, setQuery] = useState('');
  const [showHistory, setShowHistory] = useState(false);

  const normalized = useMemo(() => resolveMemorySet(memories), [memories]);
  const activeMemories = useMemo(() => normalized.filter(isActiveMemory), [normalized]);
  const supersededMemories = useMemo(() => normalized.filter(item => item.status === 'superseded'), [normalized]);
  const unreviewedCount = useMemo(() => activeMemories.filter(item => item.status === 'unreviewed').length, [activeMemories]);
  const conflictSlots = useMemo(
    () => new Set(detectSlotConflicts(normalized, undefined, { alreadyResolved: true }).map(conflict => conflict.slotKey)),
    [normalized],
  );
  const conversationTitles = useMemo(() => new Map(conversations.map(conv => [conv.id, conv.title])), [conversations]);

  const term = query.trim().toLowerCase();
  const filteredActive = useMemo(() => activeMemories
    .filter(item => {
      if (filter === 'decisions') return item.kind === 'decision' || item.kind === 'constraint';
      if (filter === 'preferences') return item.kind === 'preference' || item.category === 'preference';
      if (filter === 'review') return item.status === 'unreviewed';
      return true;
    })
    .filter(item => !term || item.content.toLowerCase().includes(term))
    // Items waiting for a decision come first so they are not lost below the fold.
    .sort((a, b) => Number(b.status === 'unreviewed') - Number(a.status === 'unreviewed')),
  [activeMemories, filter, term]);

  const disabled = memoryBusy || busy;
  const filters = [
    ['all', 'All'],
    ['review', unreviewedCount > 0 ? `Needs review (${unreviewedCount})` : 'Needs review'],
    ['decisions', 'Decisions & Rules'],
    ['preferences', 'Preferences'],
  ] as const;

  return <section className="page narrow" aria-label="Your memory">
    <PageHeader title="Your memory"
      description="Preferences, decisions, and facts Briand remembers across your chats and tools — stored in your Enbox Node." />

    {!connected && !activeMemories.length ? (
      <EmptyState icon={<Wallet size={24} />} title="Connect your wallet to see your memory"
        action={<button className="button primary" onClick={onConnect}>Connect wallet</button>}>
        Your memories are stored in your Enbox Node and accessible only to Briand and tools you approve.
      </EmptyState>
    ) : loading && !activeMemories.length && !supersededMemories.length ? (
      <PanelFallback label="Loading your memories…" />
    ) : (activeMemories.length > 0 || supersededMemories.length > 0) ? <>
      <div className="memory-toolbar">
        <label className="memory-search">
          <Search size={16} aria-hidden="true" />
          <input type="search" aria-label="Search memories" placeholder="Search memories" value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        <div className="chip-row" role="tablist" aria-label="Filter memories">
          {filters.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={filter === id}
            className="chip" onClick={() => setFilter(id)}>{label}</button>)}
        </div>
      </div>

      {filteredActive.length > 0 ? <div className="memory-list">
        {filteredActive.map(memory => {
          const sourceConvId = memory.sourceConversationId || memory.evidence?.find(ev => ev.conversationId)?.conversationId;
          const sourceTitle = sourceConvId ? conversationTitles.get(sourceConvId) || 'Original conversation' : undefined;
          const extBadge = connectorBadge(memory);
          const hasConflict = !!memory.slotKey && conflictSlots.has(memory.slotKey);
          const unreviewed = memory.status === 'unreviewed';
          return <article className={`memory-card ${unreviewed ? 'needs-review' : ''}`} key={memory.id}>
            <div className="memory-meta">
              <span className="memory-kind-pill">{kindLabel(memory.kind, memory.category)}</span>
              <span className={`memory-status-badge ${unreviewed ? 'needs-review' : 'confirmed'}`}>
                {unreviewed ? 'Needs quick check' : 'Confirmed'}
              </span>
              {extBadge && <span className={`memory-provenance-badge ${extBadge.verified ? 'verified' : 'unverified'}`}>
                {extBadge.verified ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />}{extBadge.label}
              </span>}
              <time>{niceDate(memory.updatedAt)}</time>
            </div>
            {hasConflict && <div className="memory-conflict-note" role="status">
              Two active notes cover this topic — confirm the one to keep or hide the other.
            </div>}
            <p>{memory.content}</p>
            <div className="memory-footer">
              {sourceConvId && sourceTitle && <button type="button" className="memory-source-link" onClick={() => onOpenConversation(sourceConvId)}>
                <MessageCircle size={13} /><span>From: {sourceTitle}</span>
              </button>}
              <div className="memory-actions">
                {unreviewed && <button type="button" className="memory-confirm-btn" onClick={() => onConfirm(memory)} disabled={disabled}>
                  <Check size={14} /> Confirm
                </button>}
                <button type="button" onClick={() => onEdit(memory)} disabled={disabled}><Pencil size={14} /> Edit</button>
                <button type="button" onClick={() => onHide(memory)} disabled={disabled}><EyeOff size={14} /> Hide</button>
                <button type="button" onClick={() => onForget(memory)} disabled={disabled}><Trash2 size={14} /> Forget</button>
              </div>
            </div>
          </article>;
        })}
      </div> : <EmptyState title={term ? 'No memories match your search' : 'Nothing in this filter right now'}
        action={<button type="button" className="button secondary" onClick={() => { setFilter('all'); setQuery(''); }}>Show all memories</button>} />}

      {supersededMemories.length > 0 && <div className="memory-history-section">
        <button type="button" className="memory-history-toggle" aria-expanded={showHistory} onClick={() => setShowHistory(prev => !prev)}>
          <Clock size={14} />
          <span>{showHistory ? 'Hide past changes' : `Show past changes (${supersededMemories.length})`}</span>
        </button>
        {showHistory && <div className="memory-history-list" aria-label="Past versions">
          {supersededMemories.map(past => <article className="memory-card memory-card-past" key={past.id}>
            <div className="memory-meta">
              <span className="memory-kind-pill">Past version</span>
              <time>{past.effectiveUntil ? `Updated ${niceDate(past.effectiveUntil)}` : niceDate(past.updatedAt)}</time>
            </div>
            <p>{past.content}</p>
            <div className="memory-footer"><div className="memory-actions">
              <button type="button" onClick={() => onForget(past)} disabled={disabled}><Trash2 size={14} /> Forget</button>
            </div></div>
          </article>)}
        </div>}
      </div>}
    </> : (
      <EmptyState icon={<BookOpen size={24} />} title="No saved memories yet."
        action={!connected ? <button className="button primary" onClick={onConnect}>Connect wallet</button> : undefined}>
        Share a preference, decision, or fact in chat and it will appear here to confirm, edit, or forget.
      </EmptyState>
    )}
  </section>;
}
