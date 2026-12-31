import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronDown, LoaderCircle, Lock, LockKeyhole, Ticket, Wallet, X } from 'lucide-react';
import { ApiError } from '../api';
import { describeBackgroundStage, type BackgroundSetupStage } from '../background-client';
import {
  dismissBackgroundPromptForSession,
  useKeyLockerEnrollAction,
  useKeyLockerLiveStatus,
} from '../confidential/KeyLockerSettingsSection';
import { InviteRedeemCard } from './InviteRedeemCard';
import { planStarterPack, setPendingInviteCode, type InvitePreview } from '../mint';
import { useInviteCodePreview } from './useOnboardingInvite';
import { errorText, isEntitlementErrorCode, isRenewalRequiredError, isTenantInactiveError } from '../shared/ui';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import type { OnboardingConnectIntent } from './types';

export type { OnboardingConnectIntent };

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
  keyLockerReady?: boolean;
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
  onRetryWorkspace(forceNew?: boolean): void;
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
  keyLockerReady,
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
  const [backgroundDismissed, setBackgroundDismissed] = useState(false);
  const [backgroundEnabledNow, setBackgroundEnabledNow] = useState(false);
  const lastAutoCheckedRef = useRef<string | null>(null);
  const lastSyncedIncomingRef = useRef<string>(pendingInviteCode?.trim() ?? '');
  const { needsEnroll: keyLockerNeedsEnroll, needsReenroll: keyLockerNeedsReenroll } = useKeyLockerLiveStatus(
    connected ? ownerDid : undefined,
    keyLockerReady,
  );
  const keyLockerEnroll = useKeyLockerEnrollAction(ownerDid);

  // Keep user-typed draft text separate from confirmed invite state so edits never trigger
  // auto-validation or clobber unresolved storage handoffs.
  const invite = useInviteCodePreview({
    initialDraft: pendingInviteCode ?? '',
    initialConfirmedCode: pendingInvitePreview?.valid && pendingInviteCode ? pendingInviteCode.trim() : '',
    initialPreview: pendingInvitePreview ?? null,
    onInvalidate: () => {
      lastSyncedIncomingRef.current = '';
      onPendingInvitePreviewChange?.(null);
      if (pendingInviteCode) {
        setPendingInviteCode(null);
        onPendingInviteChange?.(null);
      }
    },
    onCheckError: error => {
      onPendingInvitePreviewChange?.(null);
      if (error.includes('invalid')) {
        setPendingInviteCode(null);
        onPendingInviteChange?.(null);
      }
    },
    onVerified: (code, preview) => {
      lastSyncedIncomingRef.current = code;
      onPendingInvitePreviewChange?.(preview);
      setPendingInviteCode(code);
      onPendingInviteChange?.(code);
    },
  });

  const invitePreview = invite.matchesConfirmed
    ? (invite.preview ??
      (pendingInvitePreview && pendingInviteCode?.trim() === invite.confirmedCode ? pendingInvitePreview : null))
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
      invite.syncDraft(incoming);
    } else if (!incoming) {
      lastSyncedIncomingRef.current = '';
    }
  }, [pendingInviteCode, invite.syncDraft]);

  // Auto-check a deep-linked or prefilled invite code at most once.
  useEffect(() => {
    const candidate = pendingInviteCode?.trim();
    if (
      connected ||
      !candidate ||
      invite.draftRef.current.trim() !== candidate ||
      invitePreview?.valid ||
      invite.checking ||
      lastAutoCheckedRef.current === candidate
    ) {
      return;
    }
    lastAutoCheckedRef.current = candidate;
    void invite.check(candidate);
  }, [connected, pendingInviteCode, invitePreview, invite.checking, invite.check, invite.draftRef]);

  async function handleStarterContinue() {
    if (preConnectBusy || invite.checking) return;
    const currentDraft = invite.draftRef.current.trim();
    if (!currentDraft && (onboardingCreditsReady > 0 || storageAlreadySplit)) {
      onConnect({ mode: 'starter', inviteCode: null, invitePreview: null });
      return;
    }
    if (invitePreview?.valid && invite.matchesConfirmed && invite.confirmedCode === currentDraft) {
      onConnect({ mode: 'starter', inviteCode: invite.confirmedCode, invitePreview });
      return;
    }
    const checked = await invite.check(currentDraft);
    if (checked?.preview.valid && invite.draftRef.current.trim() === checked.code) {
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
    const creditsPrepared = onboardingCreditsReady > 0 || storageAlreadySplit;
    const showPrepared = creditsPrepared && !pendingInviteCode;
    const hasStarterReady = creditsPrepared || Boolean(invite.trimmed);

    return (
      <section className="onboarding-card onboarding-start" aria-label="Get started with Briand">
        <div className="onboarding-invite-hero">
          <h2 className="onboarding-invite-heading">
            {showPrepared ? 'Finish setting up your wallet' : 'Start with your invite code'}
          </h2>
          {showPrepared ? (
            <p className="inline-notice" role="status">
              <Check size={14} aria-hidden="true" /> Your storage credits are ready. Connect your wallet to finish
              setup.
            </p>
          ) : (
            <>
              <p className="onboarding-invite-sub">
                Check your code to see what’s included. Enbox Wallet lets you sign in and control access to your data.
              </p>
              <div className="invite-input-row">
                <label className="invite-code">
                  <Ticket size={19} aria-hidden="true" />
                  <input
                    aria-label="Invite code"
                    type="text"
                    value={invite.draft}
                    disabled={preConnectBusy}
                    onChange={e => invite.setDraft(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && invite.trimmed && !invite.checking && !preConnectBusy) {
                        e.preventDefault();
                        void invite.check();
                      }
                    }}
                    placeholder="ENBOX-XXXX-XXXX"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                <button
                  type="button"
                  className="button secondary small"
                  aria-label="Check"
                  disabled={invite.checking || preConnectBusy || !invite.trimmed}
                  onClick={() => void invite.check()}
                >
                  {invite.checking ? <LoaderCircle size={13} className="spin" /> : 'Check'}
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

              {invite.error && (
                <p className="inline-error" role="alert">
                  {invite.error}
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
              disabled={preConnectBusy || invite.checking || !hasStarterReady}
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
                  Create or connect Enbox Wallet <ArrowRight size={17} />
                </>
              )}
            </button>
          </div>
        </div>

        <div className="onboarding-alt-row">
          <span>Already have an Enbox Wallet?</span>
          <button
            type="button"
            className={hasStarterReady ? 'button secondary' : 'button primary'}
            disabled={preConnectBusy}
            onClick={() => {
              invite.reset();
              if (onConnectWithoutInvite) onConnectWithoutInvite();
              else onConnect();
            }}
          >
            <Wallet size={17} /> Sign in with Enbox Wallet
          </button>
        </div>

        {!showPrepared && !invitePreview?.valid && (
          <p className="onboarding-request-link">
            Don&apos;t have an invite code?{' '}
            <a href="https://briand.app/#request-invite" target="_blank" rel="noopener noreferrer">
              Request an invite
            </a>
          </p>
        )}

        <details className="onboarding-details">
          <summary>
            How does sign-in work? <ChevronDown size={14} className="chevron" aria-hidden="true" />
          </summary>
          <ol>
            <li>
              <strong>Enter invite code.</strong> Check your code to see the storage, workspace time, and AI credits it
              covers. Already have a wallet? You can sign in without a code.
            </li>
            <li>
              <strong>Create or connect wallet.</strong> Open Enbox Wallet in this browser or scan the QR code with your
              phone. Choose <em>Create wallet</em> if you’re new. If prompted, match the 3 symbols shown in Briand.
            </li>
            <li>
              <strong>Start chatting.</strong> Briand’s private workspace and connected AI tools can read and update
              only collections you approve. You can remove access in your wallet at any time.
            </li>
          </ol>
          <p>
            Need more credits? Visit <em>Settings → Plan &amp; Credits</em> or open Enbox Wallet.
          </p>
        </details>
        <p className="onboarding-assurance">
          <Lock size={14} aria-hidden="true" /> Everything you save lives in your own Enbox Node.
        </p>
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
    const imageTooOld = !tenantInactive && !renewalRequired && workspaceErrorCode === 'IMAGE_TOO_OLD';
    const showPlanCta =
      !tenantInactive && !renewalRequired && isEntitlementErrorCode(workspaceErrorCode) && !!onOpenSettings;
    const formattedWorkspaceError = workspaceError
      ? errorText(new ApiError(workspaceError, tenantInactive ? 403 : 500, [], workspaceErrorCode))
      : 'Check your connection and try again.';
    const heading = tenantInactive
      ? 'This identity’s Enbox Node isn’t active'
      : renewalRequired
        ? 'Wallet access needs renewing'
        : imageTooOld
          ? 'Private workspace update required'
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
            <a className="button secondary" href={DEFAULT_WALLET_URL} target="_blank" rel="noopener noreferrer">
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
          <button type="button" className="button secondary" onClick={() => onRetryWorkspace(imageTooOld)}>
            {imageTooOld ? 'Restart on new version' : 'Retry connection'}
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

  const showBackgroundSetupStep = Boolean(justConnected && ownerDid && keyLockerNeedsEnroll && !backgroundDismissed);

  return (
    <>
      {showBackgroundSetupStep ? (
        <section
          className="onboarding-card onboarding-background-card"
          aria-label="Enable background access"
          data-testid="onboarding-background-setup"
        >
          <div className="onboarding-background-head">
            <span className="onboarding-step-num" aria-hidden="true">
              <LockKeyhole size={14} />
            </span>
            <div>
              <h3>
                {keyLockerNeedsReenroll ? 'Reconnect background access' : 'One last step: enable background access'}
              </h3>
              <p>
                Approve a narrower background permission in Enbox Wallet so scheduled routines, Memory cleanup, push
                alerts, and connected AI tools (Claude, ChatGPT, Cursor) keep working when your browser is closed.
              </p>
            </div>
          </div>
          {keyLockerEnroll.error && (
            <p className="inline-error" role="alert">
              {keyLockerEnroll.error}
            </p>
          )}
          <div className="onboarding-background-actions">
            <button
              type="button"
              className="button primary"
              data-testid="onboarding-enable-background-button"
              disabled={keyLockerEnroll.busy}
              onClick={() =>
                void keyLockerEnroll.enroll().then(ok => {
                  if (ok) setBackgroundEnabledNow(true);
                })
              }
            >
              {keyLockerEnroll.busy ? (
                <>
                  <LoaderCircle size={15} className="spin" /> Waiting for Enbox Wallet…
                </>
              ) : (
                <>
                  {keyLockerNeedsReenroll ? 'Reconnect background access' : 'Enable background access'}{' '}
                  <ArrowRight size={15} />
                </>
              )}
            </button>
            <button
              type="button"
              className="button ghost"
              disabled={keyLockerEnroll.busy}
              onClick={() => {
                setBackgroundDismissed(true);
                dismissBackgroundPromptForSession(ownerDid);
              }}
            >
              Not now
            </button>
          </div>
        </section>
      ) : (
        (justConnected || inviteAppliedNote || backgroundEnabledNow) && (
          <div className="onboarding-ready" role="status">
            <span className="onboarding-step-num" aria-hidden="true">
              <Check size={14} />
            </span>
            <span>
              <strong>{backgroundEnabledNow ? 'Background access active.' : 'Wallet connected.'}</strong>{' '}
              {backgroundEnabledNow
                ? 'Routines, Memory cleanup, push alerts, and connected AI tools will keep working even when your browser is closed.'
                : inviteAppliedNote || 'You’re all set — ask anything below or pick a starter.'}
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label="Dismiss welcome note"
              onClick={() => {
                setBackgroundEnabledNow(false);
                onDismissReady();
              }}
            >
              <X size={15} />
            </button>
          </div>
        )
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
