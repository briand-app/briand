import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AccountOverviewResponse } from '@briand/shared/account-overview';
import { API_BASE, type RedeemEntitlementsResponse } from '../api';
import { gatewayApi } from '../approval-service';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import { retrySignInNow } from '../inference-auth';
import {
  type BlindToken,
  createStarterStorageMessageListener,
  getOnboardingMintCredits,
  getOnboardingMintTokens,
  getPendingBriandTokens,
  getPendingInviteCode,
  getSavedMintChangeCredits,
  hasUnboundOnboardingStorageSplit,
  hasUnresolvedOnboardingHandoff,
  type InvitePreview,
  planBriandAllocation,
  prepareOnboardingStorageHandoff,
  previewMintInvite,
  reconcileAndMigrateOnboardingTokens,
  redeemInviteForBriand,
  retryPendingBriandTokens,
  setPendingInviteCode,
} from '../mint';
import { setStarterHandoffToken } from '../wallet-approval';
import type { OnboardingConnectIntent } from './types';

const INVALID_INVITE_MESSAGE = 'That invite code is invalid, already used, or expired.';

export async function redeemBlindTokensOnGateway(
  ownerDid: string,
  blindTokens: readonly BlindToken[],
): Promise<RedeemEntitlementsResponse> {
  return gatewayApi<RedeemEntitlementsResponse>(
    '/entitlements/redeem',
    { method: 'POST', body: JSON.stringify({ blindTokens }) },
    { expectedOwner: ownerDid, requireConnectedPhase: false, retrySignIn: true },
  );
}

export async function verifyMintInviteCode(
  code: string,
  options?: { mintUrl?: string },
): Promise<{ ok: true; code: string; preview: InvitePreview } | { ok: false; error: string }> {
  const trimmed = code.trim();
  if (!trimmed) return { ok: false, error: 'Enter an invite code first.' };
  try {
    const preview = await previewMintInvite(trimmed, options);
    if (!preview.valid || preview.remainingUses <= 0) return { ok: false, error: INVALID_INVITE_MESSAGE };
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
          setError(result.error);
          callbacksRef.current.onCheckError?.(result.error);
          return null;
        }
        setLocalPreview(result.preview);
        setConfirmedCode(result.code);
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
    checking,
    error,
    setError,
    setDraft,
    syncDraft,
    reset,
    check,
  };
}

export function formatBriandPackSummary(vmDays: number, llmUsd: number, separator = ' + '): string {
  const parts: string[] = [];
  if (vmDays > 0) parts.push(`${vmDays}-day Workspace Pass`);
  if (llmUsd > 0) parts.push(`$${llmUsd.toFixed(2)} AI credits`);
  return parts.join(separator);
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

function formatInviteAppliedNote(days: number, llmUsd: number): string {
  const summary = formatBriandPackSummary(days, llmUsd);
  return summary ? `Starter pack active — ${summary} applied.` : 'Starter pack credits applied.';
}

function hasSpendableSavedMintChange(ownerDid: string): boolean {
  return planBriandAllocation(getSavedMintChangeCredits(ownerDid), 'starter').creditsUsed > 0;
}

export type OnboardingInviteController = ReturnType<typeof useOnboardingInvite>;

export function useOnboardingInvite() {
  const browser = useSyncExternalStore(browserData.subscribe, browserData.getSnapshot, browserData.getSnapshot);
  const dataConnected = !!browser.did && (browser.phase === 'connected' || browser.phase === 'connecting');
  const needsRenewal = browser.connection === 'expired' || browser.connection === 'revoked';

  const [pendingInviteCode, setPendingInviteState] = useState<string | null>(readInitialPendingInviteCode);
  const [pendingInvitePreview, setPendingInvitePreviewState] = useState<InvitePreview | null>(null);
  const [onboardingCreditsReady, setOnboardingCreditsReady] = useState<number>(() => getOnboardingMintCredits());
  const [storageAlreadySplit, setStorageAlreadySplit] = useState<boolean>(() => hasUnboundOnboardingStorageSplit());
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
  const sessionFenceRef = useRef(0);

  const setPendingInvite = useCallback((code: string | null) => {
    pendingInviteCodeRef.current = code;
    setPendingInviteCode(code);
    setPendingInviteState(code);
  }, []);

  const setPendingInvitePreview = useCallback((preview: InvitePreview | null) => {
    pendingInvitePreviewRef.current = preview;
    setPendingInvitePreviewState(preview);
  }, []);

  useEffect(() => {
    if (dataConnected && browser.phase !== 'connecting') return;
    return createStarterStorageMessageListener({
      getInviteCode: () => pendingInviteCodeRef.current,
      getInviteCredits: () => pendingInvitePreviewRef.current?.credits ?? null,
      onInviteClaimed: result => {
        pendingInviteCodeRef.current = null;
        pendingInvitePreviewRef.current = null;
        setPendingInviteCode(null);
        setPendingInviteState(null);
        setPendingInvitePreviewState(null);
        setOnboardingCreditsReady(result.remainingCredits);
        setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
      },
    });
  }, [dataConnected, browser.phase]);

  const applyOnboardingInvite = useCallback(async (ownerDid: string): Promise<boolean> => {
    if (!ownerDid) return true;
    if (applyingInvitePromiseRef.current?.did === ownerDid) {
      return applyingInvitePromiseRef.current.promise;
    }

    const fence = sessionFenceRef.current;
    const isStale = () => sessionFenceRef.current !== fence || browserData.getSnapshot().did !== ownerDid;

    let task!: Promise<boolean>;
    task = (async (): Promise<boolean> => {
      try {
        const { migratedCount, reclaim } = await reconcileAndMigrateOnboardingTokens({ ownerDid }).catch(() => ({
          migratedCount: 0,
          reclaim: {
            found: false,
            reclaimed: false,
            claimed: false,
            unresolved: hasUnresolvedOnboardingHandoff(undefined, ownerDid),
            ownerMismatch: false,
            restoredCredits: 0,
          },
        }));
        if (isStale()) return false;

        const ownUnresolvedHandoff = Boolean(reclaim.unresolved && !reclaim.ownerMismatch);
        const code = pendingInviteCodeRef.current?.trim() || undefined;
        const pendingBriand = getPendingBriandTokens(ownerDid).length;
        const hasSavedChange = hasSpendableSavedMintChange(ownerDid);
        if (migratedCount === 0 && !code && pendingBriand === 0 && !hasSavedChange) {
          setOnboardingCreditsReady(getOnboardingMintCredits());
          setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
          if (ownUnresolvedHandoff) {
            setInviteApplyError(
              'Your cloud storage credit handoff could not be confirmed yet. Retry when your connection is back so unused storage credits are not lost.',
            );
            return false;
          }
          setInviteApplyError('');
          return true;
        }

        setApplyingInvite(true);
        setInviteApplyError('');
        const redeemOnGateway = (blindTokens: readonly BlindToken[]) =>
          redeemBlindTokensOnGateway(ownerDid, blindTokens);

        const retried = await retryPendingBriandTokens({ ownerDid, redeemOnGateway });
        if (isStale()) return false;

        // If pending Briand credits just finished applying and there is no separate invite code
        // or spendable saved change left, return immediately without contacting Mint config.
        const stillHasWork = Boolean(code) || hasSpendableSavedMintChange(ownerDid);
        if (!stillHasWork) {
          pendingInviteCodeRef.current = null;
          pendingInvitePreviewRef.current = null;
          setPendingInviteCode(null);
          setPendingInviteState(null);
          setPendingInvitePreviewState(null);
          setOnboardingCreditsReady(getOnboardingMintCredits());
          if (retried) {
            const days = retried.redeemed?.addedVmDays ?? 0;
            const llmUsd = (retried.redeemed?.addedLlmMicros ?? 0) / 1_000_000;
            setInviteAppliedNote(formatInviteAppliedNote(days, llmUsd));
          }
          if (ownUnresolvedHandoff) {
            setInviteApplyError(
              'Your cloud storage credit handoff could not be confirmed yet. Retry when your connection is back so unused storage credits are not lost.',
            );
            return false;
          }
          return true;
        }

        let vmSeatActive = Boolean(retried?.status?.vmSeatActive);
        if (!retried) {
          try {
            const overview = await gatewayApi<AccountOverviewResponse>(
              '/account/overview',
              {},
              { expectedOwner: ownerDid, requireConnectedPhase: false, retrySignIn: true },
            );
            vmSeatActive = Boolean(overview.entitlements?.vmSeatActive);
          } catch {
            vmSeatActive = false;
          }
        }
        if (isStale()) return false;

        const mode = vmSeatActive ? 'llm_only' : 'starter';
        const result = await redeemInviteForBriand({
          ownerDid,
          inviteCode: code,
          mode,
          redeemOnGateway,
        });
        if (isStale()) return false;

        if (result.pendingExisting) {
          setInviteApplyError(
            'A previous credit batch is still waiting to finish applying. Retry applying your credits before redeeming another invite.',
          );
          return false;
        }

        pendingInviteCodeRef.current = null;
        pendingInvitePreviewRef.current = null;
        setPendingInviteCode(null);
        setPendingInviteState(null);
        setPendingInvitePreviewState(null);
        setOnboardingCreditsReady(getOnboardingMintCredits());

        if (result.applied || retried) {
          const days = result.vmDaysAdded || (retried?.redeemed?.addedVmDays ?? 0);
          const llmUsd = result.llmUsdAdded || (retried?.redeemed?.addedLlmMicros ?? 0) / 1_000_000;
          setInviteAppliedNote(formatInviteAppliedNote(days, llmUsd));
        }
        if (ownUnresolvedHandoff) {
          setInviteApplyError(
            'Your Briand credits were applied, but your cloud storage credit handoff could not be confirmed yet. Retry when online so unused storage credits are not lost.',
          );
          return false;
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
          setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
        }
      }
    })();

    applyingInvitePromiseRef.current = { did: ownerDid, promise: task };
    return task;
  }, []);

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
          const ok = await applyOnboardingInvite(ownerDid);
          if (!ok || sessionFenceRef.current !== fence || browserData.getSnapshot().did !== ownerDid) return;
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
      getOnboardingMintTokens().length > 0 ||
      hasUnresolvedOnboardingHandoff(undefined, owner) ||
      getPendingBriandTokens(owner).length > 0 ||
      hasSpendableSavedMintChange(owner)
    ) {
      void ensureConnectedSetup(owner);
    }
  }, [dataConnected, needsRenewal, browser.did, ensureConnectedSetup]);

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
      const hasInviteOrStarter =
        Boolean(inviteForAttempt) || getOnboardingMintCredits() > 0 || hasUnboundOnboardingStorageSplit();
      if (!hasInviteOrStarter) return undefined;
      setPreparingStorage(true);
      try {
        const handoff = await prepareOnboardingStorageHandoff({
          inviteCode: inviteForAttempt,
          apiBase: API_BASE || window.location.origin,
        });
        if (isAttemptStale()) return undefined;
        if (handoff) {
          setStarterHandoffToken(handoff.token);
          pendingInviteCodeRef.current = null;
          pendingInvitePreviewRef.current = null;
          setPendingInviteCode(null);
          setPendingInviteState(null);
          setPendingInvitePreviewState(null);
          setOnboardingCreditsReady(getOnboardingMintCredits());
          setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
          return handoff.token;
        }
        return undefined;
      } finally {
        setPreparingStorage(false);
      }
    },
    [],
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
    setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
  }, [setPendingInvite, setPendingInvitePreview]);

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
      if (options?.refreshStorageSplit) setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
    },
    [],
  );

  return {
    sessionFenceRef,
    pendingInviteCode,
    pendingInvitePreview,
    onboardingCreditsReady,
    storageAlreadySplit,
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
