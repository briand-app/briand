import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Check, ExternalLink, LoaderCircle, Lock, Ticket, X } from 'lucide-react';
import { api, type AccountEntitlementOverview, type RedeemEntitlementsResponse } from './api';
import { browserData } from './enbox-client';
import { ensureInferenceSession, retrySignInNow } from './inference-auth';
import {
  DEFAULT_MINT_URL,
  getPendingBriandTokens,
  getPendingInviteCode,
  getSavedMintChangeCredits,
  planBriandAllocation,
  previewMintInvite,
  redeemInviteForBriand,
  retryPendingBriandTokens,
  setPendingInviteCode,
  type BlindToken,
  type BriandAllocationMode,
  type InvitePreview,
  type RedeemInviteResult,
} from './mint-client';
import { DEFAULT_WALLET_URL } from './wallet-config';
import { errorText } from './ui';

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
  const parts: string[] = [];
  if (plan.vmDaysAdded > 0) parts.push(`${plan.vmDaysAdded}-day Workspace Pass`);
  if (plan.llmUsdAdded > 0) parts.push(`$${plan.llmUsdAdded.toFixed(2)} AI credits`);
  return parts.length > 0 ? parts.join(' + ') : 'No Briand pack selected';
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
  const [pendingTokensCount, setPendingTokensCount] = useState(() => getPendingBriandTokens(ownerDid).length);

  useEffect(() => {
    setMode(vmSeatActive ? 'llm_only' : 'starter');
  }, [vmSeatActive]);

  useEffect(() => {
    setSavedChangeCredits(getSavedMintChangeCredits(ownerDid));
    setPendingTokensCount(getPendingBriandTokens(ownerDid).length);
  }, [ownerDid]);

  const redeemOnGateway = useCallback(
    async (blindTokens: readonly BlindToken[]): Promise<RedeemEntitlementsResponse> => {
      const enbox = await browserData.localAccess(ownerDid);
      retrySignInNow();
      await ensureInferenceSession(enbox);
      return api<RedeemEntitlementsResponse>('/entitlements/redeem', {
        method: 'POST',
        body: JSON.stringify({ blindTokens }),
      });
    },
    [ownerDid],
  );

  const checkCode = useCallback(
    async (candidate: string) => {
      const trimmed = candidate.trim();
      if (!trimmed) {
        setError('Enter an invite code first.');
        return;
      }
      setChecking(true);
      setError('');
      setSuccessNote('');
      try {
        const res = await previewMintInvite(trimmed, { mintUrl: activeMintUrl });
        if (!res.valid || res.remainingUses <= 0) {
          setPreview(null);
          setCheckedCode('');
          setError('That invite code is invalid, already used, or expired.');
          return;
        }
        setPreview(res);
        setCheckedCode(trimmed);
      } catch (err) {
        setPreview(null);
        setCheckedCode('');
        setError(errorText(err));
      } finally {
        setChecking(false);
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

  const effectivePreviewCredits =
    preview && preview.valid && checkedCode === code.trim() ? preview.credits : 0;
  const totalAvailableCredits = effectivePreviewCredits + savedChangeCredits;

  const starterPlan = useMemo(
    () => planBriandAllocation(totalAvailableCredits, vmSeatActive ? 'extend_vm' : 'starter'),
    [totalAvailableCredits, vmSeatActive],
  );
  const llmOnlyPlan = useMemo(
    () => planBriandAllocation(totalAvailableCredits, 'llm_only'),
    [totalAvailableCredits],
  );
  const activePlan = mode === 'llm_only' ? llmOnlyPlan : starterPlan;

  async function applyInvite(event: FormEvent) {
    event.preventDefault();
    const trimmed = code.trim();
    if (!trimmed && savedChangeCredits < 4) {
      setError('Enter an invite code first.');
      return;
    }

    setApplying(true);
    setError('');
    setSuccessNote('');
    try {
      // If user typed a code without clicking "Check" first, preview it cleanly so
      // invalid/small codes surface clear feedback before exchanging.
      let claimedCode = trimmed;
      if (trimmed && (!preview || checkedCode !== trimmed)) {
        const res = await previewMintInvite(trimmed, { mintUrl: activeMintUrl });
        if (!res.valid || res.remainingUses <= 0) {
          setError('That invite code is invalid, already used, or expired.');
          return;
        }
        setPreview(res);
        setCheckedCode(trimmed);
        if (res.credits + savedChangeCredits >= 4 && !compact) {
          // Wait for explicit allocation confirm when user hadn't seen credit value yet?
          // Better: apply immediately with smart default so 1-click redeem just works!
          claimedCode = trimmed;
        }
      }

      const selectedMode: BriandAllocationMode =
        mode === 'llm_only' ? 'llm_only' : vmSeatActive ? 'extend_vm' : 'starter';

      const result = await redeemInviteForBriand({
        ownerDid,
        inviteCode: claimedCode || undefined,
        mode: selectedMode,
        mintUrl: activeMintUrl,
        redeemOnGateway,
      });

      setSavedChangeCredits(result.changeCredits);
      setPendingTokensCount(getPendingBriandTokens(ownerDid).length);
      if (claimedCode) {
        setCode('');
        setPreview(null);
        setCheckedCode('');
        setPendingInviteCode(null);
      }

      if (result.applied) {
        const addedParts: string[] = [];
        if (result.vmDaysAdded > 0) addedParts.push(`${result.vmDaysAdded}-day Workspace Pass`);
        if (result.llmUsdAdded > 0) addedParts.push(`$${result.llmUsdAdded.toFixed(2)} AI credits`);
        setSuccessNote(
          `Added ${addedParts.join(' and ')} to your Briand account.${result.changeCredits > 0 ? ` ${result.changeCredits} credit(s) saved for later.` : ''}`,
        );
        onRedeemed(result);
      } else {
        setSuccessNote(
          `Saved ${result.changeCredits} credit(s) ($${(result.changeCredits * 0.25).toFixed(2)}). Briand packs start at 4 credits ($1.00).`,
        );
      }
    } catch (err) {
      setSavedChangeCredits(getSavedMintChangeCredits(ownerDid));
      setPendingTokensCount(getPendingBriandTokens(ownerDid).length);
      setError(errorText(err));
    } finally {
      setApplying(false);
    }
  }

  async function finishPending() {
    setApplying(true);
    setError('');
    setSuccessNote('');
    try {
      const response = await retryPendingBriandTokens({ ownerDid, redeemOnGateway });
      setPendingTokensCount(getPendingBriandTokens(ownerDid).length);
      if (response) {
        const parts: string[] = [];
        if (response.redeemed.addedVmDays > 0) parts.push(`${response.redeemed.addedVmDays}-day Workspace Pass`);
        if (response.redeemed.addedLlmMicros > 0) {
          parts.push(`$${(response.redeemed.addedLlmMicros / 1_000_000).toFixed(2)} AI credits`);
        }
        setSuccessNote(`Applied ${parts.join(' and ') || 'pending credits'} to your Briand account.`);
        onRedeemed({ status: response.status });
      }
    } catch (err) {
      setPendingTokensCount(getPendingBriandTokens(ownerDid).length);
      setError(errorText(err));
    } finally {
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
            {pendingTokensCount} Briand credit {pendingTokensCount === 1 ? 'token is' : 'tokens are'} ready to apply.
          </span>
          <button
            type="button"
            className="button primary small"
            disabled={applying}
            onClick={() => void finishPending()}
          >
            {applying && <LoaderCircle size={13} className="spin" />} Finish applying
          </button>
        </div>
      )}

      <form className="invite-redeem-form" onSubmit={e => void applyInvite(e)}>
        <div className="invite-input-row">
          <input
            aria-label="Invite code"
            type="text"
            value={code}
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
            disabled={checking || applying || !code.trim()}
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
                    <strong>{vmSeatActive ? 'Extend Workspace Pass (+30d) + AI credits' : '30-day Workspace Pass + AI credits'}</strong>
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
                Briand packs start at 4 credits ($1.00). Save these credits toward your next invite, or spend 1 credit per 50 MiB/yr of storage in{' '}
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
            disabled={applying || checking || (!code.trim() && savedChangeCredits < 4)}
          >
            {applying && <LoaderCircle size={13} className="spin" />}
            {!code.trim() && savedChangeCredits >= 4
              ? `Apply saved credits ($${((activePlan.creditsUsed) * 0.25).toFixed(2)})`
              : totalAvailableCredits > 0 && totalAvailableCredits < 4
                ? 'Save credits'
                : 'Apply invite'}
          </button>
          <span className="invite-privacy-note">
            <Lock size={12} aria-hidden="true" /> Private redemption — your invite code is never linked to your identity.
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
