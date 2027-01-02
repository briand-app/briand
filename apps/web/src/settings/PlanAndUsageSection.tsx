import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, ExternalLink, Gauge, HardDrive, LoaderCircle, Lock, RefreshCw, Ticket } from 'lucide-react';
import type { AccountOverviewResponse } from '../api';
import { browserBackground } from '../background-client';
import { errorText } from '../error-text';
import { retrySignInNow } from '../inference-auth';
import {
  clearPendingAiRedeem,
  createStorageHandoff,
  getPendingAiRedeem,
  hasPendingBriandReplay,
  redeemBriandPlan,
  setPendingAiRedeem,
  type BlindToken,
  type StorageHandoffResult,
} from '../mint';
import { CopyButton } from '../shared/ui';
import { formatResetCountdown, formatStorageUsage, type AccountUsageController } from '../shell/useAccountUsage';
import { bucketStatusLabel, bucketTone } from '../shell/UsagePopover';
import { describeInviteScopes, redeemPlanTokenOnGateway, useInviteCodePreview } from '../shell/useOnboardingInvite';
import { DEFAULT_WALLET_URL } from '../wallet-config';

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  return Number.isFinite(ts)
    ? new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
    : '—';
}

export function PlanAndUsageSection({
  ownerDid,
  usage,
  onApplied,
}: {
  ownerDid: string;
  usage: AccountUsageController;
  onApplied?: (overview: AccountOverviewResponse) => void;
}) {
  const { overview, loading, error, storage, applyOverview, refresh, refreshStorage } = usage;
  const [applying, setApplying] = useState(false);
  const [successNote, setSuccessNote] = useState('');
  const [storageHandoff, setStorageHandoff] = useState<StorageHandoffResult | null>(null);
  const [pendingToken, setPendingToken] = useState<BlindToken | null>(() => getPendingAiRedeem(undefined, ownerDid));
  const [canClearPending, setCanClearPending] = useState(false);
  const inFlightRef = useRef(false);
  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;

  const invite = useInviteCodePreview({
    onDraftChange: () => {
      setSuccessNote('');
      setStorageHandoff(null);
    },
  });

  useEffect(() => {
    setPendingToken(getPendingAiRedeem(undefined, ownerDid));
  }, [ownerDid, overview]);
  useEffect(() => {
    setCanClearPending(false);
  }, [ownerDid]);

  async function handleFinishPending() {
    if (inFlightRef.current || applying) return;
    const token = getPendingAiRedeem(undefined, ownerDid);
    if (!token) {
      setPendingToken(null);
      return;
    }
    if (!token.ownerDid) setPendingAiRedeem({ ...token, ownerDid });
    inFlightRef.current = true;
    setApplying(true);
    invite.setError('');
    setSuccessNote('');
    try {
      const res = await redeemPlanTokenOnGateway(ownerDid, token);
      if (ownerRef.current !== ownerDid) return;
      clearPendingAiRedeem(undefined, ownerDid);
      setPendingToken(null);
      setCanClearPending(false);
      applyOverview(res.overview);
      onApplied?.(res.overview);
      retrySignInNow();
      void browserBackground.ensureReady().catch(() => {});
      setSuccessNote('Your 13-week Briand AI plan is active.');
    } catch (err) {
      if (ownerRef.current !== ownerDid) return;
      setPendingToken(getPendingAiRedeem(undefined, ownerDid));
      setCanClearPending(true);
      invite.setError(errorText(err));
    } finally {
      inFlightRef.current = false;
      setApplying(false);
    }
  }

  async function handleRedeemInvite(event: FormEvent) {
    event.preventDefault();
    if (inFlightRef.current || applying) return;
    const existing = getPendingAiRedeem(undefined, ownerDid);
    if (existing) {
      setPendingToken(existing);
      invite.setError('Finish applying your pending plan activation above before redeeming another invite.');
      return;
    }
    const candidate = invite.trimmed;
    if (!candidate) {
      invite.setError('Enter an invite code first.');
      return;
    }

    inFlightRef.current = true;
    setApplying(true);
    invite.setError('');
    setSuccessNote('');
    setStorageHandoff(null);
    try {
      const checked =
        invite.preview && invite.matchesConfirmed
          ? { code: invite.confirmedCode, preview: invite.preview }
          : await invite.check(candidate);
      if (ownerRef.current !== ownerDid || !checked) return;

      const hasBriand =
        (checked.preview.scopes.briand?.remainingUses ?? 0) > 0 || (await hasPendingBriandReplay(checked.code));
      if (ownerRef.current !== ownerDid) return;
      const hasStorage = (checked.preview.scopes.storage?.remainingUses ?? 0) > 0;
      if (!hasBriand && !hasStorage) {
        invite.setError('That invite code has already been used.');
        return;
      }

      const handoff = hasStorage ? await createStorageHandoff(checked.code) : null;
      if (ownerRef.current !== ownerDid) return;
      if (handoff) setStorageHandoff(handoff);

      if (hasBriand) {
        const token = await redeemBriandPlan(checked.code, { ownerDid });
        if (ownerRef.current !== ownerDid) return;
        setPendingToken(getPendingAiRedeem(undefined, ownerDid));
        const res = await redeemPlanTokenOnGateway(ownerDid, token);
        if (ownerRef.current !== ownerDid) return;
        clearPendingAiRedeem(undefined, ownerDid);
        setPendingToken(null);
        setCanClearPending(false);
        applyOverview(res.overview);
        onApplied?.(res.overview);
        retrySignInNow();
        void browserBackground.ensureReady().catch(() => {});
        invite.reset('');
        setSuccessNote(
          handoff
            ? 'Your 13-week Briand AI plan is active. You can also apply the included 1 GB storage in Enbox Wallet below.'
            : 'Your 13-week Briand AI plan is active.',
        );
      } else if (handoff) {
        invite.reset('');
        setSuccessNote('Storage invite ready. Apply your included 1 GB storage in Enbox Wallet below.');
      } else {
        invite.setError('That invite code is invalid, already used, or expired.');
      }
    } catch (err) {
      if (ownerRef.current !== ownerDid) return;
      setPendingToken(getPendingAiRedeem(undefined, ownerDid));
      invite.setError(errorText(err));
    } finally {
      inFlightRef.current = false;
      setApplying(false);
    }
  }

  const plan = overview?.plan;
  const planPill = !overview
    ? null
    : overview.suspended
      ? { tone: 'danger', label: 'Account paused' }
      : plan?.active
        ? { tone: 'success', label: `Week ${plan.weekNumber} of ${plan.totalWeeks}` }
        : plan?.vmSeatActive
          ? { tone: 'warn', label: 'AI plan ended' }
          : { tone: 'warn', label: 'Inactive' };

  const buckets = overview
    ? [
        { key: 'privateAi', label: 'Private AI', bucket: overview.usage.privateAi },
        { key: 'imageGen', label: 'Images', bucket: overview.usage.imageGen },
        { key: 'videoGen', label: 'Videos', bucket: overview.usage.videoGen },
      ]
    : [];
  const previewItems = invite.preview ? describeInviteScopes(invite.preview) : [];

  return (
    <div className="settings-section settings-section-grid">
      <div className="settings-section-label">
        <h2>
          <Gauge size={17} /> Plan &amp; Usage
        </h2>
        <p>Track weekly allowances, storage, and redeem invite codes.</p>
      </div>
      <div className="settings-body">
        {loading && !overview && !error && (
          <p className="field-hint" role="status" style={{ marginTop: 0, marginBottom: 12 }}>
            <LoaderCircle size={13} className="spin" /> Loading your plan and usage…
          </p>
        )}
        {error && (
          <div className="error-banner" role="alert" style={{ marginBottom: 12 }}>
            <span>{error}</span>
            <div>
              <button
                type="button"
                onClick={() => {
                  retrySignInNow();
                  void refresh();
                }}
              >
                Retry
              </button>
            </div>
          </div>
        )}

        {overview && plan && planPill && (
          <>
            <div className="overview-head-row">
              <span className={`pill ${planPill.tone}`}>{planPill.label}</span>
              {plan.active && plan.weekResetsAt && (
                <span className="field-hint" style={{ margin: 0 }}>
                  {formatResetCountdown(plan.weekResetsAt)} ({formatDate(plan.weekResetsAt)})
                </span>
              )}
              <button
                type="button"
                className="button ghost small"
                style={{ marginLeft: 'auto' }}
                disabled={loading}
                onClick={() => {
                  void refresh();
                  void refreshStorage();
                }}
              >
                {loading ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />} Refresh
              </button>
            </div>

            <div className="overview-metrics">
              <div className="overview-metric-card">
                <span className="overview-metric-label">AI plan</span>
                <strong className="overview-metric-value">
                  {plan.active ? `Week ${plan.weekNumber} of ${plan.totalWeeks}` : 'Ended'}
                </strong>
                <small className="overview-metric-sub">
                  {plan.aiExpiresAt ? `Ends ${formatDate(plan.aiExpiresAt)}` : 'Redeem an invite below to activate'}
                </small>
              </div>
              <div className="overview-metric-card">
                <span className="overview-metric-label">Workspace access</span>
                <strong className="overview-metric-value">{plan.vmSeatActive ? 'Active' : 'Inactive'}</strong>
                <small className="overview-metric-sub">
                  {plan.vmSeatExpiresAt
                    ? `Through ${formatDate(plan.vmSeatExpiresAt)} (Chats, Library, Files & MCP)`
                    : 'Included with your Briand plan'}
                </small>
              </div>
            </div>

            <div className="usage-buckets-grid">
              {buckets.map(({ key, label, bucket }) => {
                const pct = Math.max(0, Math.min(100, Math.round(bucket.percent)));
                const tone = bucketTone(bucket);
                const status = bucketStatusLabel(bucket);
                const resetLabel = plan.active ? formatResetCountdown(bucket.resetsAt ?? plan.weekResetsAt) : null;
                return (
                  <div className="overview-metric-card" key={key}>
                    <div className="usage-bar-meta">
                      <span className="overview-metric-label">{label}</span>
                      {status && <span className={`usage-status-tag ${tone}`}>{status}</span>}
                    </div>
                    <strong className="overview-metric-value">{Math.round(bucket.percent)}%</strong>
                    <div className={`overview-progress ${tone}`} aria-hidden="true">
                      <span style={{ width: `${pct}%` }} />
                    </div>
                    <small className="overview-metric-sub">
                      {bucket.inBuffer
                        ? 'In completion buffer for active work'
                        : bucket.exhausted
                          ? resetLabel
                            ? `Weekly limit reached · ${resetLabel}`
                            : 'Weekly limit reached'
                          : (resetLabel ?? 'Resets weekly while plan is active')}
                    </small>
                  </div>
                );
              })}
            </div>

            <div className="overview-storage-row">
              <div>
                <span className="overview-metric-label">
                  <HardDrive size={13} aria-hidden="true" /> Enbox Node Storage
                </span>
                <strong className="overview-storage-value">{formatStorageUsage(storage)}</strong>
              </div>
              <a
                className="button secondary small"
                href={`${DEFAULT_WALLET_URL}/storage`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Manage storage in Enbox Wallet <ExternalLink size={13} />
              </a>
            </div>

            <div className="overview-support-row">
              <div>
                <span className="overview-metric-label">Support ID</span>
                <code data-testid="support-id-value">{overview.accountId}</code>
              </div>
              <CopyButton text={overview.accountId} label="Copy Support ID" />
            </div>
          </>
        )}

        <div className="invite-redeem-card">
          <div className="invite-redeem-head">
            <strong>
              <Ticket size={15} aria-hidden="true" /> Renew / Enter invite code
            </strong>
          </div>

          {pendingToken && (
            <div className="invite-recovery-box" role="status">
              <span>A redeemed Briand plan token is waiting to finish activating on your account.</span>
              <div className="invite-actions-row">
                <button
                  type="button"
                  className="button primary small"
                  disabled={applying}
                  onClick={() => void handleFinishPending()}
                >
                  {applying ? <LoaderCircle size={13} className="spin" /> : null} Finish applying
                </button>
                {canClearPending && (
                  <button
                    type="button"
                    className="button ghost small"
                    disabled={applying}
                    onClick={() => {
                      clearPendingAiRedeem(undefined, ownerDid);
                      setPendingToken(null);
                      setCanClearPending(false);
                      invite.setError('');
                    }}
                  >
                    Clear pending
                  </button>
                )}
              </div>
            </div>
          )}

          <form className="invite-redeem-form" onSubmit={e => void handleRedeemInvite(e)}>
            <div className="invite-input-row">
              <input
                aria-label="Invite code"
                type="text"
                value={invite.draft}
                disabled={applying || Boolean(pendingToken)}
                onChange={e => invite.setDraft(e.target.value)}
                placeholder="ENBOX-XXXX-XXXX"
                autoComplete="off"
                spellCheck={false}
              />
              <button
                type="button"
                className="button secondary small"
                disabled={applying || invite.checking || !invite.trimmed || Boolean(pendingToken)}
                onClick={() => void invite.check()}
              >
                {invite.checking ? <LoaderCircle size={13} className="spin" /> : 'Check'}
              </button>
              <button
                type="submit"
                className="button primary small"
                disabled={applying || invite.checking || !invite.trimmed || Boolean(pendingToken)}
              >
                {applying ? <LoaderCircle size={13} className="spin" /> : 'Redeem'}
              </button>
            </div>

            {previewItems.length > 0 && (
              <ul className="onboarding-included-list" role="status">
                {previewItems.map(item => (
                  <li key={item}>
                    <Check size={14} aria-hidden="true" /> {item}
                  </li>
                ))}
              </ul>
            )}

            {invite.error && (
              <p className="inline-error" role="alert">
                {invite.error}
              </p>
            )}
            {successNote && (
              <p className="inline-notice" role="status">
                {successNote}
              </p>
            )}

            {storageHandoff && (
              <div className="invite-actions-row">
                <a
                  className="button primary small"
                  href={`${DEFAULT_WALLET_URL}/storage?st=${encodeURIComponent(storageHandoff.handoffId)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Apply included 1 GB storage in Wallet <ExternalLink size={13} />
                </a>
              </div>
            )}

            <span className="invite-privacy-note">
              <Lock size={12} aria-hidden="true" /> Invite redemption uses blind signatures so your invite stays
              unlinkable to your identity.
            </span>
          </form>
        </div>
      </div>
    </div>
  );
}
