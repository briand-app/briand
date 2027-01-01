import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  ExternalLink,
  LoaderCircle,
  Sparkles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { AccountPlanOverview } from '@briand/shared/account-overview';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import {
  EXTERNAL_MEDIA_CATALOG,
  EXTERNAL_MEDIA_MAX_PROMPT_CHARS,
  getExternalImageModel,
  getExternalVideoModel,
} from '@briand/shared/external-media';
import { ApiError } from '../api';
import { decideMediaApproval } from '../background-client';
import { errorText } from '../shared/ui';
import {
  applyStaleQuoteRefresh,
  buildMediaApprovalSubmitPayload,
  detectPromptPiiHints,
  formatMediaImpactSummary,
  formatMediaRecipientDisclosure,
  formatPromptPiiWarning,
  initMediaApprovalCardState,
  jobPendingMedia,
  updateMediaApprovalSelection,
  videoModelPickerLabel,
  type MediaApprovalCardState,
} from './media-helpers';
import { formatBucketSubtitle, isBucketPaused } from '../shell/usage-copy';
import './chat-workspace.css';

export { jobPendingMedia };

export default function MediaApprovalCard({
  job,
  plan,
  onChanged,
}: {
  job: BackgroundJob;
  plan?: AccountPlanOverview | null;
  onChanged(): void;
}) {
  const pending = jobPendingMedia(job);
  const [state, setState] = useState<MediaApprovalCardState | undefined>(() =>
    pending ? initMediaApprovalCardState(pending) : undefined,
  );
  const [busy, setBusy] = useState<'approve' | 'cancel' | null>(null);
  const [staleNotice, setStaleNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!pending) return;
    setState(prev => {
      if (!prev || prev.requestId !== pending.requestId) {
        return initMediaApprovalCardState(pending);
      }
      if (pending.revision > prev.revision) {
        return applyStaleQuoteRefresh(prev, pending);
      }
      return prev;
    });
  }, [pending]);

  if (!pending || !state) return null;

  const isVideo = state.kind === 'video';
  const imageSpec = !isVideo ? (getExternalImageModel(state.model) ?? EXTERNAL_MEDIA_CATALOG.images[0]!) : undefined;
  const videoSpec = isVideo ? (getExternalVideoModel(state.model) ?? EXTERNAL_MEDIA_CATALOG.videos[0]!) : undefined;
  const mediaBucket = plan ? (isVideo ? plan.buckets.videoGen : plan.buckets.imageGen) : null;
  const mediaBucketPaused = Boolean((plan && !plan.aiActive) || isBucketPaused(mediaBucket));
  const piiWarning = formatPromptPiiWarning(detectPromptPiiHints(state.prompt));
  const promptTrimmed = state.prompt.trim();
  const canApprove =
    busy === null &&
    !mediaBucketPaused &&
    promptTrimmed.length > 0 &&
    promptTrimmed.length <= EXTERNAL_MEDIA_MAX_PROMPT_CHARS;

  const handleSelectChange = (patch: Parameters<typeof updateMediaApprovalSelection>[1]) => {
    setError('');
    setStaleNotice('');
    setState(prev => (prev ? updateMediaApprovalSelection(prev, patch) : prev));
  };

  const handleApprove = async () => {
    if (!canApprove || !state) return;
    setError('');
    setStaleNotice('');
    setBusy('approve');
    try {
      const payload = buildMediaApprovalSubmitPayload(state);
      const result = await decideMediaApproval(job.id, payload);
      if (result.outcome === 'stale_quote') {
        setState(prev =>
          prev ? applyStaleQuoteRefresh(prev, result.pendingMedia) : initMediaApprovalCardState(result.pendingMedia),
        );
        setStaleNotice(
          result.error ||
            'Allowance impact or provider terms updated. Review the refreshed terms below before approving.',
        );
        onChanged();
        return;
      }
      onChanged();
    } catch (problem) {
      if (problem instanceof ApiError && problem.code === 'STALE_MEDIA_APPROVAL') {
        onChanged();
        return;
      }
      setError(errorText(problem));
    } finally {
      setBusy(null);
    }
  };

  const handleCancel = async () => {
    if (busy !== null || !state) return;
    setError('');
    setStaleNotice('');
    setBusy('cancel');
    try {
      await decideMediaApproval(job.id, {
        requestId: state.requestId,
        revision: state.revision,
        action: 'cancel',
      });
      onChanged();
    } catch (problem) {
      if (problem instanceof ApiError && problem.code === 'STALE_MEDIA_APPROVAL') {
        onChanged();
        return;
      }
      setError(errorText(problem));
    } finally {
      setBusy(null);
    }
  };

  const outboundFields = isVideo
    ? [
        'prompt',
        `model (${state.quote.model})`,
        `aspect_ratio (${state.quote.aspectRatio})`,
        `resolution (${state.quote.resolution})`,
        `duration (${state.quote.durationSeconds}s)`,
        ...(videoSpec?.audioToggleSupported ? [`generate_audio (${String(state.quote.generateAudio)})`] : []),
        ...(state.quote.pinnedQuality ? [`quality (${state.quote.pinnedQuality})`] : []),
        `provider.only (${state.quote.providerOnly.join(', ')})`,
        `provider.data_collection (${state.quote.dataCollection})`,
      ]
    : [
        'prompt',
        `model (${state.quote.model})`,
        `aspect_ratio (${state.quote.aspectRatio})`,
        `resolution (${state.quote.resolution})`,
        'n (1)',
        'response_format (b64_json)',
        `provider.only (${state.quote.providerOnly.join(', ')})`,
        `provider.data_collection (${state.quote.dataCollection})`,
        'provider.allow_fallbacks (false)',
      ];

  return (
    <article
      className="media-approval-card"
      aria-label={isVideo ? 'Approve external video generation' : 'Approve external image generation'}
    >
      <header className="media-approval-head">
        <div className="media-approval-title">
          <Sparkles size={16} aria-hidden="true" />
          <h3>{isVideo ? 'Ready to create video' : 'Ready to create image'}</h3>
        </div>
        <span className="media-enclave-pill">
          <ExternalLink size={12} aria-hidden="true" />
          Leaves enclave (OpenRouter)
        </span>
      </header>

      <div className="media-approval-prompt-wrap">
        <label className="sr-only" htmlFor={`media-prompt-${job.id}`}>
          {isVideo ? 'Video prompt' : 'Image prompt'}
        </label>
        <textarea
          id={`media-prompt-${job.id}`}
          className="media-approval-textarea"
          value={state.prompt}
          maxLength={EXTERNAL_MEDIA_MAX_PROMPT_CHARS}
          rows={Math.min(7, Math.max(3, Math.ceil(state.prompt.length / 72)))}
          disabled={busy !== null}
          placeholder={isVideo ? 'Describe the video to create…' : 'Describe the image to create…'}
          onChange={event => {
            setError('');
            setState(prev => (prev ? { ...prev, prompt: event.target.value } : prev));
          }}
        />
        {state.prompt.length > EXTERNAL_MEDIA_MAX_PROMPT_CHARS - 400 && (
          <small className="media-approval-counter">
            {state.prompt.length} / {EXTERNAL_MEDIA_MAX_PROMPT_CHARS}
          </small>
        )}
      </div>

      {isVideo && videoSpec ? (
        <div className="media-approval-controls">
          <label className="media-control-field media-control-model">
            <span>Model</span>
            <select
              aria-label="Video model"
              value={state.model}
              disabled={busy !== null}
              onChange={event => handleSelectChange({ model: event.target.value })}
            >
              {EXTERNAL_MEDIA_CATALOG.videos.map(spec => (
                <option key={spec.id} value={spec.id}>
                  {videoModelPickerLabel(spec)}
                </option>
              ))}
            </select>
          </label>
          <div className="media-control-row">
            <label className="media-control-field">
              <span>Duration</span>
              <select
                aria-label="Video duration"
                value={String(state.durationSeconds ?? videoSpec.defaultDurationSeconds)}
                disabled={busy !== null}
                onChange={event => handleSelectChange({ durationSeconds: Number(event.target.value) })}
              >
                {videoSpec.durationsSeconds.map(sec => (
                  <option key={sec} value={String(sec)}>
                    {sec}s
                  </option>
                ))}
              </select>
            </label>
            <label className="media-control-field">
              <span>Resolution</span>
              <select
                aria-label="Video resolution"
                value={state.resolution}
                disabled={busy !== null}
                onChange={event => handleSelectChange({ resolution: event.target.value })}
              >
                {videoSpec.resolutions.map(res => (
                  <option key={res} value={res}>
                    {res}
                  </option>
                ))}
              </select>
            </label>
            <label className="media-control-field">
              <span>Aspect ratio</span>
              <select
                aria-label="Video aspect ratio"
                value={state.aspectRatio}
                disabled={busy !== null}
                onChange={event => handleSelectChange({ aspectRatio: event.target.value })}
              >
                {videoSpec.aspectRatios.map(ratio => (
                  <option key={ratio} value={ratio}>
                    {ratio}
                  </option>
                ))}
              </select>
            </label>
            {videoSpec.audioToggleSupported ? (
              <div className="media-control-field">
                <span>Audio</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(state.generateAudio)}
                  className={`media-audio-toggle${state.generateAudio ? ' is-on' : ''}`}
                  disabled={busy !== null}
                  onClick={() => handleSelectChange({ generateAudio: !state.generateAudio })}
                >
                  {state.generateAudio ? <Volume2 size={13} /> : <VolumeX size={13} />}
                  <span>{state.generateAudio ? 'Audio on' : 'Muted'}</span>
                </button>
              </div>
            ) : (
              <span className="media-audio-badge">
                <Volume2 size={13} aria-hidden="true" />
                Includes audio
              </span>
            )}
          </div>
        </div>
      ) : imageSpec ? (
        <div className="media-approval-controls">
          <div className="media-control-row">
            <label className="media-control-field">
              <span>Aspect ratio</span>
              <select
                aria-label="Image aspect ratio"
                value={state.aspectRatio}
                disabled={busy !== null}
                onChange={event => handleSelectChange({ aspectRatio: event.target.value })}
              >
                {imageSpec.aspectRatios.map(ratio => (
                  <option key={ratio} value={ratio}>
                    {ratio}
                  </option>
                ))}
              </select>
            </label>
            <span className="media-model-badge">
              {imageSpec.label} · {imageSpec.resolution}
            </span>
          </div>
        </div>
      ) : null}

      {piiWarning && (
        <div className="media-approval-warning" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{piiWarning}</span>
        </div>
      )}

      {staleNotice && (
        <div className="media-approval-notice" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{staleNotice}</span>
        </div>
      )}

      <div className="media-approval-disclosure">
        <p>{formatMediaRecipientDisclosure(state.quote)}</p>
        <p className="media-approval-cost" data-testid="media-approval-impact">
          {formatMediaImpactSummary(state.quote, { plan })}
        </p>
      </div>

      {mediaBucketPaused && mediaBucket && plan && (
        <div className="media-approval-warning" role="status" data-testid="media-approval-bucket-paused">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            {isVideo ? 'Video' : 'Image'} generation is paused ({formatBucketSubtitle(mediaBucket, plan)}).
            {plan.aiActive && !isBucketPaused(plan.buckets.privateAi) ? ' Private AI chat remains available.' : ''}
          </span>
        </div>
      )}

      <details className="media-approval-details">
        <summary>
          <ChevronRight size={14} aria-hidden="true" />
          <span>Details</span>
        </summary>
        <dl className="media-details-list">
          <div>
            <dt>Catalog version</dt>
            <dd>
              <code>{state.quote.catalogVersion}</code>
            </dd>
          </div>
          <div>
            <dt>Provider routing</dt>
            <dd>
              <code>{state.quote.providerOnly.join(', ')}</code> ({state.quote.recipientLabel})
            </dd>
          </div>
          <div>
            <dt>Training policy</dt>
            <dd>
              <code>data_collection: {state.quote.dataCollection}</code>
            </dd>
          </div>
          <div>
            <dt>Retention</dt>
            <dd>
              {isVideo
                ? 'OpenRouter stores a temporary video copy until expiry; serving providers may retain requests/outputs temporarily per their policy.'
                : 'Serving providers may retain requests temporarily per their policy.'}
            </dd>
          </div>
          <div>
            <dt>Outbound fields</dt>
            <dd>{outboundFields.join(' · ')}</dd>
          </div>
        </dl>
      </details>

      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}

      <footer className="media-approval-actions">
        <button
          type="button"
          className="button primary small"
          disabled={!canApprove}
          onClick={() => void handleApprove()}
        >
          {busy === 'approve' ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />}
          {isVideo ? 'Approve & create video' : 'Approve & create image'}
        </button>
        <button
          type="button"
          className="button secondary small"
          disabled={busy !== null}
          onClick={() => void handleCancel()}
        >
          {busy === 'cancel' ? <LoaderCircle size={13} className="spin" /> : null}
          Cancel
        </button>
      </footer>
    </article>
  );
}
