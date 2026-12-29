import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { ArrowRight, ExternalLink, Fingerprint, Globe, Lock, Palette, User, Wallet } from 'lucide-react';
import { safeWebSourceUrl } from '@briand/shared/web-sources';
import { ApiError, type AccountOverviewResponse, type ModelRouting, type SpeechVoiceOption } from '../api';
import { gatewayApi } from '../approval-service';
import { browserBackground } from '../background-client';
import { isConfidentialMode } from '../confidential/config';
import { KeyLockerSettingsSection } from '../confidential/KeyLockerSettingsSection';
import { browserData } from '../enbox';
import { retrySignInNow } from '../inference-auth';
import type { UserProfile } from '../profile-service';
import { ThemeChoiceControl } from '../shared/ThemeToggle';
import { CopyButton, PageHeader, PanelFallback, errorText } from '../shared/ui';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { AssistantSettingsSection } from './AssistantSettingsSection';
import { MemoryDreamingSection } from './MemoryDreamingSection';
import { NotificationsSection } from './NotificationsSection';
import { PlanAndCreditsSection } from './PlanAndCreditsSection';
import { NodeStorageSection, WorkspaceSection } from './WorkspaceAndStorageSections';

const UsagePanel = lazy(() => import('./UsagePanel'));

export default function SettingsPage({
  connected,
  needsRenewal,
  tenantInactive = false,
  ownerDid,
  delegateDid,
  grantExpiresAt,
  model,
  models,
  busy,
  profile,
  avatarUrl,
  heroUrl,
  onEditProfile,
  ttsReady,
  ttsVoices,
  ttsVoice,
  keyLockerReady,
  onSelectTtsVoice,
  onPreviewTtsVoice,
  onConnect,
  onRenew,
  onDisconnect,
}: {
  connected: boolean;
  needsRenewal: boolean;
  tenantInactive?: boolean;
  ownerDid?: string;
  delegateDid?: string;
  grantExpiresAt?: string;
  model?: string;
  models?: Partial<ModelRouting>;
  busy: boolean;
  profile?: UserProfile | null;
  avatarUrl?: string;
  heroUrl?: string;
  onEditProfile?(): void;
  ttsReady?: boolean;
  ttsVoices?: readonly SpeechVoiceOption[];
  ttsVoice?: string;
  keyLockerReady?: boolean;
  onSelectTtsVoice?(voiceId: string): void;
  onPreviewTtsVoice?(voiceId: string, signal: AbortSignal): Promise<{ audio: ArrayBuffer; contentType: string }>;
  onConnect(): void;
  onRenew(): void;
  onDisconnect(): void;
}) {
  const [overview, setOverview] = useState<AccountOverviewResponse | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState('');
  const [overviewRev, setOverviewRev] = useState(0);
  const reloadOverview = () => setOverviewRev(n => n + 1);

  useEffect(() => {
    if (!connected || !ownerDid || needsRenewal || tenantInactive) {
      setOverview(null);
      setOverviewError('');
      setLoadingOverview(false);
      return;
    }
    let active = true;
    const isCurrent = () => active && browserData.getSnapshot().did === ownerDid;
    setLoadingOverview(true);
    setOverviewError('');
    void (async () => {
      try {
        const res = await gatewayApi<AccountOverviewResponse>(
          '/account/overview',
          {},
          { expectedOwner: ownerDid, requireConnectedPhase: false },
        );
        if (!res?.accountId) throw new ApiError('Overview unavailable.', 404);
        if (isCurrent()) {
          setOverview(res);
          setOverviewError('');
        }
      } catch (err) {
        if (isCurrent()) setOverviewError(errorText(err));
      } finally {
        if (isCurrent()) setLoadingOverview(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [connected, ownerDid, needsRenewal, tenantInactive, overviewRev]);

  const entitlements = overview?.entitlements ?? null;
  const walletCreditsHref = overview?.walletCreditsUrl || `${DEFAULT_WALLET_URL}/settings/credits`;
  const safeWebsite = safeWebSourceUrl(profile?.data.website?.trim());

  const account = useRef<HTMLDivElement>(null);
  const preferences = useRef<HTMLDivElement>(null);
  const plan = useRef<HTMLDivElement>(null);
  const activity = useRef<HTMLDivElement>(null);
  const hasPlan = connected && !needsRenewal && Boolean((ownerDid && !tenantInactive) || overview?.storage);

  function jumpTo(group: HTMLDivElement | null) {
    group?.focus({ preventScroll: true });
    group?.scrollIntoView({ block: 'start' });
  }

  return (
    <section className="page narrow settings-page" aria-label="Settings">
      <PageHeader
        section="settings"
        title="Settings"
        description="Manage your account and choose how Briand works for you."
      />
      <nav className="settings-nav" aria-label="Settings sections">
        <button onClick={() => jumpTo(account.current)}>Account</button>
        <button onClick={() => jumpTo(preferences.current)}>Preferences</button>
        {hasPlan && <button onClick={() => jumpTo(plan.current)}>Plan &amp; storage</button>}
        {connected && !needsRenewal && <button onClick={() => jumpTo(activity.current)}>Activity</button>}
      </nav>
      <div className="settings-group" ref={account} tabIndex={-1} role="group" aria-label="Account">
        {connected && !needsRenewal && onEditProfile && (
          <div className="settings-section settings-section-grid">
            <div className="settings-section-label">
              <h2>
                <User size={17} /> Your profile
              </h2>
              <p>Choose what’s public and what name only Briand can see.</p>
            </div>
            <div className="settings-body">
              <div className="settings-profile-card">
                {heroUrl && (
                  <div className="settings-profile-hero">
                    <img src={heroUrl} alt="Profile hero banner" />
                  </div>
                )}
                <div className="settings-profile-row">
                  <span className="settings-profile-avatar" aria-hidden="true">
                    {avatarUrl ? <img src={avatarUrl} alt="" /> : <User size={20} />}
                  </span>
                  <div className="settings-profile-meta">
                    <div className="profile-preview-name-row">
                      <strong>{profile?.data.displayName?.trim() || 'No profile yet'}</strong>
                      {profile?.data.pronouns && <span className="pill muted">{profile.data.pronouns}</span>}
                      {profile?.isNewlyCreated && <span className="pill warn">Default setup</span>}
                    </div>
                    {profile?.data.tagline && <p className="settings-note">{profile.data.tagline}</p>}
                    {profile?.data.bio && <p className="field-hint">{profile.data.bio}</p>}
                    <div className="settings-profile-badges">
                      {profile?.data.location && <span className="pill muted">{profile.data.location}</span>}
                      {safeWebsite && (
                        <a className="pill muted" href={safeWebsite} target="_blank" rel="noopener noreferrer">
                          <Globe size={11} /> Website
                        </a>
                      )}
                      {profile?.realName && (
                        <span className="profile-privacy-pill is-private">
                          <Lock size={11} aria-hidden="true" /> Private name: {profile.realName}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
              <div className="settings-buttons">
                <button
                  type="button"
                  className={`button ${profile?.isNewlyCreated ? 'primary' : 'secondary'}`}
                  disabled={busy}
                  onClick={onEditProfile}
                >
                  {profile?.isNewlyCreated ? 'Set up profile' : 'Edit profile'} <ArrowRight size={15} />
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="settings-section settings-section-grid">
          <div className="settings-section-label">
            <h2>
              <Wallet size={17} /> Enbox Wallet
            </h2>
            <p>Manage who can access your data.</p>
          </div>
          <div className="settings-body">
            <span
              className={`pill ${!connected ? 'muted' : tenantInactive ? 'danger' : needsRenewal ? 'warn' : 'success'}`}
            >
              {!connected
                ? 'Not connected'
                : tenantInactive
                  ? 'Enbox Node inactive'
                  : needsRenewal
                    ? 'Access needs renewing'
                    : 'Connected'}
            </span>
            <p className="settings-note">
              {tenantInactive
                ? 'This identity’s Enbox Node isn’t active. Activate storage in Enbox Wallet (Credits & Storage) or disconnect and sign in with an active identity.'
                : 'Your Briand workspace and connected tools can read and update the collections you approve, including while this tab is closed.'}
            </p>
            {grantExpiresAt && !tenantInactive && (
              <p className="field-hint">Current approval expires {new Date(grantExpiresAt).toLocaleString()}.</p>
            )}
            <div className="settings-buttons">
              {tenantInactive ? (
                <>
                  <button className="button primary" disabled={busy} onClick={onDisconnect}>
                    Disconnect &amp; switch wallet <ArrowRight size={15} />
                  </button>
                  <a className="button secondary" href={DEFAULT_WALLET_URL} target="_blank" rel="noopener noreferrer">
                    Open Enbox Wallet <ExternalLink size={14} />
                  </a>
                </>
              ) : (
                <>
                  <button
                    className={`button ${!connected || needsRenewal ? 'primary' : 'secondary'}`}
                    disabled={busy}
                    onClick={() => (connected ? onRenew() : onConnect())}
                  >
                    {connected ? 'Renew wallet access' : 'Connect wallet'} <ArrowRight size={15} />
                  </button>
                  {connected && (
                    <button className="button secondary" disabled={busy} onClick={onDisconnect}>
                      Disconnect
                    </button>
                  )}
                </>
              )}
            </div>

            {(ownerDid || delegateDid) && (
              <details className="settings-details">
                <summary>
                  <Fingerprint size={15} /> Identity details
                </summary>
                <p>
                  One wallet connection lets Briand work here and continue requested tasks while this tab is closed. You
                  can review or revoke access in your wallet.
                </p>
                {(
                  [
                    ['Your identity', ownerDid, 'The decentralized ID that owns your Enbox Node and data.'],
                    ['Briand signer', delegateDid, 'The key this app uses to act on your behalf.'],
                  ] as const
                ).map(
                  ([label, value, help]) =>
                    value && (
                      <div className="identity" key={label}>
                        <span>{label}</span>
                        <small>{help}</small>
                        <code>{value}</code>
                        <CopyButton text={value} label="Copy ID" />
                      </div>
                    ),
                )}
              </details>
            )}
          </div>
        </div>
      </div>
      <div className="settings-group" ref={preferences} tabIndex={-1} role="group" aria-label="Preferences">
        <div className="settings-section settings-section-grid">
          <div className="settings-section-label">
            <h2>
              <Palette size={17} /> Appearance
            </h2>
            <p>Choose a theme or follow your device settings.</p>
          </div>
          <div className="settings-body">
            <ThemeChoiceControl />
            <p className="field-hint">Saved in this browser.</p>
          </div>
        </div>
        <AssistantSettingsSection
          connected={connected}
          model={model}
          models={models}
          ttsReady={ttsReady}
          ttsVoices={ttsVoices}
          ttsVoice={ttsVoice}
          onSelectTtsVoice={onSelectTtsVoice}
          onPreviewTtsVoice={onPreviewTtsVoice}
        />

        <NotificationsSection
          connected={connected}
          ownerDid={ownerDid}
          needsRenewal={needsRenewal}
          tenantInactive={tenantInactive}
          keyLockerReady={keyLockerReady}
        />

        {connected && !needsRenewal && (
          <MemoryDreamingSection
            connected={connected}
            ownerDid={ownerDid}
            needsRenewal={needsRenewal}
            tenantInactive={tenantInactive}
            keyLockerReady={keyLockerReady}
          />
        )}
        {isConfidentialMode() && <KeyLockerSettingsSection ownerDid={ownerDid} keyLockerReady={keyLockerReady} />}
      </div>
      {hasPlan && (
        <div className="settings-group" ref={plan} tabIndex={-1} role="group" aria-label="Plan and storage">
          {connected && ownerDid && !needsRenewal && !tenantInactive && (
            <PlanAndCreditsSection
              ownerDid={ownerDid}
              overview={overview}
              entitlements={entitlements}
              loadingOverview={loadingOverview}
              overviewError={overviewError}
              onReloadOverview={reloadOverview}
              onRedeemedStatus={status => {
                if (status) {
                  setOverview(prev => (prev ? { ...prev, entitlements: status } : prev));
                }
                retrySignInNow();
                void browserBackground.ensureReady().catch(() => {});
                reloadOverview();
              }}
            />
          )}

          {connected && !needsRenewal && overview?.storage && (
            <NodeStorageSection
              storage={overview.storage}
              walletCreditsHref={walletCreditsHref}
              loadingOverview={loadingOverview}
              onReloadOverview={reloadOverview}
            />
          )}
        </div>
      )}
      {connected && !needsRenewal && (
        <div className="settings-group" ref={activity} tabIndex={-1} role="group" aria-label="Activity">
          <WorkspaceSection workspace={overview?.workspace} onStopped={reloadOverview} />
          {ownerDid && (
            <div className="settings-section">
              <Suspense fallback={<PanelFallback label="Loading usage…" />}>
                <UsagePanel key={ownerDid} ownerDid={ownerDid} />
              </Suspense>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
