import { Check, ChevronRight, LoaderCircle, X } from 'lucide-react';
import type { JobProgressStep, JobSteeringNote } from '@briand/shared/background-jobs';

export interface ChatThinkingProps {
  label: string;
  steps: JobProgressStep[];
  showElapsed?: boolean;
  elapsedSec?: number;
  steerings?: JobSteeringNote[];
}

export function ChatThinking({ label, steps, showElapsed = false, elapsedSec = 0, steerings = [] }: ChatThinkingProps) {
  const complete = steps.filter(step => step.status === 'completed').length;
  return (
    <div className="thinking-box">
      <div className="thinking">
        <span className="thinking-dot" aria-hidden="true" />
        <span className="thinking-dot" aria-hidden="true" />
        <span className="thinking-dot" aria-hidden="true" />
        <span className="thinking-label" role="status">
          {label}
        </span>
        {showElapsed && elapsedSec >= 2 && (
          <span className="thinking-elapsed" aria-hidden="true">
            {elapsedSec < 60 ? `${elapsedSec}s` : `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`}
          </span>
        )}
      </div>
      {steerings.length > 0 && (
        <div className="steering-pills">
          {steerings.map(note => (
            <span key={note.id} className={`steering-pill is-${note.status}`}>
              {note.status === 'applied' ? 'Applied' : 'Queued'}: {note.text}
            </span>
          ))}
        </div>
      )}
      {showElapsed && elapsedSec >= 6 && /workspace|waking|starting/i.test(label) && (
        <p className="thinking-hint">Your Briand workspace is warming up — this usually takes just a moment.</p>
      )}
      {steps.length > 0 && (
        <details className="thinking-steps">
          <summary>
            <ChevronRight size={14} /> Steps ({complete}/{steps.length})
            <span className="step-track" aria-hidden="true">
              {steps.map(step => (
                <i key={step.id} className={`is-${step.status}`} />
              ))}
            </span>
          </summary>
          <ul>
            {steps.map(step => (
              <li key={step.id} className={`is-${step.status}`}>
                {step.status === 'running' ? (
                  <LoaderCircle size={12} className="spin" />
                ) : step.status === 'failed' ? (
                  <X size={12} />
                ) : (
                  <Check size={12} />
                )}
                <span>{step.label}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
