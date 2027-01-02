import { useState } from 'react';
import { ArrowRight, Check, MessageCircleQuestion, Share2, Sparkles } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import {
  MAX_APP_REQUEST_LENGTH,
  type AppBuildConfirmation,
  type AppBuildProposal,
  type AppBuildQuestion,
} from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';

type Sharing = { field: string; collection: string; host: string; url?: string; purpose?: string };

function parseProposal(raw: unknown): AppBuildProposal | undefined {
  if (!isRecord(raw) || typeof raw.summary !== 'string' || !raw.summary.trim()) return undefined;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined;
  const highlights = Array.isArray(raw.highlights)
    ? raw.highlights.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return { ...(name ? { name } : {}), summary: raw.summary.trim(), ...(highlights?.length ? { highlights } : {}) };
}

function parseQuestions(raw: unknown): AppBuildQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is AppBuildQuestion =>
      isRecord(item) &&
      typeof item.id === 'string' &&
      typeof item.prompt === 'string' &&
      ['single', 'multi', 'text'].includes(String(item.kind)),
  );
}

function AppSharingConsent({
  sharing,
  question,
  busy,
  onAnswer,
  typed,
}: {
  sharing: readonly Sharing[];
  question: string;
  busy: boolean;
  onAnswer(answer: string, approveSharing: boolean): void;
  typed: React.ReactNode;
}) {
  const [other, setOther] = useState(false);
  const hosts = [...new Set(sharing.map(item => item.host))];
  return (
    <section className="app-decision is-consent" aria-label="Sharing decision">
      <h4>
        <Share2 size={16} aria-hidden="true" />
        {hosts.length ? `Share with ${new Intl.ListFormat('en').format(hosts)}?` : 'Share with an outside service?'}
      </h4>
      {sharing.length ? (
        <>
          <p>
            To work, this app would send these details to an outside service. Other collections won’t be sent to it.
          </p>
          <ul>
            {sharing.map(item => {
              const field = item.field.trim();
              const label = field ? field[0].toUpperCase() + field.slice(1) : 'Data';
              return (
                <li key={`${item.collection ?? ''}:${item.field}:${item.host}`} className="sharing-row">
                  <div className="sharing-row-main">
                    <strong>{label}</strong> from {item.collection}
                    <ArrowRight size={13} aria-hidden="true" />
                    <span className="sharing-host">{item.host}</span>
                    {item.url && item.url !== item.host && <code className="sharing-url">{item.url}</code>}
                  </div>
                  {item.purpose && <div className="sharing-purpose">Used for: {item.purpose}</div>}
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <p>{question}</p>
      )}
      <div className="app-decision-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={() => onAnswer('Allow sharing.', true)}
        >
          Allow
        </button>
        <button
          type="button"
          className="button secondary"
          disabled={busy}
          onClick={() => onAnswer('Keep that information in my Enbox Node and build without that service.', false)}
        >
          Keep it private
        </button>
        {!other && (
          <button type="button" className="text-button" disabled={busy} onClick={() => setOther(true)}>
            Suggest another approach
          </button>
        )}
      </div>
      {other && typed}
    </section>
  );
}

function AppStructuredQuestions({
  proposal,
  structuredQuestions,
  busy,
  onAnswer,
}: {
  proposal?: AppBuildProposal;
  structuredQuestions: readonly AppBuildQuestion[];
  busy: boolean;
  onAnswer(answer: string, approveSharing: boolean): void;
}) {
  const [singleChoices, setSingleChoices] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const q of structuredQuestions) {
      if (q.kind === 'single' && q.options?.length) {
        const rec = q.options.find(opt => opt.recommended);
        if (rec) initial[q.id] = rec.label;
      }
    }
    return initial;
  });
  const [multiChoices, setMultiChoices] = useState<Record<string, string[]>>(() => {
    const initial: Record<string, string[]> = {};
    for (const q of structuredQuestions) {
      if (q.kind === 'multi' && q.options?.length) {
        const recs = q.options.filter(opt => opt.recommended).map(opt => opt.label);
        if (recs.length) initial[q.id] = recs;
      }
    }
    return initial;
  });
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});
  const [extraNote, setExtraNote] = useState('');
  const [step, setStep] = useState(0);
  const [showHighlights, setShowHighlights] = useState(false);
  const [showCustomFor, setShowCustomFor] = useState<Record<string, boolean>>({});
  const [showExtraNote, setShowExtraNote] = useState(false);

  const total = structuredQuestions.length;
  const safeStep = Math.min(step, total - 1);
  const current = structuredQuestions[safeStep]!;
  const isLast = safeStep >= total - 1;
  const answerBlocks = structuredQuestions.flatMap(q => {
    const custom = (customAnswers[q.id] ?? '').trim();
    let chosen = '';
    if (q.kind === 'single') {
      const picked = singleChoices[q.id]?.trim();
      chosen = picked && custom ? `${picked} (${custom})` : picked || custom;
    } else if (q.kind === 'multi') {
      const picked = multiChoices[q.id] ?? [];
      const parts = [...picked, ...(custom ? [custom] : [])];
      chosen = parts.join(', ');
    } else {
      chosen = custom;
    }
    return chosen ? [`Q: ${q.prompt}\nA: ${chosen}`] : [];
  });
  const note = extraNote.trim();
  const formatted = [...answerBlocks, ...(note ? [`Additional notes: ${note}`] : [])].join('\n\n').slice(0, 4000);
  const customVisible = current.kind === 'text' || showCustomFor[current.id] || Boolean(customAnswers[current.id]);
  const noteVisible = showExtraNote || Boolean(extraNote);

  return (
    <section className="app-decision is-questions" aria-label="App planning questions">
      {proposal && (
        <div className="app-proposal-banner">
          <div className="app-proposal-head">
            <strong>
              <Sparkles size={14} aria-hidden="true" /> {proposal.name ? `Plan: ${proposal.name}` : 'Briand’s plan'}
            </strong>
            {proposal.highlights && proposal.highlights.length > 0 && (
              <button
                type="button"
                className="text-button"
                aria-expanded={showHighlights}
                onClick={() => setShowHighlights(v => !v)}
              >
                {showHighlights ? 'Hide details' : 'Details'}
              </button>
            )}
          </div>
          <p>{proposal.summary}</p>
          {showHighlights && proposal.highlights && proposal.highlights.length > 0 && (
            <ul className="app-proposal-highlights">
              {proposal.highlights.map(item => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="app-question-stepper-head">
        <h4>
          <MessageCircleQuestion size={16} aria-hidden="true" />
          {total > 1 ? `Question ${safeStep + 1} of ${total}` : 'Quick question'}
        </h4>
        {total > 1 && (
          <div className="app-question-dots" aria-hidden="true">
            {structuredQuestions.map((q, idx) => (
              <span key={q.id} className={idx === safeStep ? 'is-current' : idx < safeStep ? 'is-done' : ''} />
            ))}
          </div>
        )}
      </div>
      <form
        className="app-question-list"
        onSubmit={event => {
          event.preventDefault();
          if (!isLast) {
            setStep(s => Math.min(total - 1, s + 1));
            return;
          }
          if (formatted) onAnswer(formatted, false);
        }}
      >
        <fieldset key={current.id} className="app-question-group">
          <legend>{current.prompt}</legend>
          {current.kind !== 'text' && current.options && current.options.length > 0 && (
            <div className="app-question-options">
              {current.options.map(option => {
                const isSelected =
                  current.kind === 'single'
                    ? singleChoices[current.id] === option.label
                    : (multiChoices[current.id] ?? []).includes(option.label);
                return (
                  <button
                    key={option.label}
                    type="button"
                    className="app-question-option"
                    aria-pressed={isSelected}
                    disabled={busy}
                    onClick={() => {
                      if (current.kind === 'single') {
                        setSingleChoices(cur => ({
                          ...cur,
                          [current.id]: cur[current.id] === option.label ? '' : option.label,
                        }));
                      } else {
                        setMultiChoices(cur => {
                          const existing = cur[current.id] ?? [];
                          return {
                            ...cur,
                            [current.id]: existing.includes(option.label)
                              ? existing.filter(x => x !== option.label)
                              : [...existing, option.label],
                          };
                        });
                      }
                    }}
                  >
                    <span
                      className={`app-option-indicator${current.kind === 'multi' ? ' is-multi' : ''}`}
                      aria-hidden="true"
                    >
                      {isSelected && <Check size={12} />}
                    </span>
                    <span className="app-option-copy">
                      <span className="app-option-title">
                        <strong>{option.label}</strong>
                        {option.recommended && <em className="app-recommended-badge">Recommended</em>}
                      </span>
                      {option.detail && <small>{option.detail}</small>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {current.allowCustom !== false &&
            (customVisible ? (
              <input
                type="text"
                className="app-question-custom"
                disabled={busy}
                maxLength={500}
                aria-label={current.kind === 'text' ? current.prompt : `${current.prompt} — custom preference`}
                value={customAnswers[current.id] ?? ''}
                onChange={event => setCustomAnswers(cur => ({ ...cur, [current.id]: event.target.value }))}
                placeholder={
                  current.placeholder || (current.kind === 'text' ? 'Your answer' : 'Or type your own preference…')
                }
              />
            ) : (
              <button
                type="button"
                className="text-button app-question-other"
                disabled={busy}
                onClick={() => setShowCustomFor(cur => ({ ...cur, [current.id]: true }))}
              >
                Other…
              </button>
            ))}
        </fieldset>
        {isLast &&
          (noteVisible ? (
            <label className="app-question-extra">
              Anything else to add? (optional)
              <textarea
                rows={2}
                maxLength={1000}
                disabled={busy}
                value={extraNote}
                onChange={event => setExtraNote(event.target.value)}
                placeholder="Any extra behavior or preferences…"
              />
            </label>
          ) : (
            <button
              type="button"
              className="text-button app-question-other"
              disabled={busy}
              onClick={() => setShowExtraNote(true)}
            >
              Add a note
            </button>
          ))}
        <div className="app-decision-actions">
          {safeStep > 0 && (
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => setStep(s => Math.max(0, s - 1))}
            >
              Back
            </button>
          )}
          {!isLast ? (
            <button
              key="step-next"
              type="button"
              className="button primary"
              disabled={busy}
              onClick={() => setStep(s => Math.min(total - 1, s + 1))}
            >
              Next <ArrowRight size={14} />
            </button>
          ) : (
            <button key="step-submit" type="submit" className="button primary" disabled={busy || !formatted}>
              Build with these choices <ArrowRight size={14} />
            </button>
          )}
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={() => onAnswer(formatted || 'Use your best judgement and build it.', false)}
          >
            {safeStep > 0 && formatted ? 'Skip rest & build' : 'Skip & decide for me'}
          </button>
        </div>
      </form>
    </section>
  );
}

/**
 * Inline confirmation card shown before a chat-proposed app build spends inference/sandbox compute.
 * Lets the owner inspect collections, toggle write access, edit the spec, and start or dismiss.
 */
export function AppBuildConfirm({
  confirm,
  busy,
  onConfirm,
  onDismiss,
}: {
  confirm: AppBuildConfirmation;
  busy: boolean;
  onConfirm(options: { request?: string; writeModules?: string[] }): void;
  onDismiss(): void;
}) {
  const isUpdate = Boolean(confirm.appId);
  const [request, setRequest] = useState(confirm.request);
  const [writable, setWritable] = useState<Set<string>>(
    () => new Set(confirm.writeModules ?? (isUpdate ? [] : confirm.modules)),
  );
  const [writeTouched, setWriteTouched] = useState(false);
  const showWriteToggle = !isUpdate || confirm.writeModules !== undefined || writeTouched;

  const toggleWritable = (uri: string) => {
    setWriteTouched(true);
    setWritable(prev => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      return next;
    });
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const nextWriteModules =
      !isUpdate || confirm.writeModules !== undefined || writeTouched
        ? confirm.modules.filter(uri => writable.has(uri))
        : undefined;
    onConfirm({
      request: request.trim(),
      ...(nextWriteModules !== undefined ? { writeModules: nextWriteModules } : {}),
    });
  };

  return (
    <form
      className="app-decision is-confirm"
      aria-label={isUpdate ? 'Confirm app update' : 'Confirm app build'}
      onSubmit={handleSubmit}
    >
      <h4>
        <Sparkles size={16} aria-hidden="true" />
        {isUpdate ? 'Review changes before updating' : 'Review before building'}
      </h4>
      <ul className="app-confirm-modules" aria-label="Selected collections">
        {confirm.modules.map((uri, index) => {
          const label = confirm.moduleLabels[index] ?? uri;
          const canWrite = writable.has(uri);
          return (
            <li key={uri}>
              <strong>{label}</strong>
              {showWriteToggle ? (
                <label className="app-confirm-write-toggle">
                  <input type="checkbox" checked={canWrite} disabled={busy} onChange={() => toggleWritable(uri)} />
                  <span>{canWrite ? 'Read & write' : 'Read-only'}</span>
                </label>
              ) : (
                <span className="app-confirm-access-note">Existing access</span>
              )}
            </li>
          );
        })}
      </ul>
      <textarea
        className="app-confirm-request"
        value={request}
        onChange={event => setRequest(event.target.value)}
        maxLength={MAX_APP_REQUEST_LENGTH}
        rows={3}
        disabled={busy}
        aria-label="App description"
        placeholder="Describe what you want this app to do…"
      />
      <div className="app-decision-actions">
        <button type="submit" className="button primary" disabled={busy}>
          <Check size={14} aria-hidden="true" />
          {isUpdate ? 'Update app' : 'Build app'}
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </form>
  );
}

/**
 * What the app builder needs from the owner: consent to share a field with an outside
 * service (two buttons, with exactly what would leave the wallet), structured post-analysis
 * choices, or the answer to a single question.
 */
export function AppDecision({
  job,
  question,
  busy,
  onAnswer,
}: {
  job: BackgroundJob;
  question: string;
  busy: boolean;
  onAnswer(answer: string, approveSharing: boolean): void;
}) {
  const [answer, setAnswer] = useState('');
  const result = isRecord(job.result) ? job.result : {};
  const consent = Array.isArray(result.sharingApprovals) && result.sharingApprovals.length > 0;
  const sharing = (Array.isArray(result.sharing) ? result.sharing : []).filter(
    (item): item is Sharing =>
      isRecord(item) &&
      typeof item.field === 'string' &&
      item.field.trim().length > 0 &&
      typeof item.host === 'string' &&
      item.host.trim().length > 0,
  );
  const proposal = parseProposal(result.proposal);
  const structuredQuestions = parseQuestions(result.questions);

  const typed = (
    <form
      className="app-decision-answer"
      onSubmit={event => {
        event.preventDefault();
        if (answer.trim()) onAnswer(answer.trim(), false);
      }}
    >
      <textarea
        value={answer}
        onChange={event => setAnswer(event.target.value)}
        maxLength={4000}
        rows={2}
        aria-label={consent ? 'Another approach' : question}
        placeholder={consent ? 'For example: skip live prices and just list my stocks.' : 'Your answer'}
      />
      <button className="button secondary" disabled={busy || !answer.trim()}>
        Continue build <ArrowRight size={14} />
      </button>
    </form>
  );

  if (consent) {
    return <AppSharingConsent sharing={sharing} question={question} busy={busy} onAnswer={onAnswer} typed={typed} />;
  }

  if (structuredQuestions.length > 0) {
    return (
      <AppStructuredQuestions
        proposal={proposal}
        structuredQuestions={structuredQuestions}
        busy={busy}
        onAnswer={onAnswer}
      />
    );
  }

  return (
    <section className="app-decision" aria-label="App question">
      <h4>
        <MessageCircleQuestion size={16} aria-hidden="true" />
        One question before building
      </h4>
      <p>{question}</p>
      {typed}
      <button
        type="button"
        className="text-button"
        disabled={busy}
        onClick={() => onAnswer('Use your best judgement and build it.', false)}
      >
        Decide for me
      </button>
    </section>
  );
}
