import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Sparkles, Square, Volume2 } from 'lucide-react';
import type { ModelRouting, SpeechVoiceOption } from '../api';
import { errorText } from '../shared/ui';
import { SpeechPlayer, type SpeechPlayerState } from '../voice-speech';

const MODEL_ROLE_LABELS: Array<[keyof ModelRouting, string]> = [
  ['chat', 'Chat & tool coordination'],
  ['catalog', 'Structured cataloguing'],
  ['appPlanning', 'App planning'],
  ['appCode', 'App code builder'],
  ['webSearch', 'Web search'],
];

export function AssistantSettingsSection({
  connected,
  model,
  models,
  ttsReady,
  ttsVoices,
  ttsVoice,
  onSelectTtsVoice,
  onPreviewTtsVoice,
}: {
  connected: boolean;
  model?: string;
  models?: Partial<ModelRouting>;
  ttsReady?: boolean;
  ttsVoices?: readonly SpeechVoiceOption[];
  ttsVoice?: string;
  onSelectTtsVoice?(voiceId: string): void;
  onPreviewTtsVoice?(voiceId: string, signal: AbortSignal): Promise<{ audio: ArrayBuffer; contentType: string }>;
}) {
  const [previewState, setPreviewState] = useState<SpeechPlayerState>('idle');
  const [previewError, setPreviewError] = useState('');
  const previewPlayerRef = useRef<SpeechPlayer | null>(null);

  useEffect(() => {
    return () => {
      previewPlayerRef.current?.dispose();
      previewPlayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!connected || !ttsReady || !onPreviewTtsVoice) {
      previewPlayerRef.current?.stop();
      setPreviewState('idle');
      setPreviewError('');
    }
  }, [connected, ttsReady, onPreviewTtsVoice]);

  function toggleVoicePreview() {
    if (!onPreviewTtsVoice) return;
    if (previewState !== 'idle' && previewPlayerRef.current) {
      previewPlayerRef.current.stop();
      setPreviewState('idle');
      return;
    }
    setPreviewError('');
    previewPlayerRef.current?.dispose();
    const selected = ttsVoice || ttsVoices?.[0]?.id || '';
    const player = new SpeechPlayer({
      synthesize: (_text, signal) => onPreviewTtsVoice(selected, signal),
      onStateChange: state => {
        setPreviewState(state);
      },
      onError: err => {
        setPreviewState('idle');
        setPreviewError(errorText(err));
      },
    });
    previewPlayerRef.current = player;
    setPreviewState('buffering');
    player.unlock();
    player.enqueue('preview');
    player.finishQueue();
  }

  const activeVoiceOption =
    ttsVoices && ttsVoices.length > 0
      ? (ttsVoices.find(v => v.id === (ttsVoice || ttsVoices[0]?.id)) ?? ttsVoices[0])
      : undefined;

  return (
    <div className="settings-section settings-section-grid">
      <div className="settings-section-label">
        <h2>
          <Sparkles size={17} /> Assistant
        </h2>
        <p>How replies are produced and what needs your approval.</p>
      </div>
      <div className="settings-body">
        <p>Routine saves follow each collection’s preference; sensitive changes always ask first.</p>
        {connected && ttsReady && ttsVoices && ttsVoices.length > 0 && onSelectTtsVoice && (
          <div className="field" style={{ marginTop: 14 }}>
            <label htmlFor="settings-briand-voice">Briand voice</label>
            <div className="settings-voice-row">
              <select
                id="settings-briand-voice"
                value={ttsVoice || ttsVoices[0]?.id || ''}
                onChange={event => {
                  previewPlayerRef.current?.stop();
                  setPreviewState('idle');
                  setPreviewError('');
                  onSelectTtsVoice(event.target.value);
                }}
              >
                {ttsVoices.map(v => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                    {v.tone ? ` · ${v.tone}` : ''}
                    {v.accent ? ` · ${v.accent}` : ''}
                  </option>
                ))}
              </select>
              {onPreviewTtsVoice && (
                <button
                  type="button"
                  className={`button secondary small${previewState !== 'idle' ? ' is-active' : ''}`}
                  onClick={toggleVoicePreview}
                >
                  {previewState === 'buffering' ? (
                    <LoaderCircle size={13} className="spin" />
                  ) : previewState === 'speaking' ? (
                    <Square size={12} fill="currentColor" />
                  ) : (
                    <Volume2 size={14} />
                  )}
                  {previewState === 'buffering' ? 'Loading…' : previewState === 'speaking' ? 'Stop' : 'Preview'}
                </button>
              )}
            </div>
            <p className="field-hint">
              {activeVoiceOption?.tone
                ? `${activeVoiceOption.tone}${activeVoiceOption.accent ? ` (${activeVoiceOption.accent})` : ''} · `
                : ''}
              Used for Read Aloud and Voice Mode. Saved in this browser.
            </p>
            {previewError && <p className="inline-error">{previewError}</p>}
          </div>
        )}
        {(model || (models && MODEL_ROLE_LABELS.some(([key]) => models[key]))) && (
          <details className="settings-details">
            <summary>Model details</summary>
            {model && (
              <p className="field-hint">
                Default reply model: <code>{model}</code>
              </p>
            )}
            {models && MODEL_ROLE_LABELS.some(([key]) => models[key]) && (
              <ul className="settings-model-list">
                {MODEL_ROLE_LABELS.filter(([key]) => models[key]).map(([key, label]) => (
                  <li key={key}>
                    <span>{label}</span> <code>{models[key]}</code>
                  </li>
                ))}
              </ul>
            )}
          </details>
        )}
      </div>
    </div>
  );
}
