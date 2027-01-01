import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AccountEntitlementRedeemResponse, AccountOverviewResponse } from '@briand/shared/account-overview';
import { API_BASE } from '../api';
import { gatewayApi } from '../approval-service';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import { retrySignInNow } from '../inference-auth';
import {
  type BlindToken,
  createStarterStorageMessageListener,
  getPendingAiRedeem,
  getPendingInviteCode,
  getPendingStorageHandoff,
  hasMatchingPreparedBatch,
  hasUnboundOnboardingStorageHandoff,
  hasUnboundPendingAiRedeem,
  hasUnresolvedOnboardingHandoff,
  inspectInviteForRedemption,
  type InvitePreview,
  PENDING_AI_REDEEM_KEY,
  PENDING_STORAGE_HANDOFF_KEY,
  prepareOnboardingStorageHandoff,
  reconcileOnboardingStorageHandoff,
  redeemInviteForAccount,
  retryPendingAiRedeem,
  samePendingAiRedeem,
  samePendingStorageHandoff,
  setPendingInviteCode,
  subscribeInviteStateChanges,
  type StorageLike,
} from '../mint';
import { setStarterHandoffToken } from '../wallet-approval';
import type { OnboardingConnectIntent } from './types';

const INVALID_INVITE_MESSAGE = 'That invite code is invalid, already used, or expired.';

export async function redeemBlindTokensOnGateway(
  ownerDid: string,
  blindTokens: readonly BlindToken[],
  intentId?: string,
): Promise<AccountEntitlementRedeemResponse> {
  return gatewayApi<AccountEntitlementRedeemResponse>(
    '/entitlements/redeem',
    { method: 'POST', body: JSON.stringify({ blindTokens, ...(intentId ? { intentId } : {}) }) },
    { expectedOwner: ownerDid, requireConnectedPhase: false, retrySignIn: true },
  );
}

export async function verifyMintInviteCode(
  code: string,
  options?: { mintUrl?: string; fetchFn?: typeof fetch; storage?: StorageLike; nowMs?: number },
): Promise<{ ok: true; code: string; preview: InvitePreview } | { ok: false; error: string }> {
  const trimmed = code.trim();
  if (!trimmed) return { ok: false, error: 'Enter an invite code first.' };
  try {
    const preview = await inspectInviteForRedemption(trimmed, options);
    if (!preview.resumable && (!preview.valid || preview.remainingUses <= 0)) {
      return { ok: false, error: INVALID_INVITE_MESSAGE };
    }
    return { ok: true, code: trimmed, preview };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

export interface UseInviteCodePreviewOptions {
  initialDraft?: string;
  initialConfirmedCode?: string;
  initialPreview?: InvitePreview | null;
  mintUrl?: string;
  onDraftChange?: (next: string) => void;
  onInvalidate?: () => void;
  onVerified?: (code: string, preview: InvitePreview) => void;
  onCheckError?: (error: string) => void;
}

/** Shared race-guarded invite-code verification state for onboarding and Settings redemption. */
export function useInviteCodePreview({
  initialDraft = '',
  initialConfirmedCode = '',
  initialPreview = null,
  mintUrl,
  onDraftChange,
  onInvalidate,
  onVerified,
  onCheckError,
}: UseInviteCodePreviewOptions = {}) {
  const [draft, setDraftState] = useState(initialDraft);
  const [confirmedCode, setConfirmedCode] = useState(initialConfirmedCode);
  const [localPreview, setLocalPreview] = useState<InvitePreview | null>(initialPreview);
  const [resumableMatch, setResumableMatch] = useState(false);
  const [resumableEpoch, setResumableEpoch] = useState(0);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const checkSeqRef = useRef(0);
  const callbacksRef = useRef({ onDraftChange, onInvalidate, onVerified, onCheckError });
  callbacksRef.current = { onDraftChange, onInvalidate, onVerified, onCheckError };

  const trimmed = draft.trim();
  const matchesConfirmed = Boolean(trimmed) && trimmed === confirmedCode;
  const preview = matchesConfirmed ? localPreview : null;
  const resumable = Boolean(preview?.resumable || resumableMatch);

  useEffect(() => {
    let active = true;
    if (!trimmed) {
      setResumableMatch(false);
      return;
    }
    void hasMatchingPreparedBatch(trimmed, mintUrl).then(matched => {
      if (active && draftRef.current.trim() === trimmed) {
        setResumableMatch(matched);
      }
    });
    return () => {
      active = false;
    };
  }, [trimmed, mintUrl, resumableEpoch]);

  const refreshResumable = useCallback(() => {
    setResumableEpoch(prev => prev + 1);
  }, []);

  const setDraft = useCallback(
    (next: string) => {
      setDraftState(next);
      draftRef.current = next;
      setError('');
      callbacksRef.current.onDraftChange?.(next);
      if (next.trim() !== confirmedCode) {
        checkSeqRef.current += 1;
        setChecking(false);
        setLocalPreview(null);
        setConfirmedCode('');
        callbacksRef.current.onInvalidate?.();
      }
    },
    [confirmedCode],
  );

  const syncDraft = useCallback((next: string) => {
    setDraftState(next);
    draftRef.current = next;
  }, []);

  const reset = useCallback((nextDraft = '') => {
    checkSeqRef.current += 1;
    setChecking(false);
    setDraftState(nextDraft);
    draftRef.current = nextDraft;
    setConfirmedCode('');
    setLocalPreview(null);
    setResumableMatch(false);
    setError('');
  }, []);

  const check = useCallback(
    async (overrideCode?: string): Promise<{ code: string; preview: InvitePreview } | null> => {
      const candidate = (overrideCode ?? draftRef.current).trim();
      if (!candidate) {
        setError('Enter an invite code first.');
        return null;
      }
      const seq = ++checkSeqRef.current;
      setChecking(true);
      setError('');
      try {
        const result = await verifyMintInviteCode(candidate, mintUrl ? { mintUrl } : undefined);
        if (seq !== checkSeqRef.current || draftRef.current.trim() !== candidate) return null;
        if (!result.ok) {
          setLocalPreview(null);
          setConfirmedCode('');
          setResumableMatch(false);
          setError(result.error);
          callbacksRef.current.onCheckError?.(result.error);
          return null;
        }
        setLocalPreview(result.preview);
        setConfirmedCode(result.code);
        setResumableMatch(Boolean(result.preview.resumable));
        callbacksRef.current.onVerified?.(result.code, result.preview);
        return { code: result.code, preview: result.preview };
      } finally {
        if (seq === checkSeqRef.current) setChecking(false);
      }
    },
    [mintUrl],
  );

  return {
    draft,
    draftRef,
    trimmed,
    confirmedCode,
    matchesConfirmed,
    preview,
    resumable,
    checking,
    error,
    setError,
    setDraft,
    syncDraft,
    reset,
    check,
    refreshResumable,
  };
}

export function formatPlanRedemptionNote(addedWeeks: number, totalWeeks?: number): string {
  const weeks = addedWeeks > 0 ? addedWeeks : 13;
  if (totalWeeks && totalWeeks > weeks) {
    return `Added ${weeks} weeks of Private AI (${totalWeeks} weeks total) and extended workspace access.`;
  }
  return `Your ${weeks}-week Private AI plan and 1-year workspace access are active.`;
}

function readInitialPendingInviteCode(): string | null {
  if (typeof window === 'undefined') return null;
  const url = new URL(window.location.href);
  const code = url.searchParams.get('invite')?.trim();
  if (code) {
    setPendingInviteCode(code);
    url.searchParams.delete('invite');
    window.history.replaceState(null, '', url);
    return code;
  }
  return getPendingInviteCode();
}

export interface UseOnboardingInviteOptions {
  onOverviewUpdated?: (overview: AccountOverviewResponse) => void;
}

export type OnboardingInviteController = ReturnType<typeof useOnboardingInvite>;

export function useOnboardingInvite(options?: UseOnboardingInviteOptions) {
  const browser = useSyncExternalStore(browserData.subscribe, browserData.getSnapshot, browserData.getSnapshot);
  const dataConnected = !!browser.did && (browser.phase === 'connected' || browser.phase === 'connecting');
  const needsRenewal = browser.connection === 'expired' || browser.connection === 'revoked';

  const onOverviewUpdatedRef = useRef(options?.onOverviewUpdated);
  onOverviewUpdatedRef.current = options?.onOverviewUpdated;

  const [pendingInviteCode, setPendingInviteState] = useState<string | null>(readInitialPendingInviteCode);
  const [pendingInvitePreview, setPendingInvitePreviewState] = useState<InvitePreview | null>(null);
  const [storageHandoffReady, setStorageHandoffReady] = useState<boolean>(() => hasUnboundOnboardingStorageHandoff());
  const [aiRedeemReady, setAiRedeemReady] = useState<boolean>(() => hasUnboundPendingAiRedeem());
  const [storageHandoffVersion, setStorageHandoffVersion] = useState(0);
  const [preparingStorage, setPreparingStorage] = useState(false);
  const [applyingInvite, setApplyingInvite] = useState(false);
  const [inviteAppliedNote, setInviteAppliedNote] = useState('');
  const [inviteApplyError, setInviteApplyError] = useState('');

  const pendingInviteCodeRef = useRef(pendingInviteCode);
  pendingInviteCodeRef.current = pendingInviteCode;
  const pendingInvitePreviewRef = useRef(pendingInvitePreview);
  pendingInvitePreviewRef.current = pendingInvitePreview;
  const applyingInvitePromiseRef = useRef<{ did: string; promise: Promise<boolean> } | null>(null);
  const connectedSetupRef = useRef<{ did: string; promise: Promise<void> } | null>(null);
  const focusReconcileRef = useRef<{ inFlight: Promise<void> | null; lastAtMs: number }>({
    inFlight: null,
    lastAtMs: 0,
  });
  const sessionFenceRef = useRef(0);

  const syncLocalReadyFlags = useCallback(() => {
    setStorageHandoffReady(hasUnboundOnboardingStorageHandoff());
    setAiRedeemReady(hasUnboundPendingAiRedeem());
  }, []);

  useEffect(() => {
    const bump = () => {
      syncLocalReadyFlags();
      setStorageHandoffVersion(v => v + 1);
    };
    const unsubscribe = subscribeInviteStateChanges(bump);
    if (typeof window === 'undefined') return unsubscribe;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== PENDING_STORAGE_HANDOFF_KEY && event.key !== PENDING_AI_REDEEM_KEY) {
        return;
      }
      bump();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onStorage);
    };
  }, [syncLocalReadyFlags]);

  const setPendingInvite = useCallback((code: string | null) => {
    pendingInviteCodeRef.current = code;
    setPendingInviteCode(code);
    setPendingInviteState(code);
  }, []);

  const setPendingInvitePreview = useCallback((preview: InvitePreview | null) => {
    pendingInvitePreviewRef.current = preview;
    setPendingInvitePreviewState(preview);
  }, []);

  const listenForStarterStorage = !dataConnected || browser.phase === 'connecting';
  useEffect(() => {
    if (!listenForStarterStorage) return;
    return createStarterStorageMessageListener({
      getInviteCode: () => pendingInviteCodeRef.current,
      getInviteInfo: () => pendingInvitePreviewRef.current,
      onStorageClaimed: () => {
        pendingInviteCodeRef.current = null;
        pendingInvitePreviewRef.current = null;
        setPendingInviteCode(null);
        setPendingInviteState(null);
        setPendingInvitePreviewState(null);
        syncLocalReadyFlags();
      },
    });
  }, [listenForStarterStorage, syncLocalReadyFlags]);

  const applyOnboardingInvite = useCallback(
    async (ownerDid: string): Promise<boolean> => {
      if (!ownerDid) return true;
      if (applyingInvitePromiseRef.current?.did === ownerDid) {
        return applyingInvitePromiseRef.current.promise;
      }

      const fence = sessionFenceRef.current;
      const isStale = () => sessionFenceRef.current !== fence || browserData.getSnapshot().did !== ownerDid;

      let task!: Promise<boolean>;
      task = (async (): Promise<boolean> => {
        try {
          await reconcileOnboardingStorageHandoff({ ownerDid }).catch(() => ({
            found: false,
            claimed: false,
            pending: hasUnresolvedOnboardingHandoff(undefined, ownerDid),
          }));
          if (isStale()) return false;

          const code = pendingInviteCodeRef.current?.trim() || undefined;
          const pendingAi = getPendingAiRedeem(ownerDid);
          if (!code && !pendingAi) {
            syncLocalReadyFlags();
            setInviteApplyError('');
            return true;
          }

          setApplyingInvite(true);
          setInviteApplyError('');
          const redeemOnGateway = (blindTokens: readonly BlindToken[], intentId: string) =>
            redeemBlindTokensOnGateway(ownerDid, blindTokens, intentId);

          if (pendingAi) {
            const retried = await retryPendingAiRedeem({ ownerDid, redeemOnGateway });
            if (isStale()) return false;
            if (retried) {
              onOverviewUpdatedRef.current?.(retried.overview);
              setInviteAppliedNote(formatPlanRedemptionNote(retried.redeemed.addedWeeks, retried.redeemed.totalWeeks));
            }
            if (!code) {
              pendingInviteCodeRef.current = null;
              pendingInvitePreviewRef.current = null;
              setPendingInviteCode(null);
              setPendingInviteState(null);
              setPendingInvitePreviewState(null);
              syncLocalReadyFlags();
              return true;
            }
          }

          if (code) {
            const aiBefore = getPendingAiRedeem(ownerDid);
            const storageBefore = getPendingStorageHandoff(ownerDid);
            try {
              const result = await redeemInviteForAccount({
                ownerDid,
                inviteCode: code,
                inviteInfo: pendingInvitePreviewRef.current,
                apiBase: API_BASE || window.location.origin,
                redeemOnGateway,
              });
              if (isStale()) return false;
              pendingInviteCodeRef.current = null;
              pendingInvitePreviewRef.current = null;
              setPendingInviteCode(null);
              setPendingInviteState(null);
              setPendingInvitePreviewState(null);
              syncLocalReadyFlags();
              if (result.overview) {
                onOverviewUpdatedRef.current?.(result.overview);
              }
              if (result.appliedAi && result.redeemed) {
                setInviteAppliedNote(formatPlanRedemptionNote(result.redeemed.addedWeeks, result.redeemed.totalWeeks));
              } else if (result.storageHandoff) {
                setInviteAppliedNote(
                  'Cloud storage invite ready — open Settings → Plan & Usage to claim in Enbox Wallet.',
                );
              }
            } finally {
              const aiNow = getPendingAiRedeem(ownerDid);
              const storageNow = getPendingStorageHandoff(ownerDid);
              const aiCommitted = Boolean(aiNow && !samePendingAiRedeem(aiBefore, aiNow));
              const storageCommitted = Boolean(storageNow && !samePendingStorageHandoff(storageBefore, storageNow));
              if (aiCommitted || storageCommitted) {
                if (!isStale() || pendingInviteCodeRef.current?.trim() === code) {
                  pendingInviteCodeRef.current = null;
                  pendingInvitePreviewRef.current = null;
                  setPendingInviteCode(null);
                  setPendingInviteState(null);
                  setPendingInvitePreviewState(null);
                }
              }
            }
          }
          return true;
        } catch (err) {
          if (!isStale()) {
            setInviteApplyError(errorText(err));
          }
          return false;
        } finally {
          if (applyingInvitePromiseRef.current?.promise === task) {
            applyingInvitePromiseRef.current = null;
          }
          if (!isStale()) {
            setApplyingInvite(false);
            syncLocalReadyFlags();
          }
        }
      })();

      applyingInvitePromiseRef.current = { did: ownerDid, promise: task };
      return task;
    },
    [syncLocalReadyFlags],
  );

  const ensureConnectedSetup = useCallback(
    (ownerDid: string): Promise<void> => {
      if (!ownerDid) return Promise.resolve();
      if (connectedSetupRef.current?.did === ownerDid) {
        return connectedSetupRef.current.promise;
      }
      const fence = sessionFenceRef.current;
      let task!: Promise<void>;
      task = (async () => {
        try {
          await applyOnboardingInvite(ownerDid);
          const snap = browserData.getSnapshot();
          if (
            sessionFenceRef.current !== fence ||
            snap.did !== ownerDid ||
            snap.connection === 'tenant-inactive' ||
            snap.connection === 'expired' ||
            snap.connection === 'revoked'
          ) {
            return;
          }
          retrySignInNow();
          await browserBackground.ensureReady();
        } catch {
          /* Background workspace error state is already surfaced via browserBackground snapshot. */
        } finally {
          if (connectedSetupRef.current?.promise === task) {
            connectedSetupRef.current = null;
          }
        }
      })();
      connectedSetupRef.current = { did: ownerDid, promise: task };
      return task;
    },
    [applyOnboardingInvite],
  );

  useEffect(() => {
    const owner = browser.did;
    if (!dataConnected || needsRenewal || !owner) return;
    if (
      pendingInviteCodeRef.current?.trim() ||
      hasUnresolvedOnboardingHandoff(undefined, owner) ||
      Boolean(getPendingAiRedeem(owner))
    ) {
      void ensureConnectedSetup(owner);
    }
  }, [dataConnected, needsRenewal, browser.did, ensureConnectedSetup]);

  useEffect(() => {
    const owner = browser.did;
    if (!dataConnected || needsRenewal || !owner || typeof window === 'undefined') return;
    const reconcileIfPending = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!hasUnresolvedOnboardingHandoff(undefined, owner)) return;
      const now = Date.now();
      if (focusReconcileRef.current.inFlight || now - focusReconcileRef.current.lastAtMs < 250) return;
      focusReconcileRef.current.lastAtMs = now;
      const task = reconcileOnboardingStorageHandoff({ ownerDid: owner })
        .then(res => {
          if (res.claimed || !hasUnresolvedOnboardingHandoff(undefined, owner)) {
            syncLocalReadyFlags();
            setStorageHandoffVersion(v => v + 1);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (focusReconcileRef.current.inFlight === task) {
            focusReconcileRef.current.inFlight = null;
          }
        });
      focusReconcileRef.current.inFlight = task;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') reconcileIfPending();
    };
    window.addEventListener('focus', reconcileIfPending);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', reconcileIfPending);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [dataConnected, needsRenewal, browser.did, syncLocalReadyFlags]);

  const applyConnectIntent = useCallback(
    (intent?: OnboardingConnectIntent): string | null | undefined => {
      if (intent?.mode === 'starter') {
        const code = intent.inviteCode?.trim() || null;
        setPendingInvite(code);
        setPendingInvitePreview(intent.invitePreview ?? null);
        return code;
      }
      if (intent?.mode === 'signin') {
        setPendingInvite(null);
        setPendingInvitePreview(null);
        return null;
      }
      return undefined;
    },
    [setPendingInvite, setPendingInvitePreview],
  );

  const prepareStorageHandoff = useCallback(
    async (
      explicitInviteCode: string | null | undefined,
      isAttemptStale: () => boolean,
    ): Promise<string | undefined> => {
      const inviteForAttempt =
        explicitInviteCode !== undefined ? explicitInviteCode : pendingInviteCodeRef.current?.trim() || null;
      const hasInviteOrHandoff = Boolean(inviteForAttempt) || hasUnboundOnboardingStorageHandoff();
      if (!hasInviteOrHandoff) return undefined;
      const hadUnboundStorageBefore = hasUnboundOnboardingStorageHandoff();
      const hadUnboundAiBefore = hasUnboundPendingAiRedeem();
      const storageCreatedBefore = hadUnboundStorageBefore ? (getPendingStorageHandoff()?.createdAt ?? null) : null;
      const aiIntentBefore = hadUnboundAiBefore ? (getPendingAiRedeem()?.intentId ?? null) : null;
      setPreparingStorage(true);
      try {
        const handoff = await prepareOnboardingStorageHandoff({
          inviteCode: inviteForAttempt,
          inviteInfo: pendingInvitePreviewRef.current,
          apiBase: API_BASE || window.location.origin,
        });
        if (isAttemptStale()) return undefined;
        // Clear the entered invite code once Mint redemption succeeded (either storage handoff or AI-only pending token saved).
        if (handoff || hasUnboundPendingAiRedeem()) {
          pendingInviteCodeRef.current = null;
          pendingInvitePreviewRef.current = null;
          setPendingInviteCode(null);
          setPendingInviteState(null);
          setPendingInvitePreviewState(null);
          syncLocalReadyFlags();
        }
        if (handoff?.handoffToken) {
          setStarterHandoffToken(handoff.handoffToken);
          return handoff.handoffToken;
        }
        return undefined;
      } finally {
        const hasUnboundStorageNow = hasUnboundOnboardingStorageHandoff();
        const hasUnboundAiNow = hasUnboundPendingAiRedeem();
        const storageCommitted =
          hasUnboundStorageNow &&
          (!hadUnboundStorageBefore || (getPendingStorageHandoff()?.createdAt ?? null) !== storageCreatedBefore);
        const aiCommitted =
          hasUnboundAiNow && (!hadUnboundAiBefore || (getPendingAiRedeem()?.intentId ?? null) !== aiIntentBefore);
        if (storageCommitted || aiCommitted) {
          if (!isAttemptStale() || (inviteForAttempt && pendingInviteCodeRef.current?.trim() === inviteForAttempt)) {
            pendingInviteCodeRef.current = null;
            pendingInvitePreviewRef.current = null;
            setPendingInviteCode(null);
            setPendingInviteState(null);
            setPendingInvitePreviewState(null);
          }
        }
        syncLocalReadyFlags();
        setPreparingStorage(false);
      }
    },
    [syncLocalReadyFlags],
  );

  const clearForSignInOnly = useCallback(() => {
    setPendingInvite(null);
    setPendingInvitePreview(null);
    setStarterHandoffToken(undefined);
    setInviteApplyError('');
  }, [setPendingInvite, setPendingInvitePreview]);

  const dismissInviteError = useCallback(() => {
    setPendingInvite(null);
    setPendingInvitePreview(null);
    setInviteApplyError('');
    syncLocalReadyFlags();
  }, [setPendingInvite, setPendingInvitePreview, syncLocalReadyFlags]);

  const clearInviteAppliedNote = useCallback(() => {
    setInviteAppliedNote('');
  }, []);

  const resetInviteState = useCallback(
    (options?: {
      clearInFlight?: boolean;
      clearPreparing?: boolean;
      clearNote?: boolean;
      refreshStorageSplit?: boolean;
    }) => {
      if (options?.clearInFlight) {
        connectedSetupRef.current = null;
        applyingInvitePromiseRef.current = null;
      }
      if (options?.clearPreparing) setPreparingStorage(false);
      setApplyingInvite(false);
      setInviteApplyError('');
      if (options?.clearNote) setInviteAppliedNote('');
      if (options?.refreshStorageSplit) syncLocalReadyFlags();
    },
    [syncLocalReadyFlags],
  );

  return {
    sessionFenceRef,
    pendingInviteCode,
    pendingInvitePreview,
    storageHandoffReady,
    aiRedeemReady,
    storageHandoffVersion,
    preparingStorage,
    applyingInvite,
    inviteAppliedNote,
    inviteApplyError,
    setPendingInvite,
    setPendingInvitePreview,
    setPreparingStorage,
    applyConnectIntent,
    prepareStorageHandoff,
    clearForSignInOnly,
    dismissInviteError,
    clearInviteAppliedNote,
    resetInviteState,
    applyOnboardingInvite,
    ensureConnectedSetup,
  };
}
