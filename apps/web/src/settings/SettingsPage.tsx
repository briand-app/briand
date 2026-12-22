import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Bell,
  Coins,
  ExternalLink,
  Fingerprint,
  Globe,
  HardDrive,
  LoaderCircle,
  Lock,
  Moon,
  Palette,
  PauseCircle,
  RefreshCw,
  Server,
  Sparkles,
  Square,
  Trash2,
  User,
  Volume2,
  Wallet,
} from 'lucide-react';
import {
  api,
  ApiError,
  type AccountDwnNodeStatus,
  type AccountEntitlementOverview,
  type AccountOverviewResponse,
  type ModelRouting,
  type SpeechVoiceOption,
} from '../api';
import { SpeechPlayer, type SpeechPlayerState } from '../voice-speech';
import { browserBackground, backgroundApi } from '../background-client';
import type { MemoryDreamConfig, MemoryDreamMode } from '@briand/shared/memory';
import type { BackgroundSchedule } from '@briand/shared/background-jobs';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type PushSubscriptionPublic,
} from '@briand/shared/routines';
import {
  fetchPushConfig,
  getPushPermissionState,
  isWebPushSupported,
  sendTestPush,
  subscribeToWebPush,
  unsubscribePushDevice,
  updateNotificationPreferences,
} from '../push-client';
import { browserData } from '../enbox-client';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { ensureInferenceSession, retrySignInNow } from '../inference-auth';
import { InviteRedeemCard } from '../shell/InviteRedeemCard';
import { CopyButton, PageHeader, PanelFallback, errorText } from '../shared/ui';
import { ThemeChoiceControl } from '../shared/ThemeToggle';
import { setAppAbEnabled, setAppAbVariant, useAppAb } from '../app-ab';
import { setModuleAuthoringOptIn, useModuleAuthoring } from '../module-authoring';
import type { UserProfile } from '../profile-service';
import './settings.css';

const UsagePanel = lazy(() => import('./UsagePanel'));

const MODEL_ROLE_LABELS: Array<[keyof ModelRouting, string]> = [
  ['chat', 'Chat & tool coordination'],
  ['catalog', 'Structured cataloguing'],
  ['appPlanning', 'App planning'],
  ['appCode', 'App code builder'],
  ['specialist', 'Specialist analysis'],
  ['webSearch', 'Web search'],
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const scaled = bytes / 1024 ** exp;
  return `${scaled >= 10 || exp === 0 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[exp]}`;
}

function formatUsd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

function dwnProviderLabel(provider: AccountDwnNodeStatus['provider']): string {
  if (provider === 'enbox-cf-east') return 'Enbox Cloud · US East';
  if (provider === 'enbox-cf-west') return 'Enbox Cloud · US West';
  return 'External Enbox Node';
}

function dwnHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

function grantDescription(grant: NonNullable<AccountEntitlementOverview['grants']>[number]): string {
  if (grant.kind === 'vm-seat') return `${grant.amount}-day Workspace Pass`;
  if (grant.kind === 'llm-credit') return `${formatUsd(grant.amount)} AI credits`;
  if (grant.unit.includes('vm')) return `Operator adjustment (${grant.amount}d pass)`;
  return `Operator credit adjustment (${formatUsd(grant.amount)})`;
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
  const [stopping, setStopping] = useState(false);
  const [stopMessage, setStopMessage] = useState('');
  const [stopError, setStopError] = useState('');
  const [previewState, setPreviewState] = useState<SpeechPlayerState>('idle');
  const [previewError, setPreviewError] = useState('');
  const previewPlayerRef = useRef<SpeechPlayer | null>(null);
  const [overview, setOverview] = useState<AccountOverviewResponse | null>(null);
  const [fallbackEntitlements, setFallbackEntitlements] = useState<AccountEntitlementOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState('');
  const [dreamConfig, setDreamConfig] = useState<MemoryDreamConfig>({ enabled: true, intervalHours: 12, mode: 'auto' });
  const [dreamSchedule, setDreamSchedule] = useState<BackgroundSchedule | null>(null);
  const [dreamSaving, setDreamSaving] = useState(false);
  const [dreamRunning, setDreamRunning] = useState(false);
  const [dreamNotice, setDreamNotice] = useState('');
  const [dreamError, setDreamError] = useState('');
  const [pushVapidKey, setPushVapidKey] = useState('');
  const [pushPrefs, setPushPrefs] = useState<NotificationPreferences>({ ...DEFAULT_NOTIFICATION_PREFERENCES });
  const [pushSubs, setPushSubs] = useState<PushSubscriptionPublic[]>([]);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNotice, setPushNotice] = useState('');
  const [pushError, setPushError] = useState('');
  const ab = useAppAb();
  const moduleAuthoring = useModuleAuthoring();

  const loadOverview = useCallback(async () => {
    if (!connected || !ownerDid || needsRenewal || tenantInactive) {
      setOverview(null);
      setFallbackEntitlements(null);
      setOverviewError('');
      return;
    }
    const expected = ownerDid;
    setLoadingOverview(true);
    setOverviewError('');
    try {
      const enbox = await browserData.localAccess(expected);
      await ensureInferenceSession(enbox);
      if (browserData.getSnapshot().did !== expected) return;
      try {
        const res = await api<AccountOverviewResponse>('/account/overview');
        if (!res?.accountId) throw new ApiError('Overview unavailable.', 404);
        if (browserData.getSnapshot().did === expected) {
          setOverview(res);
          setFallbackEntitlements(res.entitlements);
          setOverviewError('');
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          const summary = await api<AccountEntitlementOverview>('/entitlements');
          if (browserData.getSnapshot().did === expected) {
            setOverview(null);
            setFallbackEntitlements(summary);
            setOverviewError('');
          }
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (browserData.getSnapshot().did === expected) {
        setOverviewError(errorText(err));
      }
    } finally {
      if (browserData.getSnapshot().did === expected) {
        setLoadingOverview(false);
      }
    }
  }, [connected, ownerDid, needsRenewal, tenantInactive]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (!connected || !ownerDid || needsRenewal || tenantInactive) return;
    let active = true;
    void backgroundApi<{ schedule: BackgroundSchedule | null; config: MemoryDreamConfig }>('/memory/dream')
      .then(res => {
        if (!active) return;
        if (res.config) setDreamConfig(res.config);
        setDreamSchedule(res.schedule ?? null);
      })
      .catch(() => {});
    void fetchPushConfig()
      .then(res => {
        if (!active) return;
        setPushVapidKey(res.vapidPublicKey);
        setPushPrefs(res.preferences);
        setPushSubs(res.subscriptions);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [connected, ownerDid, needsRenewal, tenantInactive]);

  async function saveDreamSettings(next: MemoryDreamConfig) {
    setDreamConfig(next);
    setDreamSaving(true);
    setDreamNotice('');
    setDreamError('');
    try {
      const res = await backgroundApi<{ schedule: BackgroundSchedule; config: MemoryDreamConfig }>(
        '/memory/dream/schedule',
        {
          method: 'PUT',
          body: JSON.stringify(next),
        },
      );
      setDreamConfig(res.config);
      setDreamSchedule(res.schedule);
      setDreamNotice(
        res.config.enabled
          ? `Memory consolidation scheduled every ${res.config.intervalHours}h.`
          : 'Automatic memory consolidation paused.',
      );
    } catch (error) {
      setDreamError(errorText(error));
    } finally {
      setDreamSaving(false);
    }
  }

  async function runDreamNow() {
    setDreamRunning(true);
    setDreamNotice('');
    setDreamError('');
    try {
      await backgroundApi('/memory/dream/run', {
        method: 'POST',
        body: JSON.stringify({ requestId: `settings-${Date.now()}`, mode: dreamConfig.mode }),
      });
      setDreamNotice('Memory consolidation started. Check Your memory → Dream journal for the summary.');
    } catch (error) {
      setDreamError(errorText(error));
    } finally {
      setDreamRunning(false);
    }
  }

  useEffect(() => {
    return () => {
      previewPlayerRef.current?.dispose();
      previewPlayerRef.current = null;
    };
  }, []);

  function toggleVoicePreview() {
    if (!onPreviewTtsVoice) return;
    if (previewState !== 'idle' && previewPlayerRef.current) {
      previewPlayerRef.current.stop();
      setPreviewState('idle');
      return;
    }
    setPreviewError('');
    previewPlayerRef.current?.dispose();
    const selected = ttsVoice || ttsVoices?.[0]?.id || '';
    const player = new SpeechPlayer({
      synthesize: (_text, signal) => onPreviewTtsVoice(selected, signal),
      onStateChange: state => {
        setPreviewState(state);
      },
      onError: err => {
        setPreviewState('idle');
        setPreviewError(errorText(err));
      },
    });
    previewPlayerRef.current = player;
    setPreviewState('buffering');
    player.unlock();
    player.enqueue('preview');
    player.finishQueue();
  }

  async function stopBackground() {
    setStopping(true);
    setStopMessage('');
    setStopError('');
    try {
      await browserBackground.disable();
      setStopMessage('Background work is stopped. It starts again the next time you send a request.');
      void loadOverview();
    } catch (error) {
      setStopError(errorText(error));
    } finally {
      setStopping(false);
    }
  }

  const entitlements = overview?.entitlements ?? fallbackEntitlements;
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

  const workspace = overview?.workspace;
  const workspacePill = !workspace
    ? null
    : workspace.status === 'running'
      ? { tone: 'success', label: 'Awake' }
      : workspace.status === 'suspended'
        ? { tone: 'muted', label: 'Sleeping' }
        : { tone: 'muted', label: 'Ready on demand' };

  const walletCreditsHref = overview?.walletCreditsUrl || `${DEFAULT_WALLET_URL}/settings/credits`;
  const creditPercent =
    entitlements && entitlements.llmGrantedMicros > 0
      ? Math.min(100, Math.round((entitlements.llmRemainingMicros / entitlements.llmGrantedMicros) * 100))
      : 0;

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
                    {profile?.data.website && (
                      <a className="pill muted" href={profile.data.website} target="_blank" rel="noopener noreferrer">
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
                <a className="button secondary" href={DEFAULT_WALLET_URL} target="_blank" rel="noreferrer">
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
                      void loadOverview();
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
                      30-day usage: {formatUsd(overview.llmUsage.periodSpentMicros)} across{' '}
                      {overview.llmUsage.periodCalls} {overview.llmUsage.periodCalls === 1 ? 'call' : 'calls'}
                    </span>
                  )}
                </div>

                <div className="overview-metrics">
                  <div className="overview-metric-card">
                    <span className="overview-metric-label">Briand AI credits</span>
                    <strong className="overview-metric-value">{formatUsd(entitlements.llmRemainingMicros)}</strong>
                    <small className="overview-metric-sub">
                      {formatUsd(entitlements.llmSpentMicros)} spent of {formatUsd(entitlements.llmGrantedMicros)}{' '}
                      granted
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
              onRedeemed={result => {
                if (result.status) {
                  setFallbackEntitlements(result.status);
                  setOverview(prev => (prev ? { ...prev, entitlements: result.status! } : prev));
                }
                retrySignInNow();
                void browserBackground.ensureReady().catch(() => {});
                void loadOverview();
              }}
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
      )}

      {connected && !needsRenewal && (
        <div className="settings-section settings-section-grid">
          <div className="settings-section-label">
            <h2>
              <Server size={17} /> Briand Workspace
            </h2>
            <p>
              Your private Briand workspace runs requested tasks and scheduled app refreshes when this tab is closed.
            </p>
          </div>
          <div className="settings-body">
            {workspace && workspacePill && (
              <div className="overview-workspace-box">
                <div className="overview-head-row">
                  <span className={`pill ${workspacePill.tone}`}>{workspacePill.label}</span>
                  {workspace.provisioned && workspace.region && (
                    <span className="field-hint" style={{ margin: 0 }}>
                      {workspace.provider === 'cloudflare' ? 'Briand Cloud' : 'Workspace'} · {workspace.region}
                    </span>
                  )}
                </div>
                {workspace.provisioned ? (
                  <dl className="overview-kv">
                    <div>
                      <dt>Resources</dt>
                      <dd>
                        {workspace.vcpus ?? 1} vCPU · {workspace.memoryMb ?? 512} MB memory · {workspace.volumeGb ?? 1}{' '}
                        GB
                      </dd>
                    </div>
                    <div>
                      <dt>Active time</dt>
                      <dd>{workspace.activeHours.toFixed(2)} hrs</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="field-hint">Starts automatically the first time you chat or run a background task.</p>
                )}
              </div>
            )}
            <p>Stopping cancels active jobs and turns off scheduled app refreshes.</p>
            <button className="button secondary" disabled={stopping} onClick={() => void stopBackground()}>
              {stopping ? <LoaderCircle size={14} className="spin" /> : <PauseCircle size={14} />} Stop background work
            </button>
            {stopMessage && (
              <p className="inline-notice" role="status">
                {stopMessage}
              </p>
            )}
            {stopError && (
              <p className="inline-error" role="alert">
                {stopError}
              </p>
            )}
          </div>
        </div>
      )}

      {connected && !needsRenewal && (
        <div className="settings-section settings-section-grid" data-testid="settings-memory-dreaming">
          <div className="settings-section-label">
            <h2>
              <Moon size={17} /> Memory Dreaming
            </h2>
            <p>
              Periodically reconciles conversations, memories, and authorized records to deduplicate, archive expired
              facts, and sharpen recall — skipped automatically at zero cost when idle.
            </p>
          </div>
          <div className="settings-body">
            <label className="settings-toggle-row">
              <input
                type="checkbox"
                checked={dreamConfig.enabled}
                disabled={dreamSaving}
                onChange={event => void saveDreamSettings({ ...dreamConfig, enabled: event.target.checked })}
              />
              <span>Enable periodic memory consolidation</span>
            </label>
            <div className="dream-settings-grid">
              <label className="field">
                <span>Cadence</span>
                <select
                  value={String(dreamConfig.intervalHours)}
                  disabled={dreamSaving || !dreamConfig.enabled}
                  onChange={event =>
                    void saveDreamSettings({ ...dreamConfig, intervalHours: Number(event.target.value) })
                  }
                >
                  <option value="6">Every 6 hours</option>
                  <option value="12">Every 12 hours (Default)</option>
                  <option value="24">Every 24 hours</option>
                  <option value="168">Weekly</option>
                </select>
              </label>
              <label className="field">
                <span>Update policy</span>
                <select
                  value={dreamConfig.mode}
                  disabled={dreamSaving}
                  onChange={event =>
                    void saveDreamSettings({ ...dreamConfig, mode: event.target.value as MemoryDreamMode })
                  }
                >
                  <option value="auto">Auto-apply safe updates (with Undo)</option>
                  <option value="review">Review everything first</option>
                </select>
              </label>
            </div>
            {dreamSchedule?.enabled && (
              <p className="field-hint">Next scheduled run: {new Date(dreamSchedule.nextRunAt).toLocaleString()}</p>
            )}
            <div className="settings-buttons">
              <button
                type="button"
                className="button secondary"
                disabled={dreamRunning || dreamSaving}
                onClick={() => void runDreamNow()}
              >
                {dreamRunning ? <LoaderCircle size={14} className="spin" /> : <Moon size={14} />} Run consolidation now
              </button>
            </div>
            {dreamNotice && (
              <p className="inline-notice" role="status">
                {dreamNotice}
              </p>
            )}
            {dreamError && (
              <p className="inline-error" role="alert">
                {dreamError}
              </p>
            )}
          </div>
        </div>
      )}

      {connected && !needsRenewal && overview?.storage && (
        <div className="settings-section settings-section-grid">
          <div className="settings-section-label">
            <h2>
              <HardDrive size={17} /> Enbox Node Storage
            </h2>
            <p>Your chats, memories, and apps stay in your Enbox Node. Enbox Wallet manages your Enbox Node storage.</p>
          </div>
          <div className="settings-body">
            {overview.storage.resolutionError && <p className="field-hint">{overview.storage.resolutionError}</p>}

            {overview.storage.dwnNodes.length === 0 ? (
              <p className="settings-note">No Enbox Node endpoints were advertised on your identity yet.</p>
            ) : (
              <div className="dwn-node-list">
                {overview.storage.dwnNodes.map(node => {
                  const limitBytes = node.storage?.limitBytes ?? 0;
                  const usedBytes = node.storage?.usedBytes ?? 0;
                  const pct = limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 100)) : 0;
                  const isFull = limitBytes > 0 && pct >= 98;
                  const isHigh = limitBytes > 0 && pct >= 85 && !isFull;
                  return (
                    <div className="dwn-node-card" key={node.endpoint}>
                      <div className="dwn-node-head">
                        <div>
                          <strong className="dwn-node-host">{dwnHost(node.endpoint)}</strong>
                          <span className="dwn-node-provider">{dwnProviderLabel(node.provider)}</span>
                        </div>
                        <span
                          className={`pill ${!node.reachable ? 'warn' : node.suspended ? 'warn' : node.registered === false ? 'muted' : isFull ? 'danger' : isHigh ? 'warn' : 'success'}`}
                        >
                          {!node.reachable
                            ? 'Unreachable'
                            : node.suspended
                              ? 'Paused'
                              : node.registered === false
                                ? 'Not registered'
                                : isFull
                                  ? 'Storage full'
                                  : isHigh
                                    ? 'Almost full'
                                    : 'Online'}
                        </span>
                      </div>

                      {node.storage && node.registered !== false && (
                        <div className="dwn-node-metrics">
                          <div className="dwn-node-usage-row">
                            <span>
                              <strong>{formatBytes(usedBytes)}</strong>
                              {limitBytes > 0 ? ` used of ${formatBytes(limitBytes)}` : ' used'}
                            </span>
                            {node.storage.messageCount !== null && (
                              <span className="dwn-node-msgs">
                                {node.storage.messageCount.toLocaleString()} records
                              </span>
                            )}
                          </div>
                          {limitBytes > 0 && (
                            <div
                              className={`overview-progress${isFull ? ' is-full' : isHigh ? ' is-warn' : ''}`}
                              aria-hidden="true"
                            >
                              <span style={{ width: `${pct}%` }} />
                            </div>
                          )}
                        </div>
                      )}

                      {(isFull || isHigh) && (
                        <p className="inline-error" style={{ marginTop: 4 }}>
                          {isFull
                            ? 'Your Enbox Node is full and new saves will fail.'
                            : 'Your Enbox Node is nearly full.'}{' '}
                          <a
                            href={walletCreditsHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ textDecoration: 'underline', fontWeight: 600 }}
                          >
                            Add storage in Enbox Wallet
                          </a>
                        </p>
                      )}

                      {node.leases.length > 0 && (
                        <p className="field-hint">
                          Active storage plans:{' '}
                          {node.leases
                            .map(l => `${formatBytes(l.bytes)} until ${new Date(l.expiresAt).toLocaleDateString()}`)
                            .join(' · ')}
                        </p>
                      )}

                      {node.note && <p className="field-hint">{node.note}</p>}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="settings-buttons">
              <a className="button secondary" href={walletCreditsHref} target="_blank" rel="noopener noreferrer">
                Manage storage in Enbox Wallet <ExternalLink size={14} />
              </a>
              <button
                type="button"
                className="button secondary small"
                disabled={loadingOverview}
                onClick={() => {
                  retrySignInNow();
                  void loadOverview();
                }}
              >
                {loadingOverview ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />} Refresh
              </button>
            </div>
          </div>
        </div>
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

      <div className="settings-section settings-section-grid">
        <div className="settings-section-label">
          <h2>
            <Sparkles size={17} /> Assistant
          </h2>
          <p>How replies are produced and what needs your approval.</p>
        </div>
        <div className="settings-body">
          <p>Routine saves follow each collection’s preference; sensitive changes always ask first.</p>
          {connected &&
            ttsReady &&
            ttsVoices &&
            ttsVoices.length > 0 &&
            onSelectTtsVoice &&
            (() => {
              const activeOption = ttsVoices.find(v => v.id === (ttsVoice || ttsVoices[0]?.id)) ?? ttsVoices[0];
              return (
                <div className="field" style={{ marginTop: 14 }}>
                  <label htmlFor="settings-briand-voice">Briand voice</label>
                  <div className="settings-voice-row">
                    <select
                      id="settings-briand-voice"
                      value={ttsVoice || ttsVoices[0]?.id || ''}
                      onChange={event => {
                        previewPlayerRef.current?.stop();
                        setPreviewState('idle');
                        setPreviewError('');
                        onSelectTtsVoice(event.target.value);
                      }}
                    >
                      {ttsVoices.map(v => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                          {v.tone ? ` · ${v.tone}` : ''}
                          {v.accent ? ` · ${v.accent}` : ''}
                        </option>
                      ))}
                    </select>
                    {onPreviewTtsVoice && (
                      <button
                        type="button"
                        className={`button secondary small${previewState !== 'idle' ? ' is-active' : ''}`}
                        onClick={toggleVoicePreview}
                      >
                        {previewState === 'buffering' ? (
                          <LoaderCircle size={13} className="spin" />
                        ) : previewState === 'speaking' ? (
                          <Square size={12} fill="currentColor" />
                        ) : (
                          <Volume2 size={14} />
                        )}
                        {previewState === 'buffering' ? 'Loading…' : previewState === 'speaking' ? 'Stop' : 'Preview'}
                      </button>
                    )}
                  </div>
                  <p className="field-hint">
                    {activeOption?.tone
                      ? `${activeOption.tone}${activeOption.accent ? ` (${activeOption.accent})` : ''} · `
                      : ''}
                    Used for Read Aloud and Voice Mode. Saved in this browser.
                  </p>
                  {previewError && <p className="inline-error">{previewError}</p>}
                </div>
              );
            })()}
          <div className="field" style={{ marginTop: 14 }}>
            <label className="background-check" htmlFor="settings-module-authoring">
              <input
                id="settings-module-authoring"
                type="checkbox"
                checked={
                  moduleAuthoring.serverMode === 'enabled'
                    ? true
                    : moduleAuthoring.serverMode === 'disabled'
                      ? false
                      : moduleAuthoring.optedIn
                }
                disabled={moduleAuthoring.serverMode !== 'opt-in'}
                onChange={event => setModuleAuthoringOptIn(event.target.checked)}
              />
              <span>Allow private collection proposals (experimental)</span>
            </label>
            <p className="field-hint">
              {moduleAuthoring.serverMode === 'disabled'
                ? 'New collection proposals are currently turned off by the server. Any private collections you already imported remain readable and editable.'
                : moduleAuthoring.serverMode === 'enabled'
                  ? 'Briand can propose a private, owner-only collection when no built-in collection fits. Nothing is imported or saved until you review and approve it.'
                  : 'When turned on, Briand can propose a private, owner-only collection if no built-in collection fits your request. Every proposal pauses for your review before import or wallet approval. Saved in this browser.'}
            </p>
          </div>
          {(model || (models && MODEL_ROLE_LABELS.some(([key]) => models[key]))) && (
            <details className="settings-details">
              <summary>Model details</summary>
              {model && (
                <p className="field-hint">
                  Default reply model: <code>{model}</code>
                </p>
              )}
              {models && MODEL_ROLE_LABELS.some(([key]) => models[key]) && (
                <ul className="settings-model-list">
                  {MODEL_ROLE_LABELS.filter(([key]) => models[key]).map(([key, label]) => (
                    <li key={key}>
                      <span>{label}</span> <code>{models[key]}</code>
                    </li>
                  ))}
                </ul>
              )}
            </details>
          )}
          {ab.enabled && ab.variants.length > 0 && (
            <div className="field" style={{ marginTop: 14 }}>
              <label htmlFor="settings-ab-variant">App builder A/B variant</label>
              <select
                id="settings-ab-variant"
                value={ab.variantId}
                onChange={event => setAppAbVariant(event.target.value)}
              >
                <option value="">
                  Server default ({models?.appPlanning ?? 'default'} / {models?.appCode ?? 'default'})
                </option>
                {ab.variants.map(variant => (
                  <option key={variant.id} value={variant.id}>
                    {variant.label}
                  </option>
                ))}
              </select>
              <p className="field-hint">
                Active builder models: <code>{ab.activeVariant?.appPlanning ?? models?.appPlanning ?? 'default'}</code>{' '}
                / <code>{ab.activeVariant?.appCode ?? models?.appCode ?? 'default'}</code>
                {' · '}
                <button type="button" className="text-button" onClick={() => setAppAbEnabled(false)}>
                  Hide A/B controls
                </button>
              </p>
            </div>
          )}
        </div>
      </div>

      <div className="settings-section settings-section-grid">
        <div className="settings-section-label">
          <h2>
            <Bell size={17} /> Notifications
          </h2>
          <p>Browser and PWA alerts for briefings, watches, and requests waiting on you.</p>
        </div>
        <div className="settings-body">
          {!connected ? (
            <p className="field-hint">Connect your wallet to manage push notifications.</p>
          ) : !isWebPushSupported() ? (
            <p className="field-hint">
              This browser does not support Web Push notifications. Routines will still post briefings inside your
              Inbox.
            </p>
          ) : (
            <>
              {pushError && <p className="inline-error">{pushError}</p>}
              {pushNotice && <p className="field-hint">{pushNotice}</p>}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className="button secondary small"
                  disabled={pushBusy || !pushVapidKey || getPushPermissionState() === 'denied'}
                  onClick={async () => {
                    setPushBusy(true);
                    setPushError('');
                    setPushNotice('');
                    try {
                      const sub = await subscribeToWebPush(pushVapidKey);
                      setPushSubs(prev => (prev.some(s => s.id === sub.id) ? prev : [sub, ...prev]));
                      setPushNotice('This device is now subscribed to Briand notifications.');
                    } catch (err) {
                      setPushError(errorText(err));
                    } finally {
                      setPushBusy(false);
                    }
                  }}
                >
                  {pushBusy ? <LoaderCircle size={13} className="spin" /> : <Bell size={13} />}
                  Enable on this device
                </button>
                {pushSubs.length > 0 && (
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={pushBusy}
                    onClick={async () => {
                      setPushBusy(true);
                      setPushError('');
                      setPushNotice('');
                      try {
                        const res = await sendTestPush();
                        setPushNotice(
                          res.delivered > 0 ? 'Test notification sent.' : 'No devices accepted the test notification.',
                        );
                      } catch (err) {
                        setPushError(errorText(err));
                      } finally {
                        setPushBusy(false);
                      }
                    }}
                  >
                    Send test
                  </button>
                )}
              </div>
              {getPushPermissionState() === 'denied' && (
                <p className="field-hint">Notifications are blocked in your browser settings for this site.</p>
              )}
              <div className="field" style={{ marginTop: 14, display: 'grid', gap: 8 }}>
                {(
                  [
                    ['pushEnabled', 'Allow push notifications'],
                    ['notifyRoutineBriefing', 'Scheduled briefings'],
                    ['notifyWatchAlert', 'Condition watch alerts'],
                    ['notifyJobNeedsYou', 'Requests waiting for your approval'],
                    ['notifyAppReady', 'Finished app builds'],
                  ] as const
                ).map(([key, label]) => (
                  <label className="background-check" key={key}>
                    <input
                      type="checkbox"
                      checked={pushPrefs[key]}
                      disabled={pushBusy || (key !== 'pushEnabled' && !pushPrefs.pushEnabled)}
                      onChange={async event => {
                        const next = { ...pushPrefs, [key]: event.target.checked };
                        setPushPrefs(next);
                        setPushError('');
                        try {
                          const saved = await updateNotificationPreferences({ [key]: event.target.checked });
                          setPushPrefs(saved);
                        } catch (err) {
                          setPushError(errorText(err));
                        }
                      }}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
              {pushSubs.length > 0 && (
                <ul className="settings-push-list">
                  {pushSubs.map(sub => (
                    <li className="settings-push-item" key={sub.id}>
                      <div>
                        <strong>{sub.label}</strong>
                        <small>
                          {sub.endpointHost}
                          {sub.lastDeliveredAt ? ` · Last sent ${new Date(sub.lastDeliveredAt).toLocaleString()}` : ''}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Remove ${sub.label}`}
                        disabled={pushBusy}
                        onClick={async () => {
                          setPushBusy(true);
                          setPushError('');
                          try {
                            await unsubscribePushDevice(sub.id, sub.endpointHost);
                            setPushSubs(prev => prev.filter(s => s.id !== sub.id));
                          } catch (err) {
                            setPushError(errorText(err));
                          } finally {
                            setPushBusy(false);
                          }
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </div>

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
