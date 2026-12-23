import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Database,
  ExternalLink,
  LoaderCircle,
  MessageCircle,
  Pencil,
  RotateCcw,
  Share2,
  Sparkles,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  formatReasoningDetails,
  type AnyTraceRecord,
  type AppBuildTrace,
  type AppPublishTrace,
  type AssistantTurnTrace,
  type CaptureTrace,
  type MemoryExtractTrace,
  type TraceReferencedRecord,
} from '@briand/shared/traces';
import type { PersonalApp } from '@briand/shared/personal-apps';
import type { Activity, Memory, Run } from '../api';
import AppLiveFrame from '../apps/AppLiveFrame';
import { errorText } from '../error-text';
import type { ActiveAppPane } from '../shell/types';
import './chat-workspace.css';

export type { ActiveAppPane };

const SPLIT_PANE_WIDTH_KEY = 'briand:split-pane-width';
const MIN_SPLIT_WIDTH = 360;
const DEFAULT_SPLIT_WIDTH = 540;

function readInitialSplitWidth(): number {
  try {
    const raw = Number(sessionStorage.getItem(SPLIT_PANE_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= MIN_SPLIT_WIDTH) {
      return Math.min(raw, Math.round(window.innerWidth * 0.72));
    }
  } catch {
    /* ignore */
  }
  return Math.max(MIN_SPLIT_WIDTH, Math.min(DEFAULT_SPLIT_WIDTH, Math.round(window.innerWidth * 0.48)));
}

type InspectableTrace = (Run | AnyTraceRecord) & { id?: string; traceId?: string };

const clock = (date: string) => new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const kindLabels: Record<string, string> = {
  'assistant.turn': 'Assistant turn',
  'apps.build': 'App build',
  'apps.publish': 'App publish',
  'capture.records': 'Record capture',
  'memory.extract': 'Memory extraction',
};

const matchReasonLabels: Record<string, string> = {
  lexical: 'Direct match',
  semantic: 'Semantic',
  entity: 'Entity link',
  core: 'Core',
};

const recordActionLabels: Record<TraceReferencedRecord['action'], string> = {
  read: 'Read',
  saved: 'Saved',
  updated: 'Updated',
  deleted: 'Deleted',
  duplicate: 'Already saved',
};

function fmtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return `${(ms / 1000).toFixed(1)}s`;
}

function renderPolicySection(policy: AssistantTurnTrace['policy']) {
  if (!policy?.decisions?.length && !policy?.blocked) return null;
  return (
    <details className="reasoning">
      <summary>
        Safety policy ({policy.model}
        {policy.blocked ? ' · blocked' : ''})
      </summary>
      <div className="trace-sublist">
        {policy.decisions.map((decision, idx) => (
          <div key={idx} className="trace-subrow">
            <span>{decision.stage}</span>
            <span>
              {decision.allowed ? 'allowed' : 'blocked'}
              {decision.categories.length ? ` (${decision.categories.join(', ')})` : ''} · {decision.durationMs}ms
            </span>
          </div>
        ))}
      </div>
    </details>
  );
}

interface ProvenanceCallbacks {
  memories?: Memory[];
  onCorrectMemory?: (memoryId: string, newContent: string) => Promise<void> | void;
  onForgetMemory?: (memory: Memory) => void;
  onOpenConversation?: (conversationId: string) => void;
  onOpenModule?: (moduleUri: string) => void;
  onUndoReceipt?: (
    operationId: string,
    context?: { module?: string; action?: TraceReferencedRecord['action'] },
  ) => Promise<void> | void;
}

function AssistantTurnDetails({ trace, provenance }: { trace: AssistantTurnTrace; provenance: ProvenanceCallbacks }) {
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [undoingOpId, setUndoingOpId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const reasoning = formatReasoningDetails(trace.reasoningDetails) ?? '';
  const rounds = trace.rounds ?? [];
  const passes = trace.passes ?? [];
  const toolRuns = trace.toolRuns ?? [];
  const memoryMap = new Map((provenance.memories ?? []).map(m => [m.id, m]));
  const referenced = trace.referencedRecords ?? [];
  const steerings = trace.steerings ?? [];
  return (
    <>
      {actionError && (
        <p className="inline-error" role="alert">
          {actionError}
        </p>
      )}
      {trace.error && (
        <div className="trace-error-box" role="status">
          <strong>{trace.error.code || 'Turn error'}</strong>
          <span>{trace.error.message}</span>
          {trace.error.at && <small>{trace.error.at}</small>}
        </div>
      )}
      {trace.plan && trace.plan.steps.length > 0 && (
        <details className="reasoning" open={trace.plan.status === 'approved'}>
          <summary>Execution plan ({trace.plan.status})</summary>
          <div className="trace-sublist">
            {trace.plan.steps.map(step => (
              <div key={step.id} className="trace-subrow">
                <span>
                  {step.enabled ? '✓' : '−'} {step.title}
                </span>
                <small>{step.enabled ? 'Run' : 'Skipped'}</small>
              </div>
            ))}
            {trace.plan.userNote && <small className="provenance-meta">Note: {trace.plan.userNote}</small>}
          </div>
        </details>
      )}
      {steerings.length > 0 && (
        <details className="reasoning" open>
          <summary>Steering applied ({steerings.length})</summary>
          <div className="trace-sublist">
            {steerings.map(note => (
              <div key={note.id} className="trace-subrow">
                <span>{note.text}</span>
                <small>{note.appliedAt ? clock(note.appliedAt) : 'Queued'}</small>
              </div>
            ))}
          </div>
        </details>
      )}
      {trace.recalledMemories && trace.recalledMemories.length > 0 && (
        <details className="reasoning" open>
          <summary>Memories used ({trace.recalledMemories.length})</summary>
          <div className="provenance-list">
            {trace.recalledMemories.map(mem => {
              const liveMemory = memoryMap.get(mem.id);
              const isEditing = editingMemoryId === mem.id;
              const originDate = mem.updatedAt ? new Date(mem.updatedAt).toLocaleDateString() : undefined;
              const sourceConvId = mem.source?.conversationId ?? liveMemory?.sourceConversationId;
              return (
                <div key={mem.id} className="provenance-card">
                  <div className="provenance-card-head">
                    <span className="provenance-badges">
                      <span className="pill muted">{mem.kind || 'memory'}</span>
                      {mem.matchReason && (
                        <span className="pill muted">{matchReasonLabels[mem.matchReason] ?? mem.matchReason}</span>
                      )}
                    </span>
                    {originDate && <small className="provenance-meta">{originDate}</small>}
                  </div>
                  {isEditing ? (
                    <div className="provenance-edit">
                      <textarea
                        aria-label="Correct memory"
                        rows={2}
                        value={editDraft}
                        onChange={event => setEditDraft(event.target.value)}
                      />
                      <div className="provenance-actions">
                        <button
                          type="button"
                          className="button primary small"
                          disabled={savingId === mem.id || !editDraft.trim()}
                          onClick={() => {
                            if (!provenance.onCorrectMemory) return;
                            setSavingId(mem.id);
                            setActionError('');
                            void Promise.resolve(provenance.onCorrectMemory(mem.id, editDraft.trim()))
                              .then(() => {
                                setEditingMemoryId(null);
                              })
                              .catch(err => {
                                setActionError(errorText(err));
                              })
                              .finally(() => {
                                setSavingId(null);
                              });
                          }}
                        >
                          {savingId === mem.id ? <LoaderCircle size={12} className="spin" /> : <Check size={12} />}
                          Save
                        </button>
                        <button type="button" className="text-button" onClick={() => setEditingMemoryId(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="provenance-text">{liveMemory?.content ?? mem.content}</p>
                  )}
                  <div className="provenance-actions">
                    {sourceConvId && provenance.onOpenConversation && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => provenance.onOpenConversation!(sourceConvId)}
                      >
                        <MessageCircle size={12} /> Source chat
                      </button>
                    )}
                    {!isEditing && liveMemory && provenance.onCorrectMemory && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => {
                          setEditingMemoryId(mem.id);
                          setEditDraft(liveMemory.content);
                        }}
                      >
                        <Pencil size={12} /> Correct
                      </button>
                    )}
                    {liveMemory && provenance.onForgetMemory && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => provenance.onForgetMemory!(liveMemory)}
                      >
                        <Trash2 size={12} /> Forget
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </details>
      )}
      {referenced.length > 0 && (
        <details className="reasoning" open>
          <summary>
            <Database size={13} aria-hidden="true" /> Records used &amp; saved ({referenced.length})
          </summary>
          <div className="provenance-list">
            {referenced.map(rec => (
              <div key={`${rec.module}:${rec.path}:${rec.recordId}`} className="provenance-card">
                <div className="provenance-card-head">
                  <span className="provenance-badges">
                    <span className="pill muted">{rec.moduleLabel || 'Collection'}</span>
                    <span className="pill muted">{recordActionLabels[rec.action]}</span>
                  </span>
                </div>
                <p className="provenance-text">{rec.title || rec.recordId.slice(0, 18)}</p>
                <div className="provenance-actions">
                  {provenance.onOpenModule && (
                    <button type="button" className="text-button" onClick={() => provenance.onOpenModule!(rec.module)}>
                      <ExternalLink size={12} /> Open in Data
                    </button>
                  )}
                  {rec.operationId &&
                    rec.action !== 'read' &&
                    rec.action !== 'duplicate' &&
                    provenance.onUndoReceipt && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={undoingOpId === rec.operationId}
                        onClick={() => {
                          setUndoingOpId(rec.operationId!);
                          setActionError('');
                          void Promise.resolve(
                            provenance.onUndoReceipt!(rec.operationId!, { module: rec.module, action: rec.action }),
                          )
                            .catch(err => {
                              setActionError(errorText(err));
                            })
                            .finally(() => setUndoingOpId(null));
                        }}
                      >
                        {undoingOpId === rec.operationId ? (
                          <LoaderCircle size={12} className="spin" />
                        ) : (
                          <RotateCcw size={12} />
                        )}
                        {rec.action === 'deleted' ? 'Restore' : 'Undo'}
                      </button>
                    )}
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
      {passes.length > 1 && (
        <details className="reasoning">
          <summary>Execution passes ({passes.length})</summary>
          <div className="trace-sublist">
            {passes.map(pass => (
              <div key={pass.pass} className="trace-subrow">
                <strong>
                  Pass {pass.pass} · {pass.status}
                  {pass.waitCode ? ` (${pass.waitCode})` : ''}
                </strong>
                <span>
                  {fmtDuration(pass.durationMs)}
                  {pass.rounds ? ` · ${pass.rounds.length} rounds` : ''}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
      {rounds.length > 0 && (
        <details className="reasoning">
          <summary>Inference rounds ({rounds.length})</summary>
          <div className="trace-sublist">
            {rounds.map(round => {
              const roundReason = formatReasoningDetails(round.reasoningDetails) ?? '';
              return (
                <div key={round.round} className="trace-round">
                  <div className="trace-subrow">
                    <strong>
                      Round {round.round + 1} · {round.phase}
                    </strong>
                    <span>
                      {fmtDuration(round.durationMs)} · {round.usage?.totalTokens ?? 0} tok · {round.finishReason}
                    </span>
                  </div>
                  {roundReason && <pre className="trace-pre">{roundReason}</pre>}
                  {round.toolRuns.map(tool => (
                    <div key={tool.id} className="trace-tool-item">
                      <code>{tool.name}</code> · <span>{tool.status}</span>
                      {tool.durationMs !== undefined ? ` (${tool.durationMs}ms)` : ''}
                      {tool.error && <div className="inline-error">{tool.error}</div>}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </details>
      )}
      {!rounds.length && toolRuns.length > 0 && (
        <details className="reasoning">
          <summary>Tool runs ({toolRuns.length})</summary>
          <div className="trace-sublist">
            {toolRuns.map(tool => (
              <div key={tool.id} className="trace-tool-item">
                <code>{tool.name}</code> · <span>{tool.status}</span>
                {tool.error && <div className="inline-error">{tool.error}</div>}
              </div>
            ))}
          </div>
        </details>
      )}
      {trace.subagents?.map(agent => (
        <div key={agent.id} className="run-agent">
          <strong>
            {agent.role} · {agent.status}
          </strong>
          <p>{agent.content || agent.task}</p>
        </div>
      ))}
      {reasoning && (
        <details className="reasoning">
          <summary>Thinking trace</summary>
          <p>{reasoning}</p>
        </details>
      )}
      {trace.systemPrompt && (
        <details className="reasoning">
          <summary>System prompt ({trace.systemPrompt.length.toLocaleString()} chars)</summary>
          <pre className="trace-pre">{trace.systemPrompt}</pre>
        </details>
      )}
      {renderPolicySection(trace.policy)}
    </>
  );
}

function AppBuildDetails({ trace }: { trace: AppBuildTrace }) {
  return (
    <>
      {trace.question && (
        <div className="trace-note">
          <strong>Question:</strong> {trace.question}
        </div>
      )}
      {trace.error && (
        <div className="trace-error-box">
          <strong>{trace.error.code || 'Build error'}</strong>
          <span>{trace.error.message}</span>
        </div>
      )}
      {trace.planningAttempts?.length > 0 && (
        <details className="reasoning">
          <summary>Planning attempts ({trace.planningAttempts.length})</summary>
          <div className="trace-sublist">
            {trace.planningAttempts.map(attempt => {
              const reason = formatReasoningDetails(attempt.reasoningDetails) ?? '';
              return (
                <div key={attempt.attempt} className="trace-round">
                  <div className="trace-subrow">
                    <strong>
                      Attempt {attempt.attempt} · {attempt.outcome}
                    </strong>
                    <span>
                      {attempt.model} · {fmtDuration(attempt.durationMs)}
                    </span>
                  </div>
                  {attempt.diagnostics && <p className="inline-error">{attempt.diagnostics}</p>}
                  {reason && <pre className="trace-pre">{reason}</pre>}
                </div>
              );
            })}
          </div>
        </details>
      )}
      {trace.codeAttempts?.length > 0 && (
        <details className="reasoning">
          <summary>Code generation attempts ({trace.codeAttempts.length})</summary>
          <div className="trace-sublist">
            {trace.codeAttempts.map(attempt => {
              const reason = formatReasoningDetails(attempt.reasoningDetails) ?? '';
              return (
                <div key={attempt.attempt} className="trace-round">
                  <div className="trace-subrow">
                    <strong>
                      Attempt {attempt.attempt} · {attempt.kind}
                    </strong>
                    <span>
                      {attempt.model} ·{' '}
                      {attempt.buildCheck
                        ? attempt.buildCheck.ok
                          ? 'valid build'
                          : attempt.buildCheck.code || 'failed'
                        : 'pending'}
                    </span>
                  </div>
                  {attempt.buildCheck?.diagnostics && <pre className="trace-pre">{attempt.buildCheck.diagnostics}</pre>}
                  {reason && <pre className="trace-pre">{reason}</pre>}
                </div>
              );
            })}
          </div>
        </details>
      )}
    </>
  );
}

/** Side panel beside a conversation: live interactive micro-app preview, provenance, and trace details. */
export default function ResponseDetails({
  runs,
  activities,
  focusedTraceId,
  memories,
  activeApp,
  onClearApp,
  onEditApp,
  onCorrectMemory,
  onForgetMemory,
  onOpenConversation,
  onOpenModule,
  onUndoReceipt,
  onShareFeedback,
  onClose,
}: {
  runs: InspectableTrace[];
  activities: Activity[];
  focusedTraceId?: string;
  activeApp?: ActiveAppPane;
  onClearApp?: () => void;
  onEditApp?: (app: PersonalApp, buildJobId?: string) => void;
  onShareFeedback?: () => void;
  onClose(): void;
} & ProvenanceCallbacks) {
  const provenance: ProvenanceCallbacks = {
    memories,
    onCorrectMemory,
    onForgetMemory,
    onOpenConversation,
    onOpenModule,
    onUndoReceipt,
  };
  const [paneTab, setPaneTab] = useState<'app' | 'details'>(() => (activeApp ? 'app' : 'details'));
  const [splitWidth, setSplitWidth] = useState<number>(readInitialSplitWidth);
  const [dragging, setDragging] = useState(false);
  const prevAppKeyRef = useRef<string | undefined>(activeApp ? `${activeApp.appId}:${activeApp.versionId}` : undefined);
  const prevFocusRef = useRef<string | undefined>(focusedTraceId);
  const cleanupResizeRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      cleanupResizeRef.current?.();
      cleanupResizeRef.current = null;
    },
    [],
  );

  useEffect(() => {
    const appKey = activeApp ? `${activeApp.appId}:${activeApp.versionId}` : undefined;
    if (appKey && appKey !== prevAppKeyRef.current) {
      setPaneTab('app');
    } else if (!appKey) {
      setPaneTab('details');
    }
    prevAppKeyRef.current = appKey;
  }, [activeApp?.appId, activeApp?.versionId]);

  useEffect(() => {
    if (focusedTraceId && focusedTraceId !== prevFocusRef.current) {
      setPaneTab('details');
    }
    prevFocusRef.current = focusedTraceId;
  }, [focusedTraceId]);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    cleanupResizeRef.current?.();
    const startX = event.clientX;
    const startWidth = splitWidth;
    setDragging(true);
    const onMove = (moveEvent: PointerEvent) => {
      const maxWidth = Math.max(MIN_SPLIT_WIDTH, Math.round(window.innerWidth * 0.72));
      const next = Math.max(MIN_SPLIT_WIDTH, Math.min(maxWidth, startWidth + (startX - moveEvent.clientX)));
      setSplitWidth(next);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (cleanupResizeRef.current === cleanup) cleanupResizeRef.current = null;
      setDragging(false);
    };
    const onUp = (upEvent: PointerEvent) => {
      cleanup();
      const maxWidth = Math.max(MIN_SPLIT_WIDTH, Math.round(window.innerWidth * 0.72));
      const finalWidth = Math.max(MIN_SPLIT_WIDTH, Math.min(maxWidth, startWidth + (startX - upEvent.clientX)));
      try {
        sessionStorage.setItem(SPLIT_PANE_WIDTH_KEY, String(finalWidth));
      } catch {
        /* ignore */
      }
    };
    const onCancel = () => {
      cleanup();
    };
    cleanupResizeRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  const versionIsPublished = Boolean(
    activeApp?.publishedUrl && activeApp.publishedVersion && activeApp.publishedVersion === activeApp.versionId,
  );
  const showAppTab = Boolean(activeApp && paneTab === 'app');

  return (
    <aside
      className={`detail-panel${activeApp ? ' is-app-pane' : ''}${dragging ? ' is-resizing' : ''}`}
      style={activeApp ? ({ '--detail-panel-width': `${splitWidth}px` } as React.CSSProperties) : undefined}
      aria-label={showAppTab && activeApp ? `${activeApp.name} preview` : 'Response details'}
    >
      {activeApp && (
        <div
          className="detail-panel-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize side panel"
          onPointerDown={startResize}
        />
      )}
      <div className="panel-heading">
        {activeApp ? (
          <div className="panel-tabs" role="tablist" aria-label="Side panel view">
            <button
              type="button"
              role="tab"
              aria-selected={paneTab === 'app'}
              className={`panel-tab${paneTab === 'app' ? ' is-active' : ''}`}
              onClick={() => setPaneTab('app')}
            >
              <Sparkles size={14} aria-hidden="true" />
              <span>{activeApp.name}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={paneTab === 'details'}
              className={`panel-tab${paneTab === 'details' ? ' is-active' : ''}`}
              onClick={() => setPaneTab('details')}
            >
              <Zap size={14} aria-hidden="true" />
              <span>Details</span>
            </button>
          </div>
        ) : (
          <div>
            <Zap size={17} />
            <h2>Response details</h2>
          </div>
        )}
        <div className="panel-heading-actions">
          {!showAppTab && onShareFeedback && runs.length > 0 && (
            <button type="button" className="text-button" onClick={onShareFeedback}>
              <Share2 size={14} /> Share traces
            </button>
          )}
          <button
            className="icon-button"
            aria-label="Close panel"
            onClick={() => {
              onClearApp?.();
              onClose();
            }}
          >
            <X size={18} />
          </button>
        </div>
      </div>
      {activeApp && (
        <div className="panel-app-body" hidden={!showAppTab}>
          <AppLiveFrame
            appId={activeApp.appId}
            versionId={activeApp.versionId}
            appName={activeApp.name}
            publishedUrl={activeApp.publishedUrl}
            versionIsPublished={versionIsPublished}
            layout="split"
            dragging={dragging}
            onEdit={
              activeApp.editableApp && onEditApp
                ? () => onEditApp(activeApp.editableApp!, activeApp.buildJobId)
                : undefined
            }
          />
        </div>
      )}
      <div className="panel-body" hidden={showAppTab}>
        {activities.length > 0 && (
          <div className="activity-group">
            <h3>Current response</h3>
            {activities.map((activity, index) => (
              <div key={`${activity.id}-${index}`} className="activity-item">
                <span className="activity-node">
                  {activity.status === 'running' ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />}
                </span>
                <div>
                  <strong>{activity.label}</strong>
                  {activity.detail && <p>{activity.detail}</p>}
                  {activity.status && <small>{activity.status}</small>}
                </div>
              </div>
            ))}
          </div>
        )}
        {[...runs].reverse().map((run, idx) => {
          const kind = 'kind' in run && typeof run.kind === 'string' ? run.kind : 'assistant.turn';
          const key = run.id || run.traceId || `${kind}:${idx}`;
          const isFocused = Boolean(focusedTraceId && (run.traceId === focusedTraceId || run.id === focusedTraceId));
          const label = kindLabels[kind] || 'Trace';
          const usage = 'usage' in run ? run.usage : undefined;
          const model = 'model' in run ? run.model : undefined;
          return (
            <details className="run-card" key={key} open={isFocused || (idx === 0 && !focusedTraceId)}>
              <summary>
                <span>
                  <Zap size={15} />
                  <span>{label}</span>
                  {run.createdAt && <small className="trace-time">{clock(run.createdAt)}</small>}
                  {run.status && <small className={`trace-status status-${run.status}`}>{run.status}</small>}
                </span>
                <ChevronDown size={15} />
              </summary>
              <dl>
                {run.status && (
                  <div>
                    <dt>Status</dt>
                    <dd>{run.status}</dd>
                  </div>
                )}
                {run.durationMs !== undefined && (
                  <div>
                    <dt>Duration</dt>
                    <dd>{fmtDuration(run.durationMs)}</dd>
                  </div>
                )}
                {model && (
                  <div>
                    <dt>Model</dt>
                    <dd>{model}</dd>
                  </div>
                )}
                {usage && (
                  <div>
                    <dt>Tokens</dt>
                    <dd>
                      {(usage.totalTokens ?? 0).toLocaleString()} ({(usage.promptTokens ?? 0).toLocaleString()} in /{' '}
                      {(usage.completionTokens ?? 0).toLocaleString()} out)
                    </dd>
                  </div>
                )}
                {'recalledMemoryIds' in run && Array.isArray(run.recalledMemoryIds) && (
                  <div>
                    <dt>Memories used</dt>
                    <dd>{run.recalledMemoryIds.length}</dd>
                  </div>
                )}
                {'appId' in run && typeof run.appId === 'string' && (
                  <div>
                    <dt>App ID</dt>
                    <dd>{run.appId}</dd>
                  </div>
                )}
                {'versionId' in run && typeof run.versionId === 'string' && (
                  <div>
                    <dt>Version</dt>
                    <dd>{run.versionId}</dd>
                  </div>
                )}
                {'url' in run && typeof (run as AppPublishTrace).url === 'string' && (
                  <div>
                    <dt>Published URL</dt>
                    <dd>{(run as AppPublishTrace).url}</dd>
                  </div>
                )}
                {'extractedCount' in run && typeof (run as CaptureTrace).extractedCount === 'number' && (
                  <div>
                    <dt>Extracted</dt>
                    <dd>{(run as CaptureTrace).extractedCount}</dd>
                  </div>
                )}
              </dl>
              {kind === 'assistant.turn' && (
                <AssistantTurnDetails trace={run as AssistantTurnTrace} provenance={provenance} />
              )}
              {kind === 'apps.build' && <AppBuildDetails trace={run as AppBuildTrace} />}
              {(kind === 'capture.records' || kind === 'apps.publish' || kind === 'memory.extract') &&
                (() => {
                  const generic = run as CaptureTrace | AppPublishTrace | MemoryExtractTrace;
                  const reason =
                    'reasoningDetails' in generic ? (formatReasoningDetails(generic.reasoningDetails) ?? '') : '';
                  const rawOutput =
                    'rawOutput' in generic && typeof generic.rawOutput === 'string' ? generic.rawOutput : '';
                  const rejected =
                    'rejectedCandidates' in generic && Array.isArray(generic.rejectedCandidates)
                      ? generic.rejectedCandidates
                      : [];
                  return (
                    <>
                      {generic.error && (
                        <div className="trace-error-box">
                          <strong>{generic.error.code || 'Error'}</strong>
                          <span>{generic.error.message}</span>
                        </div>
                      )}
                      {rejected.length > 0 && (
                        <details className="reasoning">
                          <summary>Schema repair notes ({rejected.length})</summary>
                          <div className="trace-sublist">
                            {rejected.map((item, rIdx) => (
                              <div key={rIdx} className="trace-tool-item">
                                <code>{item.path || item.module || 'record'}</code>: {item.reason}
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                      {reason && (
                        <details className="reasoning">
                          <summary>Thinking trace</summary>
                          <p>{reason}</p>
                        </details>
                      )}
                      {rawOutput && (
                        <details className="reasoning">
                          <summary>Model output</summary>
                          <pre className="trace-pre">{rawOutput}</pre>
                        </details>
                      )}
                      {'policy' in generic && renderPolicySection(generic.policy)}
                    </>
                  );
                })()}
              {'memoryError' in run && typeof run.memoryError === 'string' && run.memoryError && (
                <p className="inline-error">{run.memoryError}</p>
              )}
            </details>
          );
        })}
        {!runs.length && !activities.length && (
          <div className="empty-state">
            <div className="empty-icon">
              <Zap size={22} />
            </div>
            <h3>Nothing to show yet</h3>
            <p>Details about each reply, memory/record provenance, app build, and capture appear here.</p>
          </div>
        )}
      </div>
    </aside>
  );
}
