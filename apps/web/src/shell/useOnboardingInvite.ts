import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AccountOverviewResponse, RedeemEntitlementsResponse } from '../api';
import { gatewayApi } from '../approval-service';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import { retrySignInNow } from '../inference-auth';
import {
  attachStorageHandoffListener,
  checkInviteCode,
  clearPendingAiRedeem,
  createStorageHandoff,
  getPendingAiRedeem,
  getPendingInviteCode,
  hasPendingBriandReplay,
  redeemBriandPlan,
  setPendingAiRedeem,
  setPendingInviteCode,
  type BlindToken,
  type InviteCheckResponse,
} from '../mint';
import { setStarterHandoffToken } from '../wallet-approval';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import type { OnboardingConnectIntent } from './types';

const INVALID_INVITE_MESSAGE = 'That invite code is invalid, already used, or expired.';

export function describeInviteScopes(preview: InviteCheckResponse): string[] {
  const items: string[] = [];
  const storage = preview.scopes.storage;
  if (storage && storage.remainingUses > 0) {
    const has1Gb = storage.grants.some(g => g.unit.includes('1gb'));
    items.push(has1Gb ? '1 GB Enbox Node storage (1 year) across 2 cloud nodes' : 'Enbox Node storage (1 year)');
  }
  const briand = preview.scopes.briand;
  if (briand && briand.remainingUses > 0) {
    items.push('13-week Briand AI plan (weekly Private AI, image & video allowances)');
    items.push('1-year private workspace access');
  }
  return items;
}

export async function redeemPlanTokenOnGateway(
  ownerDid: string,
  token: BlindToken,
): Promise<RedeemEntitlementsResponse> {
  return gatewayApi<RedeemEntitlementsResponse>(
    '/v1/entitlements/redeem',
    { method: 'POST', body: JSON.stringify({ tokens: [{ kid: token.kid, msg: token.msg, sig: token.sig }] }) },
    { expectedOwner: ownerDid, requireConnectedPhase: false, retrySignIn: true },
  );
}

export async function verifyMintInviteCode(
  code: string,
  options?: { mintUrl?: string },
): Promise<{ ok: true; code: string; preview: InviteCheckResponse } | { ok: false; error: string }> {
  const trimmed = code.trim();
  if (!trimmed) return { ok: false, error: 'Enter an invite code first.' };
  try {
    const preview = await checkInviteCode(trimmed, options);
    const hasBriand = (preview.scopes.briand?.remainingUses ?? 0) > 0;
    const hasStorage = (preview.scopes.storage?.remainingUses ?? 0) > 0;
    const hasReplay = !hasBriand && (await hasPendingBriandReplay(trimmed, options));
    if ((!preview.valid || (!hasBriand && !hasStorage)) && !hasReplay) {
      return { ok: false, error: INVALID_INVITE_MESSAGE };
    }
    return { ok: true, code: trimmed, preview: hasReplay ? { ...preview, valid: true } : preview };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

export interface UseInviteCodePreviewOptions {
  initialDraft?: string;
  initialConfirmedCode?: string;
  initialPreview?: InviteCheckResponse | null;
  mintUrl?: string;
  onDraftChange?: (next: string) => void;
  onInvalidate?: () => void;
  onVerified?: (code: string, preview: InviteCheckResponse) => void;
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
  const [localPreview, setLocalPreview] = useState<InviteCheckResponse | null>(initialPreview);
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
    async (overrideCode?: string): Promise<{ code: string; preview: InviteCheckResponse } | null> => {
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

const hasPendingForOwner = (ownerDid?: string): boolean => {
  const pending = getPendingAiRedeem(undefined, ownerDid);
  return Boolean(pending && (ownerDid || !pending.ownerDid));
};

export type OnboardingInviteController = ReturnType<typeof useOnboardingInvite>;

export function useOnboardingInvite(onOverviewApplied?: (overview: AccountOverviewResponse) => void) {
  const browser = useSyncExternalStore(browserData.subscribe, browserData.getSnapshot, browserData.getSnapshot);
  const dataConnected = !!browser.did && (browser.phase === 'connected' || browser.phase === 'connecting');
  const needsRenewal = browser.connection === 'expired' || browser.connection === 'revoked';

  const [pendingInviteCode, setPendingInviteState] = useState<string | null>(readInitialPendingInviteCode);
  const [pendingInvitePreview, setPendingInvitePreviewState] = useState<InviteCheckResponse | null>(null);
  const [planPrepared, setPlanPrepared] = useState<boolean>(() => hasPendingForOwner(browser.did));
  const [preparingStorage, setPreparingStorage] = useState(false);
  const [applyingInvite, setApplyingInvite] = useState(false);
  const [inviteAppliedNote, setInviteAppliedNote] = useState('');
  const [inviteApplyError, setInviteApplyError] = useState('');

  const pendingInviteCodeRef = useRef(pendingInviteCode);
  pendingInviteCodeRef.current = pendingInviteCode;
  const pendingInvitePreviewRef = useRef(pendingInvitePreview);
  pendingInvitePreviewRef.current = pendingInvitePreview;
  const activeHandoffIdRef = useRef<string | null>(null);
  const onOverviewAppliedRef = useRef(onOverviewApplied);
  onOverviewAppliedRef.current = onOverviewApplied;
  const applyingInvitePromiseRef = useRef<{ did: string; promise: Promise<boolean> } | null>(null);
  const connectedSetupRef = useRef<{ did: string; promise: Promise<void> } | null>(null);
  const sessionFenceRef = useRef(0);

  const setPendingInvite = useCallback((code: string | null) => {
    pendingInviteCodeRef.current = code;
    setPendingInviteCode(code);
    setPendingInviteState(code);
  }, []);

  const setPendingInvitePreview = useCallback((preview: InviteCheckResponse | null) => {
    pendingInvitePreviewRef.current = preview;
    setPendingInvitePreviewState(preview);
  }, []);

  useEffect(() => {
    if (dataConnected && browser.phase !== 'connecting') return;
    return attachStorageHandoffListener(DEFAULT_WALLET_URL, () => activeHandoffIdRef.current);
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
        let token = getPendingAiRedeem(undefined, ownerDid);
        const code = pendingInviteCodeRef.current?.trim() || '';
        if (!token && !code) {
          setPlanPrepared(false);
          setInviteApplyError('');
          return true;
        }
        setApplyingInvite(true);
        setInviteApplyError('');
        const clearCode = () => {
          pendingInviteCodeRef.current = null;
          pendingInvitePreviewRef.current = null;
          setPendingInviteCode(null);
          setPendingInviteState(null);
          setPendingInvitePreviewState(null);
        };
        if (!token && code) {
          token = { ...(await redeemBriandPlan(code, { ownerDid })), ownerDid };
          if (isStale()) return false;
          const persisted = hasPendingForOwner(ownerDid);
          setPlanPrepared(persisted);
          if (persisted) clearCode();
        }
        if (!token) return true;
        if (!token.ownerDid) {
          token = { ...token, ownerDid };
          setPendingAiRedeem(token);
        }
        const res = await redeemPlanTokenOnGateway(ownerDid, token);
        if (isStale()) return false;
        clearPendingAiRedeem(undefined, ownerDid);
        if (code && pendingInviteCodeRef.current?.trim() === code) clearCode();
        setPlanPrepared(false);
        if (res?.overview) onOverviewAppliedRef.current?.(res.overview);
        setInviteAppliedNote('Your 13-week Briand AI plan is active.');
        setInviteApplyError('');
        return true;
      } catch (err) {
        if (!isStale()) {
          setPlanPrepared(hasPendingForOwner(ownerDid));
          setInviteApplyError(errorText(err));
        }
        return false;
      } finally {
        if (applyingInvitePromiseRef.current?.promise === task) applyingInvitePromiseRef.current = null;
        if (!isStale()) setApplyingInvite(false);
      }
    })();

    applyingInvitePromiseRef.current = { did: ownerDid, promise: task };
    return task;
  }, []);

  const ensureConnectedSetup = useCallback(
    (ownerDid: string): Promise<void> => {
      if (!ownerDid) return Promise.resolve();
      if (connectedSetupRef.current?.did === ownerDid) return connectedSetupRef.current.promise;
      const fence = sessionFenceRef.current;
      let task!: Promise<void>;
      task = (async () => {
        try {
          // Always try pending plan redemption first, but never block workspace startup if it fails.
          await applyOnboardingInvite(ownerDid);
          if (sessionFenceRef.current !== fence || browserData.getSnapshot().did !== ownerDid) return;
          retrySignInNow();
          await browserBackground.ensureReady();
        } catch {
          /* Workspace error state is surfaced through browserBackground snapshot. */
        } finally {
          if (connectedSetupRef.current?.promise === task) connectedSetupRef.current = null;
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
    if (pendingInviteCodeRef.current?.trim() || getPendingAiRedeem(undefined, owner)) {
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
      const code =
        (explicitInviteCode !== undefined ? explicitInviteCode : pendingInviteCodeRef.current?.trim()) || null;
      if (!code) {
        const existing = activeHandoffIdRef.current;
        if (existing) setStarterHandoffToken(existing);
        return existing ?? undefined;
      }
      setPreparingStorage(true);
      try {
        const preview =
          pendingInvitePreviewRef.current && pendingInviteCodeRef.current?.trim() === code
            ? pendingInvitePreviewRef.current
            : await checkInviteCode(code);
        if (isAttemptStale()) return undefined;
        const hasReplay = await hasPendingBriandReplay(code);
        if (isAttemptStale()) return undefined;
        const hasBriand = (preview.scopes.briand?.remainingUses ?? 0) > 0 || hasReplay;
        const hasStorage = (preview.scopes.storage?.remainingUses ?? 0) > 0;
        if ((!preview.valid || (!hasBriand && !hasStorage)) && !hasReplay) {
          throw new Error(INVALID_INVITE_MESSAGE);
        }

        let handoffId: string | undefined;
        if (hasStorage) {
          const handoff = await createStorageHandoff(code);
          if (isAttemptStale()) return undefined;
          if (handoff) {
            handoffId = handoff.handoffId;
            activeHandoffIdRef.current = handoff.handoffId;
            setStarterHandoffToken(handoff.handoffId);
            setPlanPrepared(true);
          }
        }
        let briandPersisted = true;
        if (hasBriand && !hasPendingForOwner()) {
          await redeemBriandPlan(code);
          if (isAttemptStale()) return undefined;
          briandPersisted = hasPendingForOwner();
          if (briandPersisted) setPlanPrepared(true);
        }
        if (briandPersisted) {
          pendingInviteCodeRef.current = null;
          pendingInvitePreviewRef.current = null;
          setPendingInviteCode(null);
          setPendingInviteState(null);
          setPendingInvitePreviewState(null);
        }
        return handoffId;
      } finally {
        setPreparingStorage(false);
      }
    },
    [],
  );

  const clearForSignInOnly = useCallback(() => {
    setPendingInvite(null);
    setPendingInvitePreview(null);
    activeHandoffIdRef.current = null;
    setStarterHandoffToken(undefined);
    setInviteApplyError('');
  }, [setPendingInvite, setPendingInvitePreview]);

  const dismissInviteError = useCallback(() => {
    setInviteApplyError('');
  }, []);

  const clearInviteAppliedNote = useCallback(() => {
    setInviteAppliedNote('');
  }, []);

  const resetInviteState = useCallback(
    (options?: { clearInFlight?: boolean; clearPreparing?: boolean; clearNote?: boolean }) => {
      if (options?.clearInFlight) {
        connectedSetupRef.current = null;
        applyingInvitePromiseRef.current = null;
      }
      if (options?.clearPreparing) setPreparingStorage(false);
      activeHandoffIdRef.current = null;
      setStarterHandoffToken(undefined);
      setApplyingInvite(false);
      setInviteApplyError('');
      setPlanPrepared(hasPendingForOwner(browserData.getSnapshot().did));
      if (options?.clearNote) setInviteAppliedNote('');
    },
    [],
  );

  return {
    sessionFenceRef,
    pendingInviteCode,
    pendingInvitePreview,
    planPrepared,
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
