import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, LoaderCircle, Lock, Ticket, Wallet, X } from 'lucide-react';
import { ApiError } from '../api';
import { describeBackgroundStage, type BackgroundSetupStage } from '../background-client';
import { InviteRedeemCard } from './InviteRedeemCard';
import { planStarterPack, previewMintInvite, setPendingInviteCode, type InvitePreview } from '../mint-client';
import { errorText, isEntitlementErrorCode, isRenewalRequiredError, isTenantInactiveError } from '../shared/ui';
import { DEFAULT_WALLET_URL } from '../wallet-config';

export type OnboardingConnectIntent =
  { mode: 'starter'; inviteCode?: string | null; invitePreview?: InvitePreview | null } | { mode: 'signin' };

export interface OnboardingFlowProps {
  initializing: boolean;
  connected: boolean;
  ownerDid?: string;
  preparingStorage?: boolean;
  walletConnecting: boolean;
  workspacePhase: 'idle' | 'connecting' | 'ready' | 'error';
  workspaceStage?: BackgroundSetupStage;
  workspaceError?: string;
  workspaceErrorCode?: string;
  loadingData?: boolean;
  cancelledNote?: string;
  justConnected: boolean;
  pendingInviteCode?: string | null;
  pendingInvitePreview?: InvitePreview | null;
  onboardingCreditsReady?: number;
  storageAlreadySplit?: boolean;
  applyingInvite?: boolean;
  inviteAppliedNote?: string;
  inviteApplyError?: string;
  onPendingInviteChange?(code: string | null): void;
  onPendingInvitePreviewChange?(preview: InvitePreview | null): void;
  onConnect(intent?: OnboardingConnectIntent): void;
  onConnectWithoutInvite?(): void;
  onRetryInvite?(): void;
  onDismissInviteError?(): void;
  onRetryWorkspace(): void;
  onRenewWallet?(): void;
  onDisconnect?(): void;
  onOpenSettings?(): void;
  onDismissReady(): void;
}

export function OnboardingFlow({
  initializing,
  connected,
  ownerDid,
  preparingStorage = false,
  walletConnecting,
  workspacePhase,
  workspaceStage,
  workspaceError,
  workspaceErrorCode,
  loadingData,
  cancelledNote,
  justConnected,
  pendingInviteCode,
  pendingInvitePreview,
  onboardingCreditsReady = 0,
  storageAlreadySplit = false,
  applyingInvite = false,
  inviteAppliedNote = '',
  inviteApplyError = '',
  onPendingInviteChange,
  onPendingInvitePreviewChange,
  onConnect,
  onConnectWithoutInvite,
  onRetryInvite,
  onDismissInviteError,
  onRetryWorkspace,
  onRenewWallet,
  onDisconnect,
  onOpenSettings,
  onDismissReady,
}: OnboardingFlowProps) {
  const [elapsedSec, setElapsedSec] = useState(0);
  // Keep user-typed draft text separate from confirmed invite state so edits never trigger
  // auto-validation or clobber unresolved storage handoffs.
  const [inviteDraft, setInviteDraft] = useState(() => pendingInviteCode ?? '');
  const [confirmedCode, setConfirmedCode] = useState(() =>
    pendingInvitePreview?.valid && pendingInviteCode ? pendingInviteCode.trim() : '',
  );
  const [localPreview, setLocalPreview] = useState<InvitePreview | null>(pendingInvitePreview ?? null);
  const [inviteChecking, setInviteChecking] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const lastAutoCheckedRef = useRef<string | null>(null);
  const lastSyncedIncomingRef = useRef<string>(pendingInviteCode?.trim() ?? '');
  const inviteDraftRef = useRef<string>(inviteDraft);
  inviteDraftRef.current = inviteDraft;
  const checkSeqRef = useRef(0);

  const trimmedDraft = inviteDraft.trim();
  const draftMatchesConfirmed = Boolean(trimmedDraft) && trimmedDraft === confirmedCode;
  const invitePreview = draftMatchesConfirmed
    ? (localPreview ??
      (pendingInvitePreview && pendingInviteCode?.trim() === confirmedCode ? pendingInvitePreview : null))
    : null;
  const preConnectBusy = preparingStorage || walletConnecting;

  useEffect(() => {
    if (!applyingInvite && workspacePhase !== 'connecting') {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [applyingInvite, workspacePhase]);

  useEffect(() => {
    const incoming = pendingInviteCode?.trim() ?? '';
    if (incoming && incoming !== lastSyncedIncomingRef.current) {
      lastSyncedIncomingRef.current = incoming;
      setInviteDraft(incoming);
    } else if (!incoming) {
      lastSyncedIncomingRef.current = '';
    }
  }, [pendingInviteCode]);

  const verifyInviteCode = useCallback(
    async (overrideCode?: string): Promise<{ code: string; preview: InvitePreview } | null> => {
      const trimmed = (overrideCode ?? inviteDraftRef.current).trim();
      if (!trimmed) {
        setInviteError('Enter an invite code first.');
        return null;
      }
      const seq = ++checkSeqRef.current;
      setInviteChecking(true);
      setInviteError('');
      try {
        const preview = await previewMintInvite(trimmed);
        if (seq !== checkSeqRef.current || inviteDraftRef.current.trim() !== trimmed) return null;
        if (!preview.valid || preview.remainingUses <= 0) {
          setLocalPreview(null);
          setConfirmedCode('');
          onPendingInvitePreviewChange?.(null);
          setPendingInviteCode(null);
          onPendingInviteChange?.(null);
          setInviteError('That invite code is invalid, already used, or expired.');
          return null;
        }
        setLocalPreview(preview);
        setConfirmedCode(trimmed);
        lastSyncedIncomingRef.current = trimmed;
        onPendingInvitePreviewChange?.(preview);
        setPendingInviteCode(trimmed);
        onPendingInviteChange?.(trimmed);
        return { code: trimmed, preview };
      } catch (err) {
        if (seq !== checkSeqRef.current || inviteDraftRef.current.trim() !== trimmed) return null;
        setLocalPreview(null);
        setConfirmedCode('');
        onPendingInvitePreviewChange?.(null);
        setInviteError(errorText(err));
        return null;
      } finally {
        if (seq === checkSeqRef.current) {
          setInviteChecking(false);
        }
      }
    },
    [onPendingInviteChange, onPendingInvitePreviewChange],
  );

  // Auto-check a deep-linked or prefilled invite code at most once.
  useEffect(() => {
    const candidate = pendingInviteCode?.trim();
    if (
      connected ||
      !candidate ||
      inviteDraftRef.current.trim() !== candidate ||
      invitePreview?.valid ||
      inviteChecking ||
      lastAutoCheckedRef.current === candidate
    ) {
      return;
    }
    lastAutoCheckedRef.current = candidate;
    void verifyInviteCode(candidate);
  }, [connected, pendingInviteCode, invitePreview, inviteChecking, verifyInviteCode]);

  async function handleStarterContinue() {
    if (preConnectBusy || inviteChecking) return;
    const currentDraft = inviteDraftRef.current.trim();
    if (!currentDraft && (onboardingCreditsReady > 0 || storageAlreadySplit)) {
      onConnect({ mode: 'starter', inviteCode: null, invitePreview: null });
      return;
    }
    if (invitePreview?.valid && draftMatchesConfirmed && confirmedCode === currentDraft) {
      onConnect({ mode: 'starter', inviteCode: confirmedCode, invitePreview });
      return;
    }
    const checked = await verifyInviteCode(currentDraft);
    if (checked?.preview.valid && inviteDraftRef.current.trim() === checked.code) {
      onConnect({ mode: 'starter', inviteCode: checked.code, invitePreview: checked.preview });
    }
  }

  if (initializing && !connected) {
    return (
      <section className="onboarding-card onboarding-initializing" aria-label="Checking session" role="status">
        <LoaderCircle size={18} className="spin" aria-hidden="true" />
        <div>
          <strong>Checking your Enbox Wallet session…</strong>
          <p>Looking for an active sign-in in this browser.</p>
        </div>
      </section>
    );
  }

  if (!connected) {
    const starterPlan = invitePreview?.valid ? planStarterPack(invitePreview.credits, 2) : null;
    const hasStarterReady = onboardingCreditsReady > 0 || storageAlreadySplit || Boolean(trimmedDraft);

    return (
      <section className="onboarding-card" aria-label="Get started with Briand">
        <ol className="onboarding-steps">
          <li className={`onboarding-step${!preConnectBusy ? ' is-active' : ''}`}>
            <span className="onboarding-step-num" aria-hidden="true">
              1
            </span>
            <div>
              <strong>Enter invite code</strong>
              <p>Funds your cloud Enbox Node storage, Briand Workspace, and AI credits.</p>
            </div>
          </li>
          <li className={`onboarding-step${preConnectBusy ? ' is-active' : ''}`}>
            <span className="onboarding-step-num" aria-hidden="true">
              {preConnectBusy ? <LoaderCircle size={14} className="spin" /> : '2'}
            </span>
            <div>
              <strong>Create or connect wallet</strong>
              <p>Opens Enbox Wallet in a window or on your phone. Setup takes under a minute.</p>
            </div>
          </li>
          <li className="onboarding-step">
            <span className="onboarding-step-num" aria-hidden="true">
              3
            </span>
            <div>
              <strong>Start chatting</strong>
              <p>Briand asks before saving anything new. Change access anytime.</p>
            </div>
          </li>
        </ol>

        <div className="onboarding-invite-hero">
          <div className="onboarding-invite-heading">
            <Ticket size={15} aria-hidden="true" />
            <span>Start with your invite code</span>
          </div>
          <p className="onboarding-invite-sub">
            One code covers your encrypted Enbox Node storage, 30-day Workspace Pass, and AI credits.
          </p>

          {(onboardingCreditsReady > 0 || storageAlreadySplit) && !pendingInviteCode ? (
            <p className="inline-notice" role="status">
              <Check size={14} aria-hidden="true" /> Cloud storage credits prepared for your wallet — connect below to
              finish setting up your Briand account.
            </p>
          ) : (
            <>
              <div className="invite-input-row">
                <input
                  aria-label="Invite code"
                  type="text"
                  value={inviteDraft}
                  disabled={preConnectBusy}
                  onChange={e => {
                    const next = e.target.value;
                    setInviteDraft(next);
                    inviteDraftRef.current = next;
                    setInviteError('');
                    if (next.trim() !== confirmedCode) {
                      checkSeqRef.current += 1;
                      setInviteChecking(false);
                      setLocalPreview(null);
                      setConfirmedCode('');
                      lastSyncedIncomingRef.current = '';
                      onPendingInvitePreviewChange?.(null);
                      if (pendingInviteCode) {
                        setPendingInviteCode(null);
                        onPendingInviteChange?.(null);
                      }
                    }
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && trimmedDraft && !inviteChecking && !preConnectBusy) {
                      e.preventDefault();
                      void verifyInviteCode();
                    }
                  }}
                  placeholder="ENBOX-XXXX-XXXX"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="button secondary small"
                  disabled={inviteChecking || preConnectBusy || !trimmedDraft}
                  onClick={() => void verifyInviteCode()}
                >
                  {inviteChecking ? <LoaderCircle size={13} className="spin" /> : 'Check'}
                </button>
              </div>

              {starterPlan && (
                <div className="onboarding-included" role="status">
                  <div className="onboarding-included-title">
                    <span>What&apos;s included</span>
                    <span>
                      {invitePreview!.credits} credits · ${(invitePreview!.credits * 0.25).toFixed(2)}
                    </span>
                  </div>
                  <ul className="onboarding-included-list">
                    {starterPlan.storageMbPerNode > 0 && (
                      <li>
                        <Check size={14} aria-hidden="true" /> {starterPlan.storageMbPerNode} MiB/yr across 2 cloud
                        Enbox Nodes
                      </li>
                    )}
                    {starterPlan.briand.vmDaysAdded > 0 && (
                      <li>
                        <Check size={14} aria-hidden="true" /> {starterPlan.briand.vmDaysAdded}-day Workspace Pass
                      </li>
                    )}
                    {starterPlan.briand.llmUsdAdded > 0 && (
                      <li>
                        <Check size={14} aria-hidden="true" /> ${starterPlan.briand.llmUsdAdded.toFixed(2)} AI credits
                      </li>
                    )}
                  </ul>
                </div>
              )}

              {inviteError && (
                <p className="inline-error" role="alert">
                  {inviteError}
                </p>
              )}
            </>
          )}

          {preparingStorage && (
            <p className="onboarding-status" role="status">
              <LoaderCircle size={15} className="spin" aria-hidden="true" />
              <span>Preparing cloud storage credits for your wallet…</span>
            </p>
          )}

          {!preparingStorage && walletConnecting && (
            <p className="onboarding-status" role="status">
              <LoaderCircle size={15} className="spin" aria-hidden="true" />
              <span>
                Waiting for Enbox Wallet… Finish creating or approving in the window that opened or on your phone.
              </span>
            </p>
          )}

          {!preConnectBusy && cancelledNote && (
            <p className="onboarding-note" role="status">
              {cancelledNote}
            </p>
          )}

          <div className="onboarding-cta-row">
            <button
              type="button"
              className="button primary connect-cta"
              disabled={preConnectBusy || inviteChecking || !hasStarterReady}
              onClick={() => void handleStarterContinue()}
            >
              {preparingStorage ? (
                <>
                  <LoaderCircle size={16} className="spin" /> Preparing storage credits…
                </>
              ) : walletConnecting ? (
                <>
                  <LoaderCircle size={16} className="spin" /> Opening Enbox Wallet…
                </>
              ) : (
                <>
                  <Wallet size={16} /> Create or connect Enbox Wallet
                </>
              )}
            </button>
            <p className="onboarding-assurance">
              <Lock size={13} aria-hidden="true" /> Stored in your Enbox Node — you own it, can move it anytime, and can
              revoke Briand&apos;s access.
            </p>
          </div>
        </div>

        <div className="onboarding-alt-row">
          <span>Already have an Enbox Wallet?</span>
          <button
            type="button"
            className="button secondary small"
            disabled={preConnectBusy}
            onClick={() => {
              checkSeqRef.current += 1;
              setInviteChecking(false);
              setInviteDraft('');
              setConfirmedCode('');
              setInviteError('');
              setLocalPreview(null);
              if (onConnectWithoutInvite) onConnectWithoutInvite();
              else onConnect();
            }}
          >
            Sign in with Enbox Wallet
          </button>
        </div>

        <details className="onboarding-details">
          <summary>
            What happens when I click connect? <ChevronDown size={14} className="chevron" aria-hidden="true" />
          </summary>
          <ul>
            <li>
              <strong>Choose how to connect:</strong> Use Enbox Wallet in this browser (popup window) or scan a QR code
              on your phone and enter a 4-digit code.
            </li>
            <li>
              <strong>New to Enbox?</strong> Choose <em>Create wallet</em> in the browser popup or scan the QR code on
              your phone — your invite automatically funds cloud storage so setup finishes in one step.
            </li>
            <li>
              <strong>Scoped permissions:</strong> Briand asks only for its own workspace in your Enbox Node (chats,
              memories, apps, and profile). Briand’s private workspace and connected AI tools can read and update only
              collections you approve — and you can revoke access anytime.
            </li>
            <li>
              <strong>Need more capacity later?</strong> Add top-ups anytime in <em>Settings → Plan &amp; Credits</em>{' '}
              or your Enbox Wallet.
            </li>
          </ul>
        </details>
      </section>
    );
  }

  if (applyingInvite || workspacePhase === 'connecting') {
    const stageInfo = describeBackgroundStage(workspaceStage);
    return (
      <section className="onboarding-card is-progress" aria-label="Setting up workspace" role="status">
        <ol className="onboarding-progress-list">
          <li className="is-done">
            <span className="onboarding-step-num" aria-hidden="true">
              <Check size={14} />
            </span>
            <div>
              <strong>Enbox Wallet connected</strong>
            </div>
          </li>
          {(applyingInvite || inviteAppliedNote) && (
            <li className={applyingInvite ? 'is-active' : 'is-done'}>
              <span className="onboarding-step-num" aria-hidden="true">
                {applyingInvite ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}
              </span>
              <div>
                <strong>{applyingInvite ? 'Activating your starter pack…' : 'Starter pack active'}</strong>
                <p>{applyingInvite ? 'Applying your Workspace Pass and AI credits.' : inviteAppliedNote}</p>
              </div>
            </li>
          )}
          <li className={workspacePhase === 'connecting' ? 'is-active' : 'is-pending'}>
            <span className="onboarding-step-num" aria-hidden="true">
              {workspacePhase === 'connecting' ? <LoaderCircle size={14} className="spin" /> : '3'}
            </span>
            <div>
              <strong>
                {workspacePhase === 'connecting' ? stageInfo.title : 'Prepare your Briand workspace'}
                {workspacePhase === 'connecting' && elapsedSec >= 3 && (
                  <span className="onboarding-elapsed"> · {elapsedSec}s</span>
                )}
              </strong>
              <p>
                {workspacePhase === 'connecting'
                  ? stageInfo.detail
                  : 'Waiting for starter pack activation to complete.'}
              </p>
            </div>
          </li>
          <li className={loadingData ? 'is-active' : 'is-pending'}>
            <span className="onboarding-step-num" aria-hidden="true">
              {loadingData ? <LoaderCircle size={14} className="spin" /> : '4'}
            </span>
            <div>
              <strong>{loadingData ? 'Syncing your Enbox Node…' : 'Sync chats and memories'}</strong>
              <p>Loading your chats and memories from your Enbox Node.</p>
            </div>
          </li>
        </ol>
      </section>
    );
  }

  if (inviteApplyError) {
    return (
      <section className="onboarding-card is-error" role="alert">
        <div className="onboarding-error-body">
          <strong>Couldn&apos;t apply your starter invite yet</strong>
          <p>{inviteApplyError}</p>
        </div>
        <div className="onboarding-error-actions">
          {onRetryInvite && (
            <button type="button" className="button primary" onClick={onRetryInvite}>
              Retry applying invite
            </button>
          )}
          {onDismissInviteError && (
            <button type="button" className="button secondary" onClick={onDismissInviteError}>
              Continue without invite
            </button>
          )}
        </div>
      </section>
    );
  }

  if (workspacePhase === 'error') {
    const tenantInactive = isTenantInactiveError(workspaceError, workspaceErrorCode);
    const renewalRequired = isRenewalRequiredError(workspaceError, workspaceErrorCode);
    const showPlanCta =
      !tenantInactive && !renewalRequired && isEntitlementErrorCode(workspaceErrorCode) && !!onOpenSettings;
    const formattedWorkspaceError = workspaceError
      ? errorText(new ApiError(workspaceError, tenantInactive ? 403 : 500, [], workspaceErrorCode))
      : 'Check your connection and try again.';
    const heading = tenantInactive
      ? 'This identity’s Enbox Node isn’t active'
      : renewalRequired
        ? 'Wallet access needs renewing'
        : 'Couldn’t finish setting up your workspace';
    return (
      <section className="onboarding-card is-error" role="alert">
        <div className="onboarding-error-body">
          <strong>{heading}</strong>
          <p>{formattedWorkspaceError}</p>
        </div>
        <div className="onboarding-error-actions">
          {tenantInactive && onDisconnect && (
            <button type="button" className="button primary" onClick={onDisconnect}>
              Disconnect &amp; switch wallet
            </button>
          )}
          {tenantInactive && (
            <a className="button secondary" href={DEFAULT_WALLET_URL} target="_blank" rel="noreferrer">
              Open Enbox Wallet
            </a>
          )}
          {renewalRequired && onRenewWallet && (
            <button type="button" className="button primary" onClick={onRenewWallet}>
              Renew wallet access
            </button>
          )}
          {showPlanCta && (
            <button type="button" className="button primary" onClick={onOpenSettings}>
              Open Plan &amp; Credits
            </button>
          )}
          <button type="button" className="button secondary" onClick={onRetryWorkspace}>
            Retry connection
          </button>
        </div>
      </section>
    );
  }

  if (loadingData) {
    return (
      <div className="onboarding-syncing" role="status">
        <LoaderCircle size={15} className="spin" aria-hidden="true" />
        <span>Syncing your chats and memories from your Enbox Node…</span>
      </div>
    );
  }

  return (
    <>
      {(justConnected || inviteAppliedNote) && (
        <div className="onboarding-ready" role="status">
          <span className="onboarding-step-num" aria-hidden="true">
            <Check size={14} />
          </span>
          <span>
            <strong>Wallet connected.</strong>{' '}
            {inviteAppliedNote || 'You’re all set — ask anything below or pick a starter.'}
          </span>
          <button type="button" className="icon-button" aria-label="Dismiss welcome note" onClick={onDismissReady}>
            <X size={15} />
          </button>
        </div>
      )}
      {ownerDid && pendingInviteCode && !inviteAppliedNote && (
        <div className="onboarding-pending-invite">
          <InviteRedeemCard
            compact
            ownerDid={ownerDid}
            vmSeatActive={false}
            initialInviteCode={pendingInviteCode}
            onRedeemed={() => {
              setPendingInviteCode(null);
              onPendingInviteChange?.(null);
            }}
            onDismissPending={() => {
              setPendingInviteCode(null);
              onPendingInviteChange?.(null);
            }}
          />
        </div>
      )}
    </>
  );
}
