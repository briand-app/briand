import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Check, ExternalLink, LoaderCircle, Lock, Ticket, X } from 'lucide-react';
import type { AccountEntitlementOverview } from '../api';
import {
  DEFAULT_MINT_URL,
  PENDING_BRIAND_PREFIX,
  clearPendingBriandTokens,
  getPendingBriandTokens,
  getPendingInviteCode,
  getSavedMintChangeCredits,
  planBriandAllocation,
  redeemInviteForBriand,
  retryPendingBriandTokens,
  sameTokenBatch,
  setPendingInviteCode,
  type BlindToken,
  type BriandAllocationMode,
  type InvitePreview,
  type RedeemInviteResult,
} from '../mint';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { errorText } from '../shared/ui';
import { formatBriandPackSummary, redeemBlindTokensOnGateway, verifyMintInviteCode } from './useOnboardingInvite';

export interface InviteRedeemCardProps {
  ownerDid: string;
  vmSeatActive: boolean;
  mintUrl?: string;
  initialInviteCode?: string | null;
  compact?: boolean;
  onRedeemed(result: RedeemInviteResult | { status: AccountEntitlementOverview }): void;
  onDismissPending?: () => void;
}

function formatAllocationSummary(plan: ReturnType<typeof planBriandAllocation>): string {
  return formatBriandPackSummary(plan.vmDaysAdded, plan.llmUsdAdded) || 'No Briand pack selected';
}

export function InviteRedeemCard({
  ownerDid,
  vmSeatActive,
  mintUrl,
  initialInviteCode,
  compact = false,
  onRedeemed,
  onDismissPending,
}: InviteRedeemCardProps) {
  const activeMintUrl = (mintUrl || DEFAULT_MINT_URL).trim().replace(/\/+$/, '');
  const [code, setCode] = useState(() => (initialInviteCode ?? getPendingInviteCode() ?? '').trim());
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [checkedCode, setCheckedCode] = useState('');
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [successNote, setSuccessNote] = useState('');
  const [mode, setMode] = useState<BriandAllocationMode>(() => (vmSeatActive ? 'llm_only' : 'starter'));
  const [savedChangeCredits, setSavedChangeCredits] = useState(() => getSavedMintChangeCredits(ownerDid));
  const [pendingTokens, setPendingTokens] = useState<BlindToken[]>(() => getPendingBriandTokens(ownerDid));
  const [clearableBatch, setClearableBatch] = useState<BlindToken[] | null>(null);
  const pendingTokensCount = pendingTokens.length;
  const canClearPending = Boolean(clearableBatch && sameTokenBatch(clearableBatch, pendingTokens));
  const inFlightRef = useRef(false);
  const checkSeqRef = useRef(0);
  const ownerDidRef = useRef(ownerDid);
  ownerDidRef.current = ownerDid;
  const clearableBatchRef = useRef(clearableBatch);
  clearableBatchRef.current = clearableBatch;

  const syncLocalTokenState = useCallback((did: string) => {
    const nextPending = getPendingBriandTokens(did);
    setSavedChangeCredits(getSavedMintChangeCredits(did));
    setPendingTokens(nextPending);
    setClearableBatch(current => (current && sameTokenBatch(current, nextPending) ? current : null));
    return nextPending;
  }, []);

  useEffect(() => {
    setMode(vmSeatActive ? 'llm_only' : 'starter');
  }, [vmSeatActive]);

  useEffect(() => {
    syncLocalTokenState(ownerDid);
    setClearableBatch(null);
    setError('');
    setSuccessNote('');
  }, [ownerDid, syncLocalTokenState]);

  useEffect(() => {
    if (!ownerDid || typeof window === 'undefined') return;
    const pendingKey = `${PENDING_BRIAND_PREFIX}${ownerDid}`;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== pendingKey) return;
      const nextPending = syncLocalTokenState(ownerDid);
      if (clearableBatchRef.current && !sameTokenBatch(clearableBatchRef.current, nextPending)) {
        setClearableBatch(null);
        setError('');
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [ownerDid, syncLocalTokenState]);

  const redeemOnGateway = useCallback(
    (blindTokens: readonly BlindToken[]) => redeemBlindTokensOnGateway(ownerDid, blindTokens),
    [ownerDid],
  );

  const checkCode = useCallback(
    async (candidate: string) => {
      const trimmed = candidate.trim();
      if (!trimmed) {
        setError('Enter an invite code first.');
        return;
      }
      const seq = ++checkSeqRef.current;
      setChecking(true);
      setError('');
      setSuccessNote('');
      try {
        const res = await verifyMintInviteCode(trimmed, { mintUrl: activeMintUrl });
        if (seq !== checkSeqRef.current) return;
        if (!res.ok) {
          setPreview(null);
          setCheckedCode('');
          setError(res.error);
          return;
        }
        setPreview(res.preview);
        setCheckedCode(res.code);
      } finally {
        if (seq === checkSeqRef.current) setChecking(false);
      }
    },
    [activeMintUrl],
  );

  useEffect(() => {
    const prefilled = (initialInviteCode ?? getPendingInviteCode() ?? '').trim();
    if (!prefilled) return;
    setCode(prefilled);
    void checkCode(prefilled);
  }, [initialInviteCode, checkCode]);

  const effectivePreviewCredits = preview && preview.valid && checkedCode === code.trim() ? preview.credits : 0;
  const totalAvailableCredits = effectivePreviewCredits + savedChangeCredits;

  const starterPlan = useMemo(
    () => planBriandAllocation(totalAvailableCredits, vmSeatActive ? 'extend_vm' : 'starter'),
    [totalAvailableCredits, vmSeatActive],
  );
  const llmOnlyPlan = useMemo(() => planBriandAllocation(totalAvailableCredits, 'llm_only'), [totalAvailableCredits]);
  const activePlan = mode === 'llm_only' ? llmOnlyPlan : starterPlan;

  async function applyInvite(event: FormEvent) {
    event.preventDefault();
    if (inFlightRef.current || applying) return;
    const currentPending = getPendingBriandTokens(ownerDid);
    if (currentPending.length > 0) {
      setPendingTokens(currentPending);
      setError('Finish applying your pending credits above before redeeming another invite.');
      return;
    }
    const trimmed = code.trim();
    if (!trimmed && savedChangeCredits < 4) {
      setError('Enter an invite code first.');
      return;
    }

    const activeOwner = ownerDid;
    inFlightRef.current = true;
    setApplying(true);
    setError('');
    setSuccessNote('');
    try {
      // If user typed a code without clicking "Check" first, preview it cleanly so
      // invalid/small codes surface clear feedback before exchanging.
      const claimedCode = trimmed;
      if (trimmed && (!preview || checkedCode !== trimmed)) {
        const checked = await verifyMintInviteCode(trimmed, { mintUrl: activeMintUrl });
        if (ownerDidRef.current !== activeOwner) return;
        if (!checked.ok) {
          setError(checked.error);
          return;
        }
        setPreview(checked.preview);
        setCheckedCode(checked.code);
      }

      const selectedMode: BriandAllocationMode =
        mode === 'llm_only' ? 'llm_only' : vmSeatActive ? 'extend_vm' : 'starter';

      const result = await redeemInviteForBriand({
        ownerDid: activeOwner,
        inviteCode: claimedCode || undefined,
        mode: selectedMode,
        mintUrl: activeMintUrl,
        redeemOnGateway,
      });

      if (ownerDidRef.current !== activeOwner) return;
      syncLocalTokenState(activeOwner);
      setSavedChangeCredits(result.changeCredits);

      if (result.pendingExisting) {
        setError('Finish applying your pending credits above before redeeming another invite.');
        return;
      }

      if (claimedCode) {
        setCode('');
        setPreview(null);
        setCheckedCode('');
        setPendingInviteCode(null);
      }

      if (result.applied) {
        setSuccessNote(
          `Added ${formatBriandPackSummary(result.vmDaysAdded, result.llmUsdAdded, ' and ')} to your Briand account.${result.changeCredits > 0 ? ` ${result.changeCredits} credit(s) saved for later.` : ''}`,
        );
        onRedeemed(result);
      } else {
        setSuccessNote(
          `Saved ${result.changeCredits} credit(s) ($${(result.changeCredits * 0.25).toFixed(2)}). Briand packs start at 4 credits ($1.00).`,
        );
      }
    } catch (err) {
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalTokenState(activeOwner);
      setError(errorText(err));
    } finally {
      inFlightRef.current = false;
      setApplying(false);
    }
  }

  async function finishPending() {
    if (inFlightRef.current || applying) return;
    const activeOwner = ownerDid;
    const attemptedBatch = getPendingBriandTokens(activeOwner);
    inFlightRef.current = true;
    setApplying(true);
    setError('');
    setSuccessNote('');
    try {
      const response = await retryPendingBriandTokens({ ownerDid: activeOwner, redeemOnGateway });
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalTokenState(activeOwner);
      setClearableBatch(null);
      if (response) {
        const summary = formatBriandPackSummary(
          response.redeemed.addedVmDays,
          response.redeemed.addedLlmMicros / 1_000_000,
          ' and ',
        );
        setSuccessNote(`Applied ${summary || 'pending credits'} to your Briand account.`);
        onRedeemed({ status: response.status });
      }
    } catch (err) {
      if (ownerDidRef.current !== activeOwner) return;
      const latestPending = syncLocalTokenState(activeOwner);
      setClearableBatch(
        latestPending.length > 0 && sameTokenBatch(attemptedBatch, latestPending) ? latestPending : null,
      );
      setError(errorText(err));
    } finally {
      inFlightRef.current = false;
      setApplying(false);
    }
  }

  async function clearPending() {
    if (inFlightRef.current || applying) return;
    const activeOwner = ownerDid;
    const expected = clearableBatch ?? pendingTokens;
    inFlightRef.current = true;
    setApplying(true);
    setError('');
    setSuccessNote('');
    try {
      const cleared = await clearPendingBriandTokens(activeOwner, expected);
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalTokenState(activeOwner);
      setClearableBatch(null);
      if (!cleared) {
        setError('Pending credits changed in another tab. Review the current batch before clearing.');
        return;
      }
      setSuccessNote('Cleared pending batch. You can redeem another invite now.');
    } catch (err) {
      if (ownerDidRef.current !== activeOwner) return;
      syncLocalTokenState(activeOwner);
      setError(errorText(err));
    } finally {
      inFlightRef.current = false;
      setApplying(false);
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

      {pendingTokensCount > 0 && (
        <div className="invite-recovery-box" role="status">
          <span>
            {pendingTokensCount} Briand credit {pendingTokensCount === 1 ? 'token is' : 'tokens are'} waiting to be
            applied. Finish this batch before adding another invite.
          </span>
          <button
            type="button"
            className="button primary small"
            disabled={applying}
            onClick={() => void finishPending()}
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
      )}

      <form className="invite-redeem-form" onSubmit={e => void applyInvite(e)}>
        <div className="invite-input-row">
          <input
            aria-label="Invite code"
            type="text"
            value={code}
            disabled={applying || pendingTokensCount > 0}
            onChange={e => {
              const next = e.target.value;
              setCode(next);
              setError('');
              setSuccessNote('');
              if (next.trim() !== checkedCode) setPreview(null);
            }}
            placeholder="ENBOX-XXXX-XXXX"
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            className="button secondary small"
            disabled={checking || applying || pendingTokensCount > 0 || !code.trim()}
            onClick={() => void checkCode(code)}
          >
            {checking ? <LoaderCircle size={13} className="spin" /> : 'Check'}
          </button>
        </div>

        {(effectivePreviewCredits > 0 || savedChangeCredits > 0) && (
          <div className="invite-preview-box">
            <div className="invite-preview-badges">
              {effectivePreviewCredits > 0 && (
                <span className="pill success">
                  {effectivePreviewCredits} {effectivePreviewCredits === 1 ? 'credit' : 'credits'} ($
                  {(effectivePreviewCredits * 0.25).toFixed(2)})
                </span>
              )}
              {savedChangeCredits > 0 && (
                <span className="pill muted">
                  +{savedChangeCredits} saved change (${(savedChangeCredits * 0.25).toFixed(2)})
                </span>
              )}
            </div>

            {totalAvailableCredits >= 4 ? (
              <div className="invite-allocation-options" role="radiogroup" aria-label="How to apply credits">
                <label className={`invite-choice${mode !== 'llm_only' ? ' is-selected' : ''}`}>
                  <input
                    type="radio"
                    name={`invite-mode-${ownerDid}`}
                    checked={mode !== 'llm_only'}
                    onChange={() => setMode(vmSeatActive ? 'extend_vm' : 'starter')}
                  />
                  <span>
                    <strong>
                      {vmSeatActive
                        ? 'Extend Workspace Pass (+30d) + AI credits'
                        : '30-day Workspace Pass + AI credits'}
                    </strong>
                    <small>{formatAllocationSummary(starterPlan)}</small>
                  </span>
                </label>
                <label className={`invite-choice${mode === 'llm_only' ? ' is-selected' : ''}`}>
                  <input
                    type="radio"
                    name={`invite-mode-${ownerDid}`}
                    checked={mode === 'llm_only'}
                    onChange={() => setMode('llm_only')}
                  />
                  <span>
                    <strong>All as AI credits</strong>
                    <small>{formatAllocationSummary(llmOnlyPlan)}</small>
                  </span>
                </label>
              </div>
            ) : (
              <p className="field-hint">
                Briand packs start at 4 credits ($1.00). Save these credits toward your next invite, or spend 1 credit
                per 50 MiB/yr of storage in{' '}
                <a href={`${DEFAULT_WALLET_URL}/settings/credits`} target="_blank" rel="noopener noreferrer">
                  Enbox Wallet <ExternalLink size={12} />
                </a>
                .
              </p>
            )}
          </div>
        )}

        <div className="invite-actions-row">
          <button
            type="submit"
            className="button primary small"
            disabled={applying || checking || pendingTokensCount > 0 || (!code.trim() && savedChangeCredits < 4)}
          >
            {applying && <LoaderCircle size={13} className="spin" />}
            {!code.trim() && savedChangeCredits >= 4
              ? `Apply saved credits ($${(activePlan.creditsUsed * 0.25).toFixed(2)})`
              : totalAvailableCredits > 0 && totalAvailableCredits < 4
                ? 'Save credits'
                : 'Apply invite'}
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
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
