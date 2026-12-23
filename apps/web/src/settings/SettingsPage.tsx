import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, ExternalLink, Fingerprint, Globe, Lock, Palette, User, Wallet } from 'lucide-react';
import {
  api,
  ApiError,
  type AccountEntitlementOverview,
  type AccountOverviewResponse,
  type ModelRouting,
  type SpeechVoiceOption,
} from '../api';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox-client';
import { ensureInferenceSession, retrySignInNow } from '../inference-auth';
import type { UserProfile } from '../profile-service';
import { ThemeChoiceControl } from '../shared/ThemeToggle';
import { CopyButton, PageHeader, PanelFallback, errorText } from '../shared/ui';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { AssistantSettingsSection } from './AssistantSettingsSection';
import { MemoryDreamingSection } from './MemoryDreamingSection';
import { NotificationsSection } from './NotificationsSection';
import { PlanAndCreditsSection } from './PlanAndCreditsSection';
import './settings.css';
import { NodeStorageSection, WorkspaceSection } from './WorkspaceAndStorageSections';

const UsagePanel = lazy(() => import('./UsagePanel'));

function safeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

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
  onSelectTtsVoice?(voiceId: string): void;
  onPreviewTtsVoice?(voiceId: string, signal: AbortSignal): Promise<{ audio: ArrayBuffer; contentType: string }>;
  onConnect(): void;
  onRenew(): void;
  onDisconnect(): void;
}) {
  const [overview, setOverview] = useState<AccountOverviewResponse | null>(null);
  const [fallbackEntitlements, setFallbackEntitlements] = useState<AccountEntitlementOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState('');
  const mountedRef = useRef(true);
  const overviewGenRef = useRef(0);
  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      overviewGenRef.current++;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    const gen = ++overviewGenRef.current;
    if (!connected || !ownerDid || needsRenewal || tenantInactive) {
      setOverview(null);
      setFallbackEntitlements(null);
      setOverviewError('');
      setLoadingOverview(false);
      return;
    }
    const expected = ownerDid;
    const isCurrent = () =>
      mountedRef.current &&
      overviewGenRef.current === gen &&
      ownerRef.current === expected &&
      browserData.getSnapshot().did === expected;
    setLoadingOverview(true);
    setOverviewError('');
    try {
      const enbox = await browserData.localAccess(expected);
      await ensureInferenceSession(enbox);
      if (!isCurrent()) return;
      try {
        const res = await api<AccountOverviewResponse>('/account/overview');
        if (!res?.accountId) throw new ApiError('Overview unavailable.', 404);
        if (isCurrent()) {
          setOverview(res);
          setFallbackEntitlements(res.entitlements);
          setOverviewError('');
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          const summary = await api<AccountEntitlementOverview>('/entitlements');
          if (isCurrent()) {
            setOverview(null);
            setFallbackEntitlements(summary);
            setOverviewError('');
          }
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (isCurrent()) {
        setOverviewError(errorText(err));
      }
    } finally {
      if (isCurrent()) {
        setLoadingOverview(false);
      }
    }
  }, [connected, ownerDid, needsRenewal, tenantInactive]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const entitlements = overview?.entitlements ?? fallbackEntitlements;
  const walletCreditsHref = overview?.walletCreditsUrl || `${DEFAULT_WALLET_URL}/settings/credits`;
  const safeWebsite = safeHttpUrl(profile?.data.website);

  return (
    <section className="page narrow" aria-label="Settings">
      <PageHeader title="Settings" description="Wallet, credits, workspace, storage, and preferences." />

      {connected && !needsRenewal && onEditProfile && (
        <div className="settings-section settings-section-grid">
          <div className="settings-section-label">
            <h2>
              <User size={17} /> Your profile
            </h2>
            <p>Public details on your Enbox Node and your optional private name for Briand.</p>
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
          <p>Your wallet controls who can access your Enbox Node.</p>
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
        </div>
      </div>

      {connected && ownerDid && !needsRenewal && !tenantInactive && (
        <PlanAndCreditsSection
          ownerDid={ownerDid}
          overview={overview}
          entitlements={entitlements}
          loadingOverview={loadingOverview}
          overviewError={overviewError}
          onReloadOverview={() => void loadOverview()}
          onRedeemedStatus={status => {
            if (status) {
              setFallbackEntitlements(status);
              setOverview(prev => (prev ? { ...prev, entitlements: status } : prev));
            }
            retrySignInNow();
            void browserBackground.ensureReady().catch(() => {});
            void loadOverview();
          }}
        />
      )}

      {connected && !needsRenewal && (
        <WorkspaceSection workspace={overview?.workspace} onStopped={() => void loadOverview()} />
      )}

      {connected && !needsRenewal && (
        <MemoryDreamingSection
          connected={connected}
          ownerDid={ownerDid}
          needsRenewal={needsRenewal}
          tenantInactive={tenantInactive}
        />
      )}

      {connected && !needsRenewal && overview?.storage && (
        <NodeStorageSection
          storage={overview.storage}
          walletCreditsHref={walletCreditsHref}
          loadingOverview={loadingOverview}
          onReloadOverview={() => void loadOverview()}
        />
      )}

      {connected && ownerDid && !needsRenewal && (
        <div className="settings-section">
          <Suspense fallback={<PanelFallback label="Loading usage…" />}>
            <UsagePanel key={ownerDid} ownerDid={ownerDid} />
          </Suspense>
        </div>
      )}

      {(ownerDid || delegateDid) && (
        <div className="settings-section settings-section-grid">
          <div className="settings-section-label">
            <h2>
              <Fingerprint size={17} /> Identity
            </h2>
            <p>
              One wallet connection lets Briand work here and continue requested tasks while this tab is closed. You can
              review or revoke access in your wallet.
            </p>
          </div>
          <div className="settings-body">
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
          </div>
        </div>
      )}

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
      />

      <div className="settings-section settings-section-grid">
        <div className="settings-section-label">
          <h2>
            <Palette size={17} /> Appearance
          </h2>
          <p>Light, dark, or whatever this device is set to.</p>
        </div>
        <div className="settings-body">
          <ThemeChoiceControl />
          <p className="field-hint">Saved in this browser.</p>
        </div>
      </div>
    </section>
  );
}
