import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, RefreshCw, Shield, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { isConfidentialMode } from './config';
import { useConfidentialVerification } from './verifier';
import './confidential.css';

export function ConfidentialBadge({
  onRetry,
  compact = false,
}: {
  onRetry?(forceNew?: boolean): void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const state = useConfidentialVerification();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!isConfidentialMode()) return null;

  const meta =
    state.phase === 'active'
      ? { cls: 'is-active', label: compact ? 'Private' : 'Private session active', Icon: ShieldCheck, spin: false }
      : state.phase === 'failed'
        ? { cls: 'is-failed', label: 'Verification failed', Icon: ShieldAlert, spin: false }
        : state.phase === 'verifying'
          ? { cls: 'is-verifying', label: 'Verifying', Icon: LoaderCircle, spin: true }
          : { cls: 'is-idle', label: compact ? 'Private' : 'Private mode', Icon: Shield, spin: false };

  const Icon = meta.Icon;

  return (
    <div ref={wrapRef} className="confidential-badge-wrap" data-testid="confidential-badge">
      <button
        type="button"
        className={`confidential-badge ${meta.cls}${compact ? ' is-compact' : ''}`}
        aria-label={meta.label}
        aria-expanded={open}
        aria-live="polite"
        data-phase={state.phase}
        onClick={() => setOpen(v => !v)}
      >
        <Icon size={14} className={meta.spin ? 'spin' : undefined} aria-hidden="true" />
        <span>{meta.label}</span>
      </button>

      {open && (
        <div className="confidential-popover" role="dialog" aria-label="Confidential session verification details">
          <div className="confidential-popover-head">
            <strong>{meta.label}</strong>
            <button
              type="button"
              className="icon-button small"
              aria-label="Close details"
              onClick={() => setOpen(false)}
            >
              <X size={14} />
            </button>
          </div>
          {state.phase === 'failed' ? (
            <p className="inline-error" role="alert" style={{ margin: 0 }}>
              {state.error || 'Could not verify the private Intel TDX workspace.'}
            </p>
          ) : state.phase === 'active' ? (
            <p className="field-hint" style={{ margin: 0 }}>
              Verified offline in your browser against pinned release keys. Encrypted traffic runs directly between this
              tab and your isolated Intel TDX workspace.
            </p>
          ) : state.phase === 'verifying' ? (
            <p className="field-hint" style={{ margin: 0 }}>
              Checking hardware attestation, boot measurements, release signature, and clock sync before sharing keys.
            </p>
          ) : (
            <p className="field-hint" style={{ margin: 0 }}>
              Hardware attestation starts automatically once you sign in with your Enbox Wallet.
            </p>
          )}
          {(state.sessionId || state.mrOwner || state.buildFingerprint || state.clockSkewSeconds !== undefined) && (
            <dl className="confidential-kv">
              {state.sessionId && (
                <div>
                  <dt>Session</dt>
                  <dd>{state.sessionId}</dd>
                </div>
              )}
              {state.mrOwner && (
                <div>
                  <dt>Instance binding</dt>
                  <dd>{state.mrOwner}</dd>
                </div>
              )}
              {state.clockSkewSeconds !== undefined && (
                <div>
                  <dt>Clock offset</dt>
                  <dd>{state.clockSkewSeconds}s</dd>
                </div>
              )}
              {state.buildFingerprint && (
                <div>
                  <dt>Build fingerprint</dt>
                  <dd>{state.buildFingerprint}</dd>
                </div>
              )}
            </dl>
          )}
          {state.phase === 'failed' && onRetry && (
            <button
              type="button"
              className="button secondary small"
              onClick={() => {
                setOpen(false);
                onRetry(state.errorCode === 'IMAGE_TOO_OLD');
              }}
            >
              <RefreshCw size={13} />{' '}
              {state.errorCode === 'IMAGE_TOO_OLD' ? 'Restart on new version' : 'Retry verification'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
