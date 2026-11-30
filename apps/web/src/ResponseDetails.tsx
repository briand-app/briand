import { Check, ChevronDown, LoaderCircle, Share2, X, Zap } from 'lucide-react';
import type { AnyTraceRecord, AppBuildTrace, AppPublishTrace, AssistantTurnTrace, CaptureTrace, MemoryExtractTrace } from '@briand/shared/traces';
import type { Activity, Run } from './api';

type InspectableTrace = (Run | AnyTraceRecord) & { id?: string; traceId?: string };

const clock = (date: string) => new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const kindLabels: Record<string, string> = {
  'assistant.turn': 'Assistant turn',
  'apps.build': 'App build',
  'apps.publish': 'App publish',
  'capture.records': 'Record capture',
  'memory.extract': 'Memory extraction',
};

function fmtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtReasoning(details: readonly unknown[] | undefined): string {
  if (!Array.isArray(details) || !details.length) return '';
  return details
    .map(item => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        return typeof rec.text === 'string' ? rec.text : typeof rec.summary === 'string' ? rec.summary : '';
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function renderPolicySection(policy: AssistantTurnTrace['policy']) {
  if (!policy?.decisions?.length && !policy?.blocked) return null;
  return (
    <details className="reasoning">
      <summary>Safety policy ({policy.model}{policy.blocked ? ' · blocked' : ''})</summary>
      <div className="trace-sublist">
        {policy.decisions.map((decision, idx) => (
          <div key={idx} className="trace-subrow">
            <span>{decision.stage}</span>
            <span>{decision.allowed ? 'allowed' : 'blocked'}{decision.categories.length ? ` (${decision.categories.join(', ')})` : ''} · {decision.durationMs}ms</span>
          </div>
        ))}
      </div>
    </details>
  );
}

function AssistantTurnDetails({ trace }: { trace: AssistantTurnTrace }) {
  const reasoning = fmtReasoning(trace.reasoningDetails);
  const rounds = trace.rounds ?? [];
  const passes = trace.passes ?? [];
  const toolRuns = trace.toolRuns ?? [];
  return <>
    {trace.error && (
      <div className="trace-error-box" role="status">
        <strong>{trace.error.code || 'Turn error'}</strong>
        <span>{trace.error.message}</span>
        {trace.error.at && <small>{trace.error.at}</small>}
      </div>
    )}
    {trace.recalledMemories && trace.recalledMemories.length > 0 && (
      <details className="reasoning">
        <summary>Memories used ({trace.recalledMemories.length})</summary>
        <div className="trace-sublist">
          {trace.recalledMemories.map(mem => (
            <div key={mem.id} className="trace-subrow">
              <span>{mem.kind || 'memory'}</span>
              <span>{mem.content}</span>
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
              <strong>Pass {pass.pass} · {pass.status}{pass.waitCode ? ` (${pass.waitCode})` : ''}</strong>
              <span>{fmtDuration(pass.durationMs)}{pass.rounds ? ` · ${pass.rounds.length} rounds` : ''}</span>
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
            const roundReason = fmtReasoning(round.reasoningDetails);
            return (
              <div key={round.round} className="trace-round">
                <div className="trace-subrow">
                  <strong>Round {round.round + 1} · {round.phase}</strong>
                  <span>{fmtDuration(round.durationMs)} · {round.usage?.totalTokens ?? 0} tok · {round.finishReason}</span>
                </div>
                {roundReason && <pre className="trace-pre">{roundReason}</pre>}
                {round.toolRuns.map(tool => (
                  <div key={tool.id} className="trace-tool-item">
                    <code>{tool.name}</code> · <span>{tool.status}</span>{tool.durationMs !== undefined ? ` (${tool.durationMs}ms)` : ''}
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
        <strong>{agent.role} · {agent.status}</strong>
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
  </>;
}

function AppBuildDetails({ trace }: { trace: AppBuildTrace }) {
  return <>
    {trace.question && <div className="trace-note"><strong>Question:</strong> {trace.question}</div>}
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
            const reason = fmtReasoning(attempt.reasoningDetails);
            return (
              <div key={attempt.attempt} className="trace-round">
                <div className="trace-subrow">
                  <strong>Attempt {attempt.attempt} · {attempt.outcome}</strong>
                  <span>{attempt.model} · {fmtDuration(attempt.durationMs)}</span>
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
            const reason = fmtReasoning(attempt.reasoningDetails);
            return (
              <div key={attempt.attempt} className="trace-round">
                <div className="trace-subrow">
                  <strong>Attempt {attempt.attempt} · {attempt.kind}</strong>
                  <span>
                    {attempt.model} · {attempt.buildCheck ? (attempt.buildCheck.ok ? 'valid build' : attempt.buildCheck.code || 'failed') : 'pending'}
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
  </>;
}

/** Side panel beside a conversation: live progress and full trace details. */
export default function ResponseDetails({
  runs,
  activities,
  onShareFeedback,
  onClose,
}: {
  runs: InspectableTrace[];
  activities: Activity[];
  onShareFeedback?: () => void;
  onClose(): void;
}) {
  return <aside className="detail-panel" aria-label="Response details">
    <div className="panel-heading">
      <div><Zap size={17} /><h2>Response details</h2></div>
      <div className="panel-heading-actions">
        {onShareFeedback && runs.length > 0 && (
          <button type="button" className="text-button" onClick={onShareFeedback}>
            <Share2 size={14} /> Share traces
          </button>
        )}
        <button className="icon-button" aria-label="Close panel" onClick={onClose}><X size={18} /></button>
      </div>
    </div>
    <div className="panel-body">
      {activities.length > 0 && <div className="activity-group">
        <h3>Current response</h3>
        {activities.map((activity, index) => <div key={`${activity.id}-${index}`} className="activity-item">
          <span className="activity-node">{activity.status === 'running' ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />}</span>
          <div>
            <strong>{activity.label}</strong>
            {activity.detail && <p>{activity.detail}</p>}
            {activity.status && <small>{activity.status}</small>}
          </div>
        </div>)}
      </div>}
      {[...runs].reverse().map((run, idx) => {
        const kind = ('kind' in run && typeof run.kind === 'string') ? run.kind : 'assistant.turn';
        const key = run.id || run.traceId || `${kind}:${idx}`;
        const label = kindLabels[kind] || 'Trace';
        const usage = 'usage' in run ? run.usage : undefined;
        const model = 'model' in run ? run.model : undefined;
        return <details className="run-card" key={key}>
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
            {run.status && <div><dt>Status</dt><dd>{run.status}</dd></div>}
            {run.durationMs !== undefined && <div><dt>Duration</dt><dd>{fmtDuration(run.durationMs)}</dd></div>}
            {model && <div><dt>Model</dt><dd>{model}</dd></div>}
            {usage && <div><dt>Tokens</dt><dd>{(usage.totalTokens ?? 0).toLocaleString()} ({(usage.promptTokens ?? 0).toLocaleString()} in / {(usage.completionTokens ?? 0).toLocaleString()} out)</dd></div>}
            {'recalledMemoryIds' in run && Array.isArray(run.recalledMemoryIds) && <div><dt>Memories used</dt><dd>{run.recalledMemoryIds.length}</dd></div>}
            {'appId' in run && typeof run.appId === 'string' && <div><dt>App ID</dt><dd>{run.appId}</dd></div>}
            {'versionId' in run && typeof run.versionId === 'string' && <div><dt>Version</dt><dd>{run.versionId}</dd></div>}
            {'url' in run && typeof (run as AppPublishTrace).url === 'string' && <div><dt>Published URL</dt><dd>{(run as AppPublishTrace).url}</dd></div>}
            {'extractedCount' in run && typeof (run as CaptureTrace).extractedCount === 'number' && <div><dt>Extracted</dt><dd>{(run as CaptureTrace).extractedCount}</dd></div>}
          </dl>
          {kind === 'assistant.turn' && <AssistantTurnDetails trace={run as AssistantTurnTrace} />}
          {kind === 'apps.build' && <AppBuildDetails trace={run as AppBuildTrace} />}
          {(kind === 'capture.records' || kind === 'apps.publish' || kind === 'memory.extract') && (() => {
            const generic = run as CaptureTrace | AppPublishTrace | MemoryExtractTrace;
            const reason = 'reasoningDetails' in generic ? fmtReasoning(generic.reasoningDetails) : '';
            const rawOutput = 'rawOutput' in generic && typeof generic.rawOutput === 'string' ? generic.rawOutput : '';
            const rejected = 'rejectedCandidates' in generic && Array.isArray(generic.rejectedCandidates) ? generic.rejectedCandidates : [];
            return <>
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
              {reason && <details className="reasoning"><summary>Thinking trace</summary><p>{reason}</p></details>}
              {rawOutput && <details className="reasoning"><summary>Model output</summary><pre className="trace-pre">{rawOutput}</pre></details>}
              {'policy' in generic && renderPolicySection(generic.policy)}
            </>;
          })()}
          {'memoryError' in run && typeof run.memoryError === 'string' && run.memoryError && <p className="inline-error">{run.memoryError}</p>}
        </details>;
      })}
      {!runs.length && !activities.length && <div className="empty-state">
        <div className="empty-icon"><Zap size={22} /></div>
        <h3>Nothing to show yet</h3>
        <p>Details about each reply, app build, and capture in this conversation appear here.</p>
      </div>}
    </div>
  </aside>;
}
