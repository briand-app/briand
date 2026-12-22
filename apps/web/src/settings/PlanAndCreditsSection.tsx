import { Coins, LoaderCircle } from 'lucide-react';
import type { AccountEntitlementOverview, AccountOverviewResponse } from '../api';
import { retrySignInNow } from '../inference-auth';
import { InviteRedeemCard } from '../shell/InviteRedeemCard';

function formatUsd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

function grantDescription(grant: NonNullable<AccountEntitlementOverview['grants']>[number]): string {
  if (grant.kind === 'vm-seat') return `${grant.amount}-day Workspace Pass`;
  if (grant.kind === 'llm-credit') return `${formatUsd(grant.amount)} AI credits`;
  if (grant.unit.includes('vm')) return `Operator adjustment (${grant.amount}d pass)`;
  return `Operator credit adjustment (${formatUsd(grant.amount)})`;
}

export function PlanAndCreditsSection({
  ownerDid,
  overview,
  entitlements,
  loadingOverview,
  overviewError,
  onReloadOverview,
  onRedeemedStatus,
}: {
  ownerDid: string;
  overview: AccountOverviewResponse | null;
  entitlements: AccountEntitlementOverview | null;
  loadingOverview: boolean;
  overviewError: string;
  onReloadOverview(): void;
  onRedeemedStatus(status?: AccountEntitlementOverview): void;
}) {
  const lowCredits = Boolean(
    entitlements?.entitlementsEnforced &&
      !entitlements.suspended &&
      entitlements.llmRemainingMicros > 0 &&
      entitlements.llmRemainingMicros < 500_000,
  );
  const passExpiresSoon = Boolean(
    entitlements?.entitlementsEnforced &&
      !entitlements.suspended &&
      entitlements.vmSeatActive &&
      entitlements.vmSeatExpiresAt &&
      Date.parse(entitlements.vmSeatExpiresAt) - Date.now() < 3 * 86_400_000,
  );
  const creditPill = !entitlements
    ? null
    : !entitlements.entitlementsEnforced
      ? { tone: 'muted', label: 'Free preview' }
      : entitlements.suspended
        ? { tone: 'warn', label: 'Paused' }
        : !entitlements.vmSeatActive || entitlements.llmRemainingMicros <= 0
          ? { tone: 'warn', label: 'Needs credits' }
          : lowCredits || passExpiresSoon
            ? { tone: 'warn', label: lowCredits ? 'Low credits' : 'Pass expiring soon' }
            : { tone: 'success', label: 'Active' };

  const creditPercent =
    entitlements && entitlements.llmGrantedMicros > 0
      ? Math.min(100, Math.round((entitlements.llmRemainingMicros / entitlements.llmGrantedMicros) * 100))
      : 0;

  return (
    <div className="settings-section settings-section-grid">
      <div className="settings-section-label">
        <h2>
          <Coins size={17} /> Plan &amp; Credits
        </h2>
        <p>Briand AI credits, Workspace Pass, and invite code redemption.</p>
      </div>
      <div className="settings-body">
        {loadingOverview && !entitlements && !overviewError && (
          <p className="field-hint" role="status" style={{ marginTop: 0, marginBottom: 12 }}>
            <LoaderCircle size={13} className="spin" /> Loading your plan and credits…
          </p>
        )}
        {overviewError && (
          <div className="error-banner" role="alert" style={{ marginBottom: 12 }}>
            <span>{overviewError}</span>
            <div>
              <button
                type="button"
                onClick={() => {
                  retrySignInNow();
                  onReloadOverview();
                }}
              >
                Retry
              </button>
            </div>
          </div>
        )}
        {entitlements && creditPill && (
          <>
            <div className="overview-head-row">
              <span className={`pill ${creditPill.tone}`}>{creditPill.label}</span>
              {overview?.llmUsage && overview.llmUsage.periodCalls > 0 && (
                <span className="field-hint" style={{ margin: 0 }}>
                  30-day usage: {formatUsd(overview.llmUsage.periodSpentMicros)} across {overview.llmUsage.periodCalls}{' '}
                  {overview.llmUsage.periodCalls === 1 ? 'call' : 'calls'}
                </span>
              )}
            </div>

            <div className="overview-metrics">
              <div className="overview-metric-card">
                <span className="overview-metric-label">Briand AI credits</span>
                <strong className="overview-metric-value">{formatUsd(entitlements.llmRemainingMicros)}</strong>
                <small className="overview-metric-sub">
                  {formatUsd(entitlements.llmSpentMicros)} spent of {formatUsd(entitlements.llmGrantedMicros)} granted
                </small>
                {entitlements.llmGrantedMicros > 0 && (
                  <div className={`overview-progress${lowCredits ? ' is-warn' : ''}`} aria-hidden="true">
                    <span style={{ width: `${creditPercent}%` }} />
                  </div>
                )}
              </div>

              <div className="overview-metric-card">
                <span className="overview-metric-label">Workspace pass</span>
                <strong className="overview-metric-value">
                  {entitlements.vmSeatActive && entitlements.vmSeatExpiresAt
                    ? new Date(entitlements.vmSeatExpiresAt).toLocaleDateString()
                    : entitlements.entitlementsEnforced
                      ? 'Inactive'
                      : 'Preview'}
                </strong>
                <small className="overview-metric-sub">
                  {entitlements.vmSeatActive
                    ? passExpiresSoon
                      ? 'Expires soon — extend below'
                      : 'Active Briand workspace access'
                    : entitlements.entitlementsEnforced
                      ? 'Required for background workspace'
                      : 'Included during preview'}
                </small>
              </div>
            </div>
          </>
        )}

        <InviteRedeemCard
          ownerDid={ownerDid}
          vmSeatActive={entitlements?.vmSeatActive ?? false}
          mintUrl={overview?.mintUrl}
          onRedeemed={result => onRedeemedStatus(result.status)}
        />

        {entitlements?.grants && entitlements.grants.length > 0 && (
          <details className="settings-details">
            <summary>Credit history ({entitlements.grants.length})</summary>
            <ul className="settings-model-list">
              {entitlements.grants.slice(0, 12).map(grant => (
                <li key={grant.grantId}>
                  <span>{grantDescription(grant)}</span>
                  <code>
                    {new Date(grant.createdAt).toLocaleDateString()} ·{' '}
                    {grant.source === 'blind-token' ? 'Invite' : 'Operator'}
                  </code>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </div>
  );
}
