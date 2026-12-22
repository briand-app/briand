import { useState } from 'react';
import { Check, ListChecks, LoaderCircle, Plus, X } from 'lucide-react';
import type { BackgroundJob, TurnPlanPreview, TurnPlanStep } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { decideTurnPlan } from '../background-client';
import { cancelJob } from '../job-access';
import { errorText } from '../shared/ui';
import './chat-workspace.css';

export function jobPlanPreview(job: BackgroundJob | undefined): TurnPlanPreview | undefined {
  if (!job || job.kind !== 'assistant.turn' || job.status !== 'waiting_review') return undefined;
  if (job.error?.code && job.error.code !== 'TURN_PLAN_PREVIEW') return undefined;
  const fromResult =
    isRecord(job.result) && isRecord(job.result.planPreview)
      ? (job.result.planPreview as unknown as TurnPlanPreview)
      : undefined;
  const plan = fromResult ?? job.progress?.plan;
  if (!plan || plan.status !== 'pending' || !Array.isArray(plan.steps) || !plan.steps.length) return undefined;
  return plan;
}

export default function TurnPlanCard({ job, onChanged }: { job: BackgroundJob; onChanged(): void }) {
  const plan = jobPlanPreview(job);
  const [steps, setSteps] = useState<TurnPlanStep[]>(() => (plan?.steps ?? []).map(step => ({ ...step })));
  const [userNote, setUserNote] = useState('');
  const [busy, setBusy] = useState<'approve' | 'skip' | 'cancel' | null>(null);
  const [error, setError] = useState('');

  if (!plan) return null;

  const updateStep = (index: number, patch: Partial<TurnPlanStep>) => {
    setSteps(prev => prev.map((step, i) => (i === index ? { ...step, ...patch } : step)));
  };

  const addStep = () => {
    if (steps.length >= 8) return;
    setSteps(prev => [...prev, { id: `step-custom-${Date.now()}`, title: '', enabled: true }]);
  };

  const runAction = async (kind: 'approve' | 'skip' | 'cancel') => {
    if (busy) return;
    setError('');
    setBusy(kind);
    try {
      if (kind === 'cancel') {
        await cancelJob(job.id);
      } else if (kind === 'skip') {
        await decideTurnPlan(job.id, { action: 'skip' });
      } else {
        const cleaned = steps
          .map((step, idx) => ({
            id: step.id || `step-${idx + 1}`,
            title: step.title.trim(),
            ...(step.detail?.trim() ? { detail: step.detail.trim() } : {}),
            enabled: step.enabled,
          }))
          .filter(step => step.title.length > 0);
        if (!cleaned.some(step => step.enabled)) {
          setError('Keep at least one step enabled before running.');
          return;
        }
        await decideTurnPlan(job.id, {
          action: 'approve',
          steps: cleaned,
          ...(userNote.trim() ? { userNote: userNote.trim() } : {}),
        });
      }
      onChanged();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(null);
    }
  };

  return (
    <article className="turn-plan-card" aria-label="Review plan before starting">
      <header className="turn-plan-head">
        <ListChecks size={17} aria-hidden="true" />
        <div>
          <h3>Review plan before starting</h3>
          <p>{plan.summary}</p>
        </div>
      </header>
      <ul className="turn-plan-steps">
        {steps.map((step, idx) => (
          <li key={step.id} className={step.enabled ? undefined : 'is-disabled'}>
            <input
              type="checkbox"
              aria-label={`Run step: ${step.title || `Step ${idx + 1}`}`}
              checked={step.enabled}
              disabled={busy !== null}
              onChange={event => updateStep(idx, { enabled: event.target.checked })}
            />
            <div className="turn-plan-step-body">
              <input
                type="text"
                aria-label={`Step ${idx + 1} title`}
                value={step.title}
                maxLength={160}
                disabled={busy !== null}
                placeholder="Describe this step…"
                onChange={event => updateStep(idx, { title: event.target.value })}
              />
              {step.detail && <small>{step.detail}</small>}
            </div>
            {steps.length > 1 && (
              <button
                type="button"
                className="icon-button"
                aria-label="Remove step"
                disabled={busy !== null}
                onClick={() => setSteps(prev => prev.filter((_, i) => i !== idx))}
              >
                <X size={13} />
              </button>
            )}
          </li>
        ))}
      </ul>
      {steps.length < 8 && (
        <button type="button" className="text-button turn-plan-add" disabled={busy !== null} onClick={addStep}>
          <Plus size={13} /> Add step
        </button>
      )}
      <label className="turn-plan-note">
        <span>Extra guidance (optional)</span>
        <input
          type="text"
          value={userNote}
          maxLength={800}
          disabled={busy !== null}
          placeholder="e.g. Skip anything after 6pm or use dark theme…"
          onChange={event => setUserNote(event.target.value)}
        />
      </label>
      {error && (
        <p className="background-error" role="alert">
          {error}
        </p>
      )}
      <footer className="turn-plan-actions">
        <button
          type="button"
          className="button primary small"
          disabled={busy !== null}
          onClick={() => void runAction('approve')}
        >
          {busy === 'approve' ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />}
          Run plan
        </button>
        <button
          type="button"
          className="button secondary small"
          disabled={busy !== null}
          onClick={() => void runAction('skip')}
        >
          {busy === 'skip' ? <LoaderCircle size={13} className="spin" /> : null}
          Run as asked
        </button>
        <button type="button" className="text-button" disabled={busy !== null} onClick={() => void runAction('cancel')}>
          Cancel
        </button>
      </footer>
    </article>
  );
}
