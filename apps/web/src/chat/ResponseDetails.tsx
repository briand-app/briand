import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Share2, Sparkles, X, Zap } from 'lucide-react';
import type { AnyTraceRecord } from '@briand/shared/traces';
import type { PersonalApp } from '@briand/shared/personal-apps';
import type { Run } from '../api';
import AppLiveFrame from '../apps/AppLiveFrame';
import type { ActiveAppPane } from '../shell/types';
import './chat-workspace.css';

export type { ActiveAppPane };

type InspectableTrace = (Run | AnyTraceRecord) & { id?: string; traceId?: string };

const KIND_LABELS: Record<string, string> = {
  'assistant.turn': 'Assistant turn',
  'apps.build': 'App build',
  'capture.records': 'Record capture',
  'memory.extract': 'Memory extraction',
};

const clock = (date: string) => new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDuration = (ms: number | undefined) =>
  ms === undefined || !Number.isFinite(ms) ? '—' : `${(ms / 1000).toFixed(1)}s`;

/** Side panel beside a conversation: live micro-app preview and compact trace metadata + raw JSON. */
export default function ResponseDetails({
  runs,
  focusedTraceId,
  activeApp,
  onClearApp,
  onEditApp,
  onShareFeedback,
  onClose,
}: {
  runs: InspectableTrace[];
  focusedTraceId?: string;
  activeApp?: ActiveAppPane;
  onClearApp?: () => void;
  onEditApp?: (app: PersonalApp, buildJobId?: string) => void;
  onShareFeedback?: () => void;
  onClose(): void;
}) {
  const [paneTab, setPaneTab] = useState<'app' | 'details'>(() =>
    focusedTraceId ? 'details' : activeApp ? 'app' : 'details',
  );
  const prevAppKeyRef = useRef<string | undefined>(activeApp ? `${activeApp.appId}:${activeApp.versionId}` : undefined);
  const prevFocusRef = useRef<string | undefined>(focusedTraceId);

  useEffect(() => {
    const appKey = activeApp ? `${activeApp.appId}:${activeApp.versionId}` : undefined;
    if (appKey && appKey !== prevAppKeyRef.current) setPaneTab('app');
    else if (!appKey) setPaneTab('details');
    prevAppKeyRef.current = appKey;
  }, [activeApp?.appId, activeApp?.versionId]);

  useEffect(() => {
    if (focusedTraceId && focusedTraceId !== prevFocusRef.current) setPaneTab('details');
    prevFocusRef.current = focusedTraceId;
  }, [focusedTraceId]);

  const showAppTab = Boolean(activeApp && paneTab === 'app');

  return (
    <aside
      className={`detail-panel${activeApp ? ' is-app-pane' : ''}`}
      aria-label={showAppTab && activeApp ? `${activeApp.name} preview` : 'Response details'}
    >
      <div className="panel-heading">
        {activeApp ? (
          <div className="segmented" role="tablist" aria-label="Side panel view">
            <button
              type="button"
              role="tab"
              aria-selected={paneTab === 'app'}
              className={paneTab === 'app' ? 'is-active' : undefined}
              onClick={() => setPaneTab('app')}
            >
              <Sparkles size={14} aria-hidden="true" />
              <span>{activeApp.name}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={paneTab === 'details'}
              className={paneTab === 'details' ? 'is-active' : undefined}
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
            <button
              type="button"
              className="icon-button"
              aria-label="Share traces"
              title="Share feedback and diagnostics"
              onClick={onShareFeedback}
            >
              <Share2 size={16} />
            </button>
          )}
          <button
            type="button"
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
            layout="split"
            onEdit={
              activeApp.editableApp && onEditApp
                ? () => onEditApp(activeApp.editableApp!, activeApp.buildJobId)
                : undefined
            }
          />
        </div>
      )}

      <div className="panel-body" hidden={showAppTab}>
        {[...runs].reverse().map((run, idx) => {
          const kind = 'kind' in run && typeof run.kind === 'string' ? run.kind : 'assistant.turn';
          const key = run.id || run.traceId || `${kind}:${idx}`;
          const isFocused = Boolean(focusedTraceId && (run.traceId === focusedTraceId || run.id === focusedTraceId));
          const usage = 'usage' in run ? run.usage : undefined;
          const model = 'model' in run ? run.model : undefined;
          const traceError = 'error' in run && run.error && typeof run.error === 'object' ? run.error : undefined;

          return (
            <details className="run-card" key={key} open={isFocused || (idx === 0 && !focusedTraceId)}>
              <summary>
                <span>
                  <Zap size={15} />
                  <span>{KIND_LABELS[kind] || 'Trace'}</span>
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
                      {(usage.totalTokens ?? 0).toLocaleString()} ({(usage.promptTokens ?? 0).toLocaleString()} in
                      {typeof usage.cachedPromptTokens === 'number' &&
                      Number.isFinite(usage.cachedPromptTokens) &&
                      usage.cachedPromptTokens > 0
                        ? `, ${usage.cachedPromptTokens.toLocaleString()} cached`
                        : ''}{' '}
                      / {(usage.completionTokens ?? 0).toLocaleString()} out)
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
              </dl>
              {traceError && (
                <div className="trace-error-box" role="status">
                  <strong>{traceError.code || 'Error'}</strong>
                  <span>{traceError.message}</span>
                </div>
              )}
              <details className="reasoning">
                <summary>Raw trace JSON</summary>
                <pre className="trace-pre">{JSON.stringify(run, null, 2)}</pre>
              </details>
            </details>
          );
        })}
        {!runs.length && <p className="field-hint">Details about how Briand answered will appear here.</p>}
      </div>
    </aside>
  );
}
