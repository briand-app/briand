import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Check, ExternalLink, LoaderCircle, Lock, Ticket, X } from 'lucide-react';
import type { AccountOverviewResponse } from '@briand/shared/account-overview';
import { API_BASE } from '../api';
import {
  DEFAULT_MINT_URL,
  INVITE_RECEIPT_EXPIRED_MESSAGE,
  MintProtocolError,
  PENDING_AI_REDEEM_KEY,
  PENDING_STORAGE_HANDOFF_KEY,
  buildWalletStorageClaimUrl,
  clearPendingAiRedeem,
  clearPendingStorageHandoffForOwner,
  ensureFreshStorageHandoffLink,
  getPendingAiRedeem,
  getPendingInviteCode,
  getPendingStorageHandoff,
  hasMatchingPreparedBatch,
  reconcileOnboardingStorageHandoff,
  redeemInviteForAccount,
  retryPendingAiRedeem,
  samePendingAiRedeem,
  samePendingStorageHandoff,
  setPendingInviteCode,
  subscribeInviteStateChanges,
  summarizeInviteGrants,
  type BlindToken,
  type PendingAiRedeem,
  type PendingStorageHandoff,
} from '../mint';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { errorText } from '../shared/ui';
import { formatPlanRedemptionNote, redeemBlindTokensOnGateway, useInviteCodePreview } from './useOnboardingInvite';

export interface InviteRedeemCardProps {
  ownerDid: string;
  mintUrl?: string;
  walletUrl?: string;
  initialInviteCode?: string | null;
  compact?: boolean;
  onRedeemed(overview?: AccountOverviewResponse): void;
  onDismissPending?: () => void;
}

export function InviteRedeemCard({
  ownerDid,
  mintUrl,
  walletUrl,
  initialInviteCode,
  compact = false,
  onRedeemed,
  onDismissPending,
}: InviteRedeemCardProps) {
  const activeMintUrl = (mintUrl || DEFAULT_MINT_URL).trim().replace(/\/+$/, '');
  const activeWalletUrl = (walletUrl || DEFAULT_WALLET_URL).trim().replace(/\/+$/, '');
  const [applying, setApplying] = useState(false);
  const [openingStorageLink, setOpeningStorageLink] = useState(false);
  const [clearingStorage, setClearingStorage] = useState(false);
  const [successNote, setSuccessNote] = useState('');
  const [pendingAi, setPendingAi] = useState<PendingAiRedeem | null>(() => getPendingAiRedeem(ownerDid));
  const [pendingStorage, setPendingStorage] = useState<PendingStorageHandoff | null>(() =>
    getPendingStorageHandoff(ownerDid),
  );
  const [storageBannerDismissed, setStorageBannerDismissed] = useState(false);
  const [clearablePending, setClearablePending] = useState<PendingAiRedeem | null>(null);
  const [confirmClearStorage, setConfirmClearStorage] = useState<PendingStorageHandoff | null>(null);
  const canClearPending = Boolean(clearablePending && samePendingAiRedeem(clearablePending, pendingAi));
  const canConfirmClearStorage = Boolean(
    confirmClearStorage && samePendingStorageHandoff(confirmClearStorage, pendingStorage),
  );
  const inFlightRef = useRef(false);
  const ownerDidRef = useRef(ownerDid);
  ownerDidRef.current = ownerDid;
  const clearableRef = useRef(clearablePending);
  clearableRef.current = clearablePending;
  const confirmClearStorageRef = useRef(confirmClearStorage);
  confirmClearStorageRef.current = confirmClearStorage;
  const pendingStorageRef = useRef(pendingStorage);
  pendingStorageRef.current = pendingStorage;

  const invite = useInviteCodePreview({
    initialDraft: (initialInviteCode ?? getPendingInviteCode() ?? '').trim(),
    mintUrl: activeMintUrl,
    onDraftChange: () => setSuccessNote(''),
  });
  const { setError } = invite;

  const syncLocalPending = useCallback((did: string) => {
    const nextAi = getPendingAiRedeem(did);
    const rawStorage = getPendingStorageHandoff(did);
    const nextStorage = rawStorage && !rawStorage.openerClaimed ? rawStorage : null;
    setPendingAi(nextAi);
    setPendingStorage(nextStorage);
    setClearablePending(current => (current && samePendingAiRedeem(current, nextAi) ? current : null));
    setConfirmClearStorage(current => (current && samePendingStorageHandoff(current, nextStorage) ? current : null));
    return { nextAi, nextStorage };
  }, []);

  useEffect(() => {
    syncLocalPending(ownerDid);
    setStorageBannerDismissed(false);
    setClearablePending(null);
    setConfirmClearStorage(null);
    setError('');
    setSuccessNote('');
  }, [ownerDid, syncLocalPending, setError]);

  useEffect(() => {
    if (!ownerDid) return;
    const handleInviteStateChange = () => {
      const hadStorage = Boolean(pendingStorageRef.current);
      const { nextAi, nextStorage } = syncLocalPending(ownerDid);
      if (clearableRef.current && !samePendingAiRedeem(clearableRef.current, nextAi)) {
        setClearablePending(null);
        setError('');
      }
      if (confirmClearStorageRef.current && !samePendingStorageHandoff(confirmClearStorageRef.current, nextStorage)) {
        setConfirmClearStorage(null);
        setError('');
      }
      if (hadStorage && !nextStorage) {
        setStorageBannerDismissed(false);
      }
    };
    const unsubscribe = subscribeInviteStateChanges(handleInviteStateChange);
    if (typeof window === 'undefined') return unsubscribe;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== PENDING_AI_REDEEM_KEY && event.key !== PENDING_STORAGE_HANDOFF_KEY) {
        return;
      }
      handleInviteStateChange();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onStorage);
    };
  }, [ownerDid, syncLocalPending, setError]);

  const redeemOnGateway = useCallback(
    (blindTokens: readonly BlindToken[], intentId: string) =>
      redeemBlindTokensOnGateway(ownerDid, blindTokens, intentId),
    [ownerDid],
  );

  useEffect(() => {
    const prefilled = (initialInviteCode ?? getPendingInviteCode() ?? '').trim();
    if (!prefilled) return;
    invite.syncDraft(prefilled);
    setSuccessNote('');
    void invite.check(prefilled);
  }, [initialInviteCode, invite.check, invite.syncDraft]);

  const grantSummary = useMemo(
    () =>
      invite.preview && (invite.preview.valid || invite.preview.resumable)
        ? summarizeInviteGrants(invite.preview.grants)
        : null,
    [invite.preview],
  );

  const storageClaimHref = useMemo(() => {
    if (!pendingStorage?.handoffToken) return null;
    const expMs = pendingStorage.expiresAt ? Date.parse(pendingStorage.expiresAt) : NaN;
    if (Number.isFinite(expMs) && expMs - Date.now() <= 60_000) return null;
    return buildWalletStorageClaimUrl(pendingStorage.handoffToken, activeWalletUrl);
  }, [pendingStorage, activeWalletUrl]);

  async function applyInvite(event: FormEvent) {
    event.preventDefault();
    if (inFlightRef.current || applying) return;
    const currentPending = getPendingAiRedeem(ownerDid);
    if (currentPending) {
      setPendingAi(currentPending);
      setError('Finish activating your pending plan above before redeeming another invite.');
      return;
    }
    const trimmed = invite.trimmed;
    if (!trimmed) {
      setError('Enter an invite code first.');
      return;
    }

    const activeOwner = ownerDid;
    const aiBefore = getPendingAiRedeem(activeOwner);
    const storageBefore = getPendingStorageHandoff(activeOwner);
    const hasCommittedNewPending = () => {
      const aiNow = getPendingAiRedeem(activeOwner);
      const storageNow = getPendingStorageHandoff(activeOwner);
      return (
        Boolean(aiNow && !samePendingAiRedeem(aiBefore, aiNow)) ||
        Boolean(storageNow && !samePendingStorageHandoff(storageBefore, storageNow))
      );
    };
    inFlightRef.current = true;
    setApplying(true);
    setError('');
    setSuccessNote('');
    try {
      const wasResumable = invite.resumable;
      if (wasResumable) {
        const stillResumable = await hasMatchingPreparedBatch(trimmed, activeMintUrl);
        if (ownerDidRef.current !== activeOwner || invite.draftRef.current.trim() !== trimmed) return;
        if (!stillResumable) {
          invite.invalidate();
          invite.refreshResumable();
          setError(INVITE_RECEIPT_EXPIRED_MESSAGE);
          return;
        }
      }

      let verifiedInfo = invite.preview;
      if (!verifiedInfo) {
        const checked = await invite.check(trimmed);
        if (ownerDidRef.current !== activeOwner || !checked) return;
        if (wasResumable && !checked.preview.resumable) {
          invite.invalidate();
          invite.refreshResumable();
          setError(INVITE_RECEIPT_EXPIRED_MESSAGE);
          return;
        }
        verifiedInfo = checked.preview;
      }

      const result = await redeemInviteForAccount({
        ownerDid: activeOwner,
        inviteCode: trimmed,
        inviteInfo: wasResumable ? { ...verifiedInfo, resumable: true } : verifiedInfo,
        apiBase: API_BASE || window.location.origin,
        mintUrl: activeMintUrl,
        walletUrl: activeWalletUrl,
        redeemOnGateway,
      });

      if (ownerDidRef.current !== activeOwner) return;
      syncLocalPending(activeOwner);
      invite.refreshResumable();
      invite.reset('');
      setPendingInviteCode(null);

      if (result.appliedAi && result.redeemed) {
        const aiNote = formatPlanRedemptionNote(result.redeemed.addedWeeks, result.redeemed.totalWeeks);
        if (result.storageHandoff) setStorageBannerDismissed(false);
        setSuccessNote(
          result.storageHandoff ? `${aiNote} Claim your 1 GB cloud storage in Enbox Wallet below.` : aiNote,
        );
        onRedeemed(result.overview);
      } else if (result.storageHandoff) {
        setStorageBannerDismissed(false);
        setSuccessNote('Cloud storage tokens are ready — open Enbox Wallet below to add 1 GB to your nodes.');
        onRedeemed(result.overview);
      }
    } catch (err) {
      if (ownerDidRef.current !== activeOwner) return;
      if (hasCommittedNewPending()) {
        invite.reset('');
      } else if (err instanceof MintProtocolError && err.code === 'InviteReceiptExpired') {
        invite.invalidate();
      }
      const { nextStorage } = syncLocalPending(activeOwner);
      if (nextStorage && !nextStorage.openerClaimed) {
        setStorageBannerDismissed(false);
      }
      invite.refreshResumable();
      setError(errorText(err));
    } finally {
      if (hasCommittedNewPending() && getPendingInviteCode() === trimmed) {
        setPendingInviteCode(null);
      }
      inFlightRef.current = false;
      setApplying(false);
    }
  }

  async function finishPendingAi() {
    if (inFlightRef.current || applying) return;
    const activeOwner = ownerDid;
    const attempted = getPendingAiRedeem(activeOwner);
    inFlightRef.current = true;
    setApplying(true);
    setError('');
    setSuccessNote('');
    try {
      const response = await retryPendingAiRedeem({ ownerDid: activeOwner, redeemOnGateway });
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalPending(activeOwner);
      setClearablePending(null);
      if (response) {
        setSuccessNote(formatPlanRedemptionNote(response.redeemed.addedWeeks, response.redeemed.totalWeeks));
        onRedeemed(response.overview);
      }
    } catch (err) {
      if (ownerDidRef.current !== activeOwner) return;
      const { nextAi } = syncLocalPending(activeOwner);
      setClearablePending(nextAi && samePendingAiRedeem(attempted, nextAi) ? nextAi : null);
      setError(errorText(err));
    } finally {
      inFlightRef.current = false;
      setApplying(false);
    }
  }

  async function clearPending() {
    if (inFlightRef.current || applying) return;
    const activeOwner = ownerDid;
    const expected = clearablePending ?? pendingAi;
    if (!expected) return;
    inFlightRef.current = true;
    setApplying(true);
    setError('');
    setSuccessNote('');
    try {
      const cleared = await clearPendingAiRedeem(activeOwner, expected);
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalPending(activeOwner);
      setClearablePending(null);
      if (!cleared) {
        setError('Pending activation changed in another tab. Review the current state before clearing.');
        return;
      }
      setSuccessNote('Cleared pending activation. You can redeem another invite now.');
    } catch (err) {
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalPending(activeOwner);
      setError(errorText(err));
    } finally {
      inFlightRef.current = false;
      setApplying(false);
    }
  }

  async function openWalletStorageClaim() {
    if (openingStorageLink) return;
    setOpeningStorageLink(true);
    setError('');
    try {
      const fresh = await ensureFreshStorageHandoffLink({
        ownerDid,
        apiBase: API_BASE || window.location.origin,
        walletUrl: activeWalletUrl,
      });
      const { nextStorage } = syncLocalPending(ownerDid);
      if (fresh?.walletClaimUrl) {
        window.open(fresh.walletClaimUrl, '_blank', 'noopener,noreferrer');
      } else if (!nextStorage) {
        setConfirmClearStorage(null);
        setStorageBannerDismissed(false);
        setSuccessNote('Cloud storage claimed in Enbox Wallet.');
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setOpeningStorageLink(false);
    }
  }

  async function checkOrDismissStorageHandoff() {
    const res = await reconcileOnboardingStorageHandoff({ ownerDid }).catch(() => ({
      found: true,
      claimed: false,
      pending: true,
    }));
    const { nextStorage } = syncLocalPending(ownerDid);
    if (res.claimed || !nextStorage || nextStorage.openerClaimed) {
      setConfirmClearStorage(null);
      setStorageBannerDismissed(false);
      return;
    }
    // Never delete unclaimed storage tokens locally — only hide the inline banner in this view
    // so tokens remain intact for reissuing a fresh Enbox Wallet link after link expiry.
    setConfirmClearStorage(null);
    setStorageBannerDismissed(true);
  }

  async function requestClearPendingStorage() {
    if (clearingStorage || applying) return;
    const activeOwner = ownerDid;
    setClearingStorage(true);
    setError('');
    setSuccessNote('');
    try {
      const res = await reconcileOnboardingStorageHandoff({ ownerDid: activeOwner }).catch(() => ({
        found: true,
        claimed: false,
        pending: true,
      }));
      if (ownerDidRef.current !== activeOwner) return;
      const { nextStorage } = syncLocalPending(activeOwner);
      if (res.claimed || !nextStorage) {
        setConfirmClearStorage(null);
        setStorageBannerDismissed(false);
        setSuccessNote('Cloud storage claimed in Enbox Wallet.');
        return;
      }
      setConfirmClearStorage(nextStorage);
    } finally {
      setClearingStorage(false);
    }
  }

  async function confirmClearPendingStorage() {
    if (clearingStorage || applying) return;
    const activeOwner = ownerDid;
    const expected = confirmClearStorage;
    if (!expected) return;
    setClearingStorage(true);
    setError('');
    setSuccessNote('');
    try {
      const cleared = await clearPendingStorageHandoffForOwner(activeOwner, expected);
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalPending(activeOwner);
      setConfirmClearStorage(null);
      if (!cleared) {
        setError('Pending storage handoff changed in another tab. Review the current state before clearing.');
        return;
      }
      setStorageBannerDismissed(false);
      setSuccessNote('Cleared pending cloud storage handoff. You can redeem another invite now.');
    } catch (err) {
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalPending(activeOwner);
      setError(errorText(err));
    } finally {
      setClearingStorage(false);
    }
  }

  return (
    <div className={`invite-redeem-card${compact ? ' is-compact' : ''}`}>
      <div className="invite-redeem-head">
        <strong>
          <Ticket size={15} aria-hidden="true" />
          {compact ? 'Apply your invite code' : 'Redeem an invite code'}
        </strong>
        {compact && onDismissPending && (
          <button
            type="button"
            className="icon-button"
            aria-label="Dismiss invite"
            onClick={() => {
              setPendingInviteCode(null);
              onDismissPending();
            }}
          >
            <X size={15} />
          </button>
        )}
      </div>

      {pendingAi && (
        <div className="invite-recovery-box" role="status" data-testid="pending-ai-redeem-box">
          <span>
            Your 13-week Private AI plan token is waiting to finish activating. Finish applying before redeeming another
            invite.
          </span>
          <div className="invite-recovery-actions">
            <button
              type="button"
              className="button primary small"
              disabled={applying}
              onClick={() => void finishPendingAi()}
            >
              {applying && <LoaderCircle size={13} className="spin" />} Finish applying
            </button>
            {canClearPending && (
              <button
                type="button"
                className="button secondary small"
                disabled={applying}
                onClick={() => void clearPending()}
              >
                Clear pending
              </button>
            )}
          </div>
        </div>
      )}

      {pendingStorage && !storageBannerDismissed && (
        <div className="invite-recovery-box" role="status" data-testid="pending-storage-handoff-box">
          <span>Your 1 GB cloud storage tokens are ready to claim in Enbox Wallet.</span>
          <div className="invite-recovery-actions">
            {storageClaimHref ? (
              <a
                className="button primary small"
                href={storageClaimHref}
                target="_blank"
                rel="noopener noreferrer"
                onClick={e => {
                  const expMs = pendingStorage.expiresAt ? Date.parse(pendingStorage.expiresAt) : NaN;
                  if (Number.isFinite(expMs) && expMs - Date.now() <= 60_000) {
                    e.preventDefault();
                    void openWalletStorageClaim();
                  }
                }}
              >
                Claim in Enbox Wallet <ExternalLink size={12} />
              </a>
            ) : (
              <button
                type="button"
                className="button primary small"
                disabled={openingStorageLink}
                onClick={() => void openWalletStorageClaim()}
              >
                {openingStorageLink && <LoaderCircle size={13} className="spin" />} Claim in Enbox Wallet{' '}
                <ExternalLink size={12} />
              </button>
            )}
            <button
              type="button"
              className="button secondary small"
              disabled={clearingStorage}
              onClick={() => void checkOrDismissStorageHandoff()}
            >
              Dismiss
            </button>
            {!canConfirmClearStorage && (
              <button
                type="button"
                className="text-button"
                data-testid="pending-storage-clear-trigger"
                disabled={clearingStorage || openingStorageLink}
                onClick={() => void requestClearPendingStorage()}
              >
                {clearingStorage && <LoaderCircle size={12} className="spin" />} Already claimed in Wallet?
              </button>
            )}
          </div>
          {canConfirmClearStorage && (
            <div className="invite-recovery-actions" role="group" data-testid="pending-storage-clear-confirm">
              <span>
                Already claimed in Wallet? Clear pending storage only if Enbox Wallet already imported your 1 GB cloud
                storage — clearing unclaimed tokens cannot be undone.
              </span>
              <button
                type="button"
                className="button secondary small"
                data-testid="confirm-clear-pending-storage"
                disabled={clearingStorage}
                onClick={() => void confirmClearPendingStorage()}
              >
                {clearingStorage && <LoaderCircle size={13} className="spin" />} Clear pending storage
              </button>
              <button
                type="button"
                className="text-button"
                disabled={clearingStorage}
                onClick={() => setConfirmClearStorage(null)}
              >
                Keep pending
              </button>
            </div>
          )}
        </div>
      )}

      {pendingStorage && storageBannerDismissed && (
        <p className="field-hint" role="status" data-testid="pending-storage-minimized">
          Unclaimed 1 GB cloud storage tokens are still saved in this browser.{' '}
          <button type="button" className="text-button" onClick={() => setStorageBannerDismissed(false)}>
            Show claim link
          </button>
        </p>
      )}

      <form className="invite-redeem-form" onSubmit={e => void applyInvite(e)}>
        <div className="invite-input-row">
          <input
            aria-label="Invite code"
            type="text"
            value={invite.draft}
            disabled={applying || Boolean(pendingAi)}
            onChange={e => invite.setDraft(e.target.value)}
            placeholder="ENBOX-XXXX-XXXX"
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            className="button secondary small"
            disabled={invite.checking || applying || Boolean(pendingAi) || !invite.trimmed}
            onClick={() => {
              setSuccessNote('');
              void invite.check();
            }}
          >
            {invite.checking ? <LoaderCircle size={13} className="spin" /> : 'Check'}
          </button>
        </div>

        {invite.preview && (invite.preview.valid || invite.preview.resumable) && grantSummary && (
          <div className="invite-preview-box" data-testid="invite-preview-box">
            <div className="invite-preview-badges">
              <span className="pill success">
                {invite.preview.resumable ? 'Resume activation' : invite.preview.label || 'Valid invite'}
              </span>
            </div>
            <ul className="onboarding-included-list">
              {grantSummary.items.map(item => (
                <li key={item}>
                  <Check size={14} aria-hidden="true" /> {item}
                </li>
              ))}
            </ul>
            {invite.preview.resumable ? (
              <p className="field-hint">
                Your previous activation was interrupted. Resume within 10 minutes to finish applying this invite
                without losing it.
              </p>
            ) : (
              grantSummary.hasDwnStorage &&
              !grantSummary.hasAiPlan && (
                <p className="field-hint">
                  This invite adds cloud storage in Enbox Wallet. Applying it prepares a one-click handoff to your
                  wallet.
                </p>
              )
            )}
          </div>
        )}

        <div className="invite-actions-row">
          <button
            type="submit"
            className="button primary small"
            disabled={applying || invite.checking || Boolean(pendingAi) || !invite.trimmed}
          >
            {applying && <LoaderCircle size={13} className="spin" />}
            {invite.resumable ? 'Resume activation' : 'Apply invite'}
          </button>
          <span className="invite-privacy-note">
            <Lock size={12} aria-hidden="true" /> Private redemption — your invite code is never linked to your
            identity.
          </span>
        </div>
      </form>

      {successNote && (
        <p className="inline-notice" role="status">
          <Check size={14} aria-hidden="true" /> {successNote}
        </p>
      )}
      {invite.error && (
        <p className="inline-error" role="alert">
          {invite.error}
        </p>
      )}
    </div>
  );
}
