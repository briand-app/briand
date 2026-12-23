import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  Clock,
  EyeOff,
  LoaderCircle,
  MessageCircle,
  Moon,
  Pencil,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wallet,
} from 'lucide-react';
import type { Conversation, Memory } from '../api';
import type { BackgroundJob, BackgroundSchedule } from '@briand/shared/background-jobs';
import {
  detectSlotConflicts,
  isActiveMemory,
  resolveMemorySet,
  type MemoryDreamConfig,
  type MemoryDreamState,
} from '@briand/shared/memory';
import type { MemoryDreamActionRecord, MemoryDreamTrace } from '@briand/shared/traces';
import { backgroundApi } from '../background-client';
import { watchChanges } from '../change-stream';
import { browserData } from '../enbox-client';
import { EmptyState, PageHeader, PanelFallback, errorText, timeAgo } from '../shared/ui';

export type MemoryFilterTab = 'all' | 'decisions' | 'preferences' | 'review';

interface DreamOverviewResponse {
  schedule: BackgroundSchedule | null;
  config: MemoryDreamConfig;
  state: MemoryDreamState | null;
  activeJob: BackgroundJob | null;
  journals: MemoryDreamTrace[];
  backgroundConnected: boolean;
}

export interface MemoryPanelProps {
  memories: Memory[];
  conversations: Conversation[];
  connected: boolean;
  ownerDid?: string;
  loading?: boolean;
  busy: boolean;
  memoryBusy: boolean;
  focusedMemoryId?: string;
  focusedReviewId?: string;
  onSelectMemory?(memoryId?: string): void;
  onConnect: () => void;
  onConfirm: (memory: Memory) => void | Promise<void>;
  onEdit: (memory: Memory) => void;
  onHide: (memory: Memory) => void;
  onForget: (memory: Memory) => void;
  onOpenConversation: (conversationId: string) => void;
  onMemoriesChanged?: () => void;
}

function formatUpcomingTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.round((ts - Date.now()) / 60_000);
  if (diffMin <= 1) return 'soon';
  if (diffMin < 60) return `in ${diffMin}m`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `in ${diffHr}h`;
  return `in ${Math.round(diffHr / 24)}d`;
}

function actionLabel(type: MemoryDreamActionRecord['type']): string {
  switch (type) {
    case 'added':
      return 'Added';
    case 'merged':
      return 'Merged';
    case 'reconciled':
      return 'Updated';
    case 'archived':
      return 'Archived';
    case 'enriched':
      return 'Indexed';
    case 'flagged_conflict':
      return 'Conflict';
    case 'staged_review':
      return 'Needs review';
  }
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
    memory.originClass === 'agent' || memory.originClass === 'external' || prov?.workloadKind === 'connector';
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
  ownerDid,
  loading = false,
  busy,
  memoryBusy,
  focusedMemoryId,
  focusedReviewId,
  onSelectMemory,
  onConnect,
  onConfirm,
  onEdit,
  onHide,
  onForget,
  onOpenConversation,
  onMemoriesChanged,
}: MemoryPanelProps) {
  const [filter, setFilter] = useState<MemoryFilterTab>('all');
  const [query, setQuery] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [dream, setDream] = useState<DreamOverviewResponse | null>(null);
  const [dreamBusy, setDreamBusy] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState('');
  const [dreamError, setDreamError] = useState('');
  const [showJournal, setShowJournal] = useState(false);

  const mountedRef = useRef(true);
  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;
  const dreamGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dreamGenRef.current++;
    };
  }, []);

  useEffect(() => {
    dreamGenRef.current++;
    setConfirmError('');
    setDreamError('');
    setDream(null);
    setDreamBusy(false);
    setRestoringId(null);
  }, [ownerDid]);

  const handleConfirm = async (memory: Memory) => {
    const expected = ownerDid;
    setConfirmError('');
    try {
      await onConfirm(memory);
    } catch (err) {
      if (mountedRef.current && ownerRef.current === expected) {
        setConfirmError(errorText(err));
      }
    }
  };

  const loadDream = useCallback(async () => {
    const gen = ++dreamGenRef.current;
    if (!connected || !ownerDid) {
      setDream(null);
      setDreamError('');
      return;
    }
    const expected = ownerDid;
    try {
      const overview = await backgroundApi<DreamOverviewResponse>('/memory/dream');
      if (
        !mountedRef.current ||
        dreamGenRef.current !== gen ||
        ownerRef.current !== expected ||
        browserData.getSnapshot().did !== expected
      ) {
        return;
      }
      setDream(overview);
      setDreamError('');
    } catch {
      /* Gateway background session may not be active yet. */
    }
  }, [connected, ownerDid]);

  useEffect(() => {
    void loadDream();
  }, [loadDream]);

  useEffect(() => {
    if (!connected || !ownerDid) return undefined;
    return watchChanges(ownerDid, 'jobs', () => {
      void loadDream();
      if (dream?.activeJob) onMemoriesChanged?.();
    });
  }, [connected, ownerDid, loadDream, dream?.activeJob, onMemoriesChanged]);

  async function handleRunDreamNow() {
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
    setDreamBusy(true);
    setDreamError('');
    try {
      const { job } = await backgroundApi<{ job: BackgroundJob }>('/memory/dream/run', {
        method: 'POST',
        body: JSON.stringify({ requestId: `manual-${Date.now()}` }),
      });
      if (!isSameOwner()) return;
      setDream(prev => (prev ? { ...prev, activeJob: job } : prev));
    } catch (err) {
      if (isSameOwner()) setDreamError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setDreamBusy(false);
    }
  }

  async function handleRestoreMemory(memoryId: string) {
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
    setRestoringId(memoryId);
    setDreamError('');
    try {
      await backgroundApi('/memory/dream/restore', {
        method: 'POST',
        body: JSON.stringify({ memoryId }),
      });
      if (!isSameOwner()) return;
      onMemoriesChanged?.();
      void loadDream();
    } catch (err) {
      if (isSameOwner()) setDreamError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setRestoringId(null);
    }
  }

  const normalized = useMemo(() => resolveMemorySet(memories), [memories]);
  const activeMemories = useMemo(() => normalized.filter(isActiveMemory), [normalized]);
  const supersededMemories = useMemo(() => normalized.filter(item => item.status === 'superseded'), [normalized]);
  const unreviewedCount = useMemo(
    () => activeMemories.filter(item => item.status === 'unreviewed').length,
    [activeMemories],
  );
  const targetMemoryId = focusedReviewId || focusedMemoryId;
  const targetActive = useMemo(
    () => (targetMemoryId ? activeMemories.find(item => item.id === targetMemoryId) : undefined),
    [activeMemories, targetMemoryId],
  );
  const targetSuperseded = useMemo(
    () => (targetMemoryId && !targetActive ? supersededMemories.find(item => item.id === targetMemoryId) : undefined),
    [supersededMemories, targetActive, targetMemoryId],
  );
  const replacementMemory = useMemo(() => {
    if (!targetSuperseded) return undefined;
    if (targetSuperseded.supersededById) {
      const direct = activeMemories.find(item => item.id === targetSuperseded.supersededById);
      if (direct) return direct;
    }
    return targetSuperseded.slotKey
      ? activeMemories.find(item => item.slotKey === targetSuperseded.slotKey)
      : undefined;
  }, [activeMemories, targetSuperseded]);
  const targetUnavailable = Boolean(connected && !loading && targetMemoryId && !targetActive && !targetSuperseded);

  // Ensure a cited memory is visible in the current filter / history section, then scroll and move focus to it.
  useEffect(() => {
    if (!connected || loading || !targetMemoryId) return;
    if (targetActive) {
      if (query) setQuery('');
      if (focusedReviewId && targetActive.status === 'unreviewed') {
        if (filter !== 'all' && filter !== 'review') setFilter('review');
      } else if (filter !== 'all') {
        setFilter('all');
      }
    } else if (targetSuperseded) {
      if (!showHistory) setShowHistory(true);
    }
  }, [connected, loading, targetMemoryId, targetActive, targetSuperseded, focusedReviewId]);

  useEffect(() => {
    if (!connected || loading || !targetMemoryId) return;
    if (!targetActive && !targetSuperseded) return;
    const frame = window.requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`[data-memory-id="${CSS.escape(targetMemoryId)}"]`);
      if (node) {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        node.focus({ preventScroll: false });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [connected, loading, targetMemoryId, targetActive?.id, targetSuperseded?.id, showHistory, filter]);
  const conflictSlots = useMemo(
    () =>
      new Set(detectSlotConflicts(normalized, undefined, { alreadyResolved: true }).map(conflict => conflict.slotKey)),
    [normalized],
  );
  const conversationTitles = useMemo(() => new Map(conversations.map(conv => [conv.id, conv.title])), [conversations]);

  const term = query.trim().toLowerCase();
  const filteredActive = useMemo(
    () =>
      activeMemories
        .filter(item => {
          if (filter === 'decisions') return item.kind === 'decision' || item.kind === 'constraint';
          if (filter === 'preferences') return item.kind === 'preference' || item.category === 'preference';
          if (filter === 'review') return item.status === 'unreviewed';
          return true;
        })
        .filter(item => !term || item.content.toLowerCase().includes(term))
        // Items waiting for a decision come first so they are not lost below the fold.
        .sort((a, b) => Number(b.status === 'unreviewed') - Number(a.status === 'unreviewed')),
    [activeMemories, filter, term],
  );

  const disabled = memoryBusy || busy;
  const filters = [
    ['all', 'All'],
    ['review', unreviewedCount > 0 ? `Needs review (${unreviewedCount})` : 'Needs review'],
    ['decisions', 'Decisions & Rules'],
    ['preferences', 'Preferences'],
  ] as const;

  return (
    <section className="page narrow" aria-label="Your memory">
      <PageHeader
        title="Your memory"
        description="Preferences, decisions, and facts Briand remembers across your chats and tools — stored in your Enbox Node."
      />

      {!connected && !activeMemories.length ? (
        <EmptyState
          icon={<Wallet size={24} />}
          title="Connect your wallet to see your memory"
          action={
            <button className="button primary" onClick={onConnect}>
              Connect wallet
            </button>
          }
        >
          Your memories are stored in your Enbox Node and accessible only to Briand and tools you approve.
        </EmptyState>
      ) : loading && !activeMemories.length && !supersededMemories.length ? (
        <PanelFallback label="Loading your memories…" />
      ) : activeMemories.length > 0 || supersededMemories.length > 0 || Boolean(dream) ? (
        <>
          {connected &&
            dream &&
            (() => {
              const running = Boolean(dream.activeJob && ['queued', 'running'].includes(dream.activeJob.status));
              const lastRun = dream.state?.lastDreamAt ?? dream.journals[0]?.createdAt;
              const nextRun = dream.schedule?.enabled ? dream.schedule.nextRunAt : undefined;
              return (
                <div className="dream-strip" data-testid="memory-dream-strip">
                  <div className="dream-strip-main">
                    <div className="dream-strip-copy">
                      <span className="dream-strip-title">
                        <Moon size={14} aria-hidden="true" />
                        <strong>Memory consolidation</strong>
                        {running && (
                          <span className="pill muted">
                            <LoaderCircle size={11} className="spin" /> Running
                          </span>
                        )}
                        {!running && !dream.config.enabled && <span className="pill muted">Paused</span>}
                      </span>
                      <span className="dream-strip-meta">
                        {lastRun ? `Last consolidated ${timeAgo(lastRun)}` : `Every ${dream.config.intervalHours}h`}
                        {nextRun ? ` · Next ${formatUpcomingTime(nextRun)}` : ''}
                        {dream.state?.lastSummary ? ` · ${dream.state.lastSummary}` : ''}
                      </span>
                    </div>
                    <div className="dream-strip-actions">
                      {dream.journals.length > 0 && (
                        <button
                          type="button"
                          className="button secondary small"
                          aria-expanded={showJournal}
                          onClick={() => setShowJournal(prev => !prev)}
                        >
                          <Sparkles size={13} /> Dream journal ({dream.journals.length})
                          <ChevronDown size={13} className={showJournal ? 'rotated' : ''} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={dreamBusy || running}
                        onClick={() => void handleRunDreamNow()}
                      >
                        {dreamBusy || running ? <LoaderCircle size={13} className="spin" /> : <Moon size={13} />}
                        {running ? 'Consolidating…' : 'Run now'}
                      </button>
                    </div>
                  </div>
                  {dreamError && (
                    <p className="inline-error" role="alert">
                      {dreamError}
                    </p>
                  )}
                  {showJournal && dream.journals.length > 0 && (
                    <div className="dream-journal" aria-label="Dream journal">
                      {dream.journals.slice(0, 6).map(entry => (
                        <article className="dream-entry" key={entry.traceId}>
                          <div className="dream-entry-head">
                            <strong>{entry.summary}</strong>
                            <time>{timeAgo(entry.createdAt)}</time>
                          </div>
                          <p className="dream-entry-stats">
                            {entry.conversationsScanned} chat{entry.conversationsScanned === 1 ? '' : 's'} ·{' '}
                            {entry.memoriesScanned} memor{entry.memoriesScanned === 1 ? 'y' : 'ies'}
                            {entry.recordsScanned > 0 ? ` · ${entry.recordsScanned} records` : ''}
                          </p>
                          {entry.actions.length > 0 && (
                            <ul className="dream-action-list">
                              {entry.actions.slice(0, 10).map((action, idx) => {
                                const restorableId =
                                  action.applied && action.type === 'archived' && action.memoryId
                                    ? action.memoryId
                                    : action.applied &&
                                        (action.type === 'merged' || action.type === 'reconciled') &&
                                        action.supersededMemoryIds?.[0]
                                      ? action.supersededMemoryIds[0]
                                      : undefined;
                                return (
                                  <li className="dream-action-row" key={`${entry.traceId}-${idx}`}>
                                    <span className={`dream-badge dream-badge-${action.type}`}>
                                      {actionLabel(action.type)}
                                    </span>
                                    <div className="dream-action-body">
                                      {action.previousContent &&
                                      action.content &&
                                      action.previousContent !== action.content ? (
                                        <span className="dream-diff">
                                          <s>{action.previousContent}</s> → {action.content}
                                        </span>
                                      ) : (
                                        <span>{action.content ?? action.previousContent ?? action.reason}</span>
                                      )}
                                      <small>{action.reason}</small>
                                    </div>
                                    {restorableId && (
                                      <button
                                        type="button"
                                        className="button secondary small"
                                        disabled={restoringId === restorableId}
                                        onClick={() => void handleRestoreMemory(restorableId)}
                                      >
                                        {restoringId === restorableId ? (
                                          <LoaderCircle size={12} className="spin" />
                                        ) : (
                                          <RotateCcw size={12} />
                                        )}{' '}
                                        Restore
                                      </button>
                                    )}
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

          <div className="memory-toolbar">
            <label className="memory-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label="Search memories"
                placeholder="Search memories"
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
            </label>
            <div className="chip-row" role="tablist" aria-label="Filter memories">
              {filters.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={filter === id}
                  className="chip"
                  onClick={() => setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {confirmError && (
            <p className="inline-error" role="alert" data-testid="memory-confirm-error">
              {confirmError}
            </p>
          )}
          {targetUnavailable && (
            <div className="inline-warning" role="status" data-testid="citation-unavailable">
              <strong>This cited memory is no longer available.</strong>
              <p className="field-hint">
                It may have been forgotten, hidden, or belongs to a different wallet account.
              </p>
            </div>
          )}
          {targetSuperseded && (
            <div className="inline-warning" role="status" data-testid="citation-revision-changed">
              <strong>This cited memory was updated to a newer version.</strong>
              {replacementMemory && (
                <button type="button" className="text-button" onClick={() => onSelectMemory?.(replacementMemory.id)}>
                  Jump to current version
                </button>
              )}
            </div>
          )}

          {filteredActive.length > 0 ? (
            <div className="memory-list">
              {filteredActive.map(memory => {
                const sourceConvId =
                  memory.sourceConversationId || memory.evidence?.find(ev => ev.conversationId)?.conversationId;
                const sourceTitle = sourceConvId
                  ? conversationTitles.get(sourceConvId) || 'Original conversation'
                  : undefined;
                const extBadge = connectorBadge(memory);
                const hasConflict = !!memory.slotKey && conflictSlots.has(memory.slotKey);
                const unreviewed = memory.status === 'unreviewed';
                const cited = memory.id === targetMemoryId;
                return (
                  <article
                    className={`memory-card ${unreviewed ? 'needs-review' : ''}${cited ? ' is-cited' : ''}`}
                    key={memory.id}
                    data-memory-id={memory.id}
                    data-cited={cited ? 'true' : undefined}
                    tabIndex={cited ? -1 : undefined}
                  >
                    <div className="memory-meta">
                      <span className="memory-kind-pill">{kindLabel(memory.kind, memory.category)}</span>
                      <span className={`memory-status-badge ${unreviewed ? 'needs-review' : 'confirmed'}`}>
                        {unreviewed ? 'Needs quick check' : 'Confirmed'}
                      </span>
                      {extBadge && (
                        <span className={`memory-provenance-badge ${extBadge.verified ? 'verified' : 'unverified'}`}>
                          {extBadge.verified ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />}
                          {extBadge.label}
                        </span>
                      )}
                      <time>{niceDate(memory.updatedAt)}</time>
                    </div>
                    {hasConflict && (
                      <div className="memory-conflict-note" role="status">
                        Two active notes cover this topic — confirm the one to keep or hide the other.
                      </div>
                    )}
                    <p>{memory.content}</p>
                    <div className="memory-footer">
                      {sourceConvId && sourceTitle && (
                        <button
                          type="button"
                          className="memory-source-link"
                          onClick={() => onOpenConversation(sourceConvId)}
                        >
                          <MessageCircle size={13} />
                          <span>From: {sourceTitle}</span>
                        </button>
                      )}
                      <div className="memory-actions">
                        {unreviewed && (
                          <button
                            type="button"
                            className="memory-confirm-btn"
                            onClick={() => void handleConfirm(memory)}
                            disabled={disabled}
                          >
                            <Check size={14} /> Confirm
                          </button>
                        )}
                        <button type="button" onClick={() => onEdit(memory)} disabled={disabled}>
                          <Pencil size={14} /> Edit
                        </button>
                        <button type="button" onClick={() => onHide(memory)} disabled={disabled}>
                          <EyeOff size={14} /> Hide
                        </button>
                        <button type="button" onClick={() => onForget(memory)} disabled={disabled}>
                          <Trash2 size={14} /> Forget
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <EmptyState
              title={term ? 'No memories match your search' : 'Nothing in this filter right now'}
              action={
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => {
                    setFilter('all');
                    setQuery('');
                  }}
                >
                  Show all memories
                </button>
              }
            />
          )}

          {supersededMemories.length > 0 && (
            <div className="memory-history-section">
              <button
                type="button"
                className="memory-history-toggle"
                aria-expanded={showHistory}
                onClick={() => setShowHistory(prev => !prev)}
              >
                <Clock size={14} />
                <span>{showHistory ? 'Hide past changes' : `Show past changes (${supersededMemories.length})`}</span>
              </button>
              {showHistory && (
                <div className="memory-history-list" aria-label="Past versions">
                  {supersededMemories.map(past => {
                    const cited = past.id === targetMemoryId;
                    return (
                      <article
                        className={`memory-card memory-card-past${cited ? ' is-cited' : ''}`}
                        key={past.id}
                        data-memory-id={past.id}
                        data-cited={cited ? 'true' : undefined}
                        tabIndex={cited ? -1 : undefined}
                      >
                        <div className="memory-meta">
                          <span className="memory-kind-pill">
                            {past.archiveReason === 'expired'
                              ? 'Archived · Expired'
                              : past.archiveReason === 'merged'
                                ? 'Archived · Merged'
                                : past.archiveReason === 'reconciled'
                                  ? 'Updated'
                                  : 'Past version'}
                          </span>
                          <time>
                            {past.effectiveUntil
                              ? `Updated ${niceDate(past.effectiveUntil)}`
                              : niceDate(past.updatedAt)}
                          </time>
                        </div>
                        <p>{past.content}</p>
                        <div className="memory-footer">
                          <div className="memory-actions">
                            {connected && ownerDid && (
                              <button
                                type="button"
                                onClick={() => void handleRestoreMemory(past.id)}
                                disabled={disabled || restoringId === past.id}
                              >
                                {restoringId === past.id ? (
                                  <LoaderCircle size={13} className="spin" />
                                ) : (
                                  <RotateCcw size={14} />
                                )}{' '}
                                Restore
                              </button>
                            )}
                            <button type="button" onClick={() => onForget(past)} disabled={disabled}>
                              <Trash2 size={14} /> Forget
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <EmptyState
          icon={<BookOpen size={24} />}
          title="No saved memories yet."
          action={
            !connected ? (
              <button className="button primary" onClick={onConnect}>
                Connect wallet
              </button>
            ) : undefined
          }
        >
          Share a preference, decision, or fact in chat and it will appear here to confirm, edit, or forget.
        </EmptyState>
      )}
    </section>
  );
}
