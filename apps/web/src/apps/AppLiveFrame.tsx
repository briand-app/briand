import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Globe,
  LoaderCircle,
  LockKeyhole,
  Monitor,
  Pencil,
  RotateCw,
  Smartphone,
} from 'lucide-react';
import type { AppArtifact, AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import type { PersonalAppManifest } from '@briand/shared/personal-apps';
import { backgroundApi } from '../background-client';
import { isConfidentialMode } from '../confidential/config';
import { errorText } from '../shared/ui';
import { ExternalServicesList } from './AppPreviewParts';
import '../confidential/confidential.css';
import './apps.css';

export interface AppLiveFrameProps {
  appId: string;
  versionId: string;
  appName: string;
  publishedUrl?: string;
  /** True when publishedUrl serves this exact versionId. */
  versionIsPublished?: boolean;
  /** 'split' inside chat right pane, 'modal' inside Apps/Inbox dialog. */
  layout?: 'split' | 'modal';
  onEdit?: () => void;
}

const SANDBOX_URL = import.meta.env.VITE_APP_PREVIEW_SANDBOX_URL || 'https://preview.on.briand.app/sandbox';
const SANDBOX_ORIGIN = (() => {
  try {
    return new URL(SANDBOX_URL).origin;
  } catch {
    return 'https://preview.on.briand.app';
  }
})();
const PUBLISHED_APP_HOST_RE = /^[a-z]{2,20}-[a-z]{2,20}(?:-[a-z0-9]{1,8})?\.on\.briand\.app$/i;
const BOOT_TIMEOUT_MS = 10_000;

function decodeBase64Utf8(data: string): string {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function parseJsonSafe<T>(text: string | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function safePublishedAppUrl(url: string | undefined): string | undefined {
  if (!url || typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    if (typeof window !== 'undefined' && parsed.origin === window.location.origin) {
      return undefined;
    }
    if (parsed.protocol === 'https:' && PUBLISHED_APP_HOST_RE.test(parsed.hostname)) {
      return parsed.origin;
    }
    if (
      import.meta.env.DEV &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return parsed.origin;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function currentDocumentTheme(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

interface LoadedDraftArtifact {
  key: string;
  appJs?: string;
  stylesCss: string;
  manifest?: PersonalAppManifest;
  modules: unknown[];
  fixtures: Record<string, unknown>;
  previews?: AppPreviewScreenshot[];
}

export default function AppLiveFrame({
  appId,
  versionId,
  appName,
  publishedUrl,
  versionIsPublished = false,
  layout = 'split',
  onEdit,
}: AppLiveFrameProps) {
  const confidentialMode = isConfidentialMode();
  const safeUrl = useMemo(
    () => (versionIsPublished ? safePublishedAppUrl(publishedUrl) : undefined),
    [publishedUrl, versionIsPublished],
  );
  const isPublishedLive = Boolean(safeUrl);
  const embedPublishedIframe = isPublishedLive && !confidentialMode;
  const artifactKey = `${appId}:${versionId}`;

  const [dataMode, setDataMode] = useState<'live' | 'sample'>(() => (isPublishedLive ? 'live' : 'sample'));
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [selectedShotKey, setSelectedShotKey] = useState<string>('');
  const [zoomedShot, setZoomedShot] = useState(false);
  const [servicesOpen, setServicesOpen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [artifactAttempt, setArtifactAttempt] = useState(0);

  const [artifact, setArtifact] = useState<LoadedDraftArtifact | undefined>(undefined);
  const [artifactLoading, setArtifactLoading] = useState(false);
  const [artifactError, setArtifactError] = useState('');
  const [sandboxState, setSandboxState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [sandboxError, setSandboxError] = useState('');

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const portRef = useRef<MessagePort | null>(null);
  const bootSentRef = useRef(false);

  const currentArtifact = artifact?.key === artifactKey ? artifact : undefined;
  const confidentialLoading = confidentialMode && (artifactLoading || (!currentArtifact && !artifactError));
  const allPreviews = currentArtifact?.previews ?? [];
  const viewportPreviews = useMemo(() => {
    const matching = allPreviews.filter(item => item.viewport === viewport);
    return matching.length > 0 ? matching : allPreviews;
  }, [allPreviews, viewport]);
  const shotKeyOf = (id: string) => id.replace(/^(?:desktop|mobile)-/, '');
  const activeShot = useMemo(
    () => viewportPreviews.find(item => shotKeyOf(item.id) === selectedShotKey) ?? viewportPreviews[0],
    [viewportPreviews, selectedShotKey],
  );

  // Reset modes cleanly when switching to a different app or version.
  useEffect(() => {
    setDataMode(isPublishedLive ? 'live' : 'sample');
    setViewport('desktop');
    setSelectedShotKey('');
    setZoomedShot(false);
    setServicesOpen(false);
    setArtifactLoading(false);
    setArtifactError('');
    setSandboxError('');
    setSandboxState('idle');
    bootSentRef.current = false;
  }, [artifactKey, isPublishedLive]);

  // Load artifact for standard draft live sandboxing OR confidential static desktop/mobile screenshot review.
  useEffect(() => {
    if (!confidentialMode && isPublishedLive) {
      setArtifactLoading(false);
      return;
    }
    if (currentArtifact) {
      setArtifactLoading(false);
      return;
    }
    let disposed = false;
    setArtifactLoading(true);
    setArtifactError('');
    const artifactPath = confidentialMode
      ? `/apps/${encodeURIComponent(appId)}/versions/${encodeURIComponent(versionId)}/artifact?previewsOnly=1`
      : `/apps/${encodeURIComponent(appId)}/versions/${encodeURIComponent(versionId)}/artifact`;
    void backgroundApi<AppArtifact>(artifactPath)
      .then(res => {
        if (disposed) return;
        const fileMap = new Map((res.files ?? []).map(file => [file.path, file.data]));
        const readText = (path: string): string | undefined => {
          const encoded = fileMap.get(path);
          return encoded ? decodeBase64Utf8(encoded) : undefined;
        };
        const loaded: LoadedDraftArtifact = confidentialMode
          ? {
              key: artifactKey,
              stylesCss: '',
              manifest: parseJsonSafe<PersonalAppManifest | undefined>(readText('manifest.json'), undefined),
              modules: [],
              fixtures: {},
              previews: res.previews,
            }
          : {
              key: artifactKey,
              appJs: readText('app.js'),
              stylesCss: readText('styles.css') ?? '',
              manifest: parseJsonSafe<PersonalAppManifest | undefined>(readText('manifest.json'), undefined),
              modules: parseJsonSafe<unknown[]>(readText('modules.json'), []),
              fixtures: parseJsonSafe<Record<string, unknown>>(readText('fixtures.json'), {}),
              previews: res.previews,
            };
        setArtifact(loaded);
        setArtifactLoading(false);
        if (!confidentialMode && !loaded.appJs) {
          setSandboxError('This version does not contain an interactive bundle.');
          setSandboxState('error');
        }
      })
      .catch(err => {
        if (disposed) return;
        setArtifactError(errorText(err));
        setArtifactLoading(false);
        if (!confidentialMode) setSandboxState('error');
      });
    return () => {
      disposed = true;
      setArtifactLoading(false);
    };
  }, [appId, versionId, artifactKey, isPublishedLive, confidentialMode, currentArtifact, artifactAttempt]);

  const sendThemeToSandbox = useCallback(() => {
    if (confidentialMode) return;
    const theme = currentDocumentTheme();
    const port = portRef.current;
    if (!port) return;
    try {
      port.postMessage({ type: 'briand:preview-theme', theme });
    } catch {
      /* ignore detached port */
    }
  }, [confidentialMode]);

  // Keep the draft sandbox theme synced with Briand's light/dark toggle.
  useEffect(() => {
    const observer = new MutationObserver(() => sendThemeToSandbox());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [sendThemeToSandbox]);

  // Perform the one-time MessageChannel boot handshake with preview.on.briand.app/sandbox (standard mode only).
  // Confidential mode displays static worker-captured desktop/mobile screenshots instead of mounting a live iframe.
  const draftIframeActive = !confidentialMode && !isPublishedLive && Boolean(currentArtifact?.appJs);
  useLayoutEffect(() => {
    if (!draftIframeActive || !currentArtifact?.appJs) {
      portRef.current?.close();
      portRef.current = null;
      return;
    }
    bootSentRef.current = false;
    setSandboxState('loading');
    setSandboxError('');

    let disposed = false;
    let settled = false;
    let mountTimeout: number | undefined;
    const timeout = window.setTimeout(() => {
      if (disposed || bootSentRef.current) return;
      setSandboxError('Interactive preview did not respond in time.');
      setSandboxState('error');
    }, BOOT_TIMEOUT_MS);

    const onMessage = (event: MessageEvent) => {
      if (disposed) return;
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      if (event.origin !== SANDBOX_ORIGIN && event.origin !== 'null') return;
      const data = event.data as { type?: unknown } | null;
      if (!data || data.type !== 'briand:preview-ready' || bootSentRef.current) return;

      bootSentRef.current = true;
      window.clearTimeout(timeout);
      const channel = new MessageChannel();
      portRef.current?.close();
      portRef.current = channel.port1;
      mountTimeout = window.setTimeout(() => {
        if (disposed || settled) return;
        settled = true;
        setSandboxState('error');
        setSandboxError('Interactive preview timed out while starting.');
      }, BOOT_TIMEOUT_MS);

      channel.port1.onmessage = portEvent => {
        if (disposed) return;
        const msg = portEvent.data as { type?: unknown; message?: unknown } | null;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'briand:preview-mounted') {
          settled = true;
          if (mountTimeout !== undefined) window.clearTimeout(mountTimeout);
          setSandboxState('ready');
          setSandboxError('');
        } else if (msg.type === 'briand:preview-error') {
          settled = true;
          if (mountTimeout !== undefined) window.clearTimeout(mountTimeout);
          const message =
            typeof msg.message === 'string' && msg.message.trim()
              ? msg.message.trim()
              : 'Interactive preview encountered an error.';
          setSandboxError(message);
          setSandboxState('error');
        }
      };
      channel.port1.start();

      win.postMessage(
        {
          type: 'briand:preview-boot',
          theme: currentDocumentTheme(),
          appJs: currentArtifact.appJs,
          stylesCss: currentArtifact.stylesCss,
          manifest: currentArtifact.manifest ?? {},
          modules: currentArtifact.modules,
          fixtures: currentArtifact.fixtures,
        },
        '*',
        [channel.port2],
      );
    };

    window.addEventListener('message', onMessage);
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      if (mountTimeout !== undefined) window.clearTimeout(mountTimeout);
      window.removeEventListener('message', onMessage);
      portRef.current?.close();
      portRef.current = null;
    };
  }, [draftIframeActive, currentArtifact, reloadNonce]);

  const handleReload = () => {
    setSandboxError('');
    if (confidentialMode || (!isPublishedLive && (!currentArtifact?.appJs || artifactError))) {
      setArtifact(undefined);
      setArtifactError('');
      setArtifactAttempt(n => n + 1);
    }
    setReloadNonce(n => n + 1);
  };

  const publishedFrameSrc =
    embedPublishedIframe && safeUrl ? (dataMode === 'sample' ? `${safeUrl}/?demo=1` : `${safeUrl}/`) : undefined;
  const externalSources = currentArtifact?.manifest?.dataSources ?? [];
  const isSplit = layout === 'split';
  const showViewportToggle = confidentialMode || layout === 'modal';
  const missingBundleError =
    !isPublishedLive &&
    !confidentialMode &&
    !artifactLoading &&
    !artifactError &&
    !currentArtifact?.appJs &&
    sandboxError;

  return (
    <div className={`app-live-frame is-${layout}`}>
      <div className="app-live-toolbar" role="toolbar" aria-label={`${appName} preview controls`}>
        <div className="app-live-group">
          {!confidentialMode && isPublishedLive ? (
            <div className="segmented" role="group" aria-label="Data source">
              <button
                type="button"
                className={dataMode === 'live' ? 'is-active' : undefined}
                aria-pressed={dataMode === 'live'}
                onClick={() => setDataMode('live')}
              >
                My data
              </button>
              <button
                type="button"
                className={dataMode === 'sample' ? 'is-active' : undefined}
                aria-pressed={dataMode === 'sample'}
                onClick={() => setDataMode('sample')}
              >
                Sample data
              </button>
            </div>
          ) : (
            <span className="pill muted app-live-draft-pill">
              {confidentialMode ? 'Sample data screenshots' : 'Sample data (draft)'}
            </span>
          )}
          {externalSources.length > 0 && (
            <button
              type="button"
              className={`app-live-services-btn${servicesOpen ? ' is-active' : ''}`}
              aria-expanded={servicesOpen}
              onClick={() => setServicesOpen(open => !open)}
              title="External services used by this app"
            >
              <Globe size={12} aria-hidden="true" />
              <span>{externalSources.length === 1 ? '1 service' : `${externalSources.length} services`}</span>
            </button>
          )}
        </div>
        <div className="app-live-group">
          {showViewportToggle && (
            <div className="segmented is-icons" role="group" aria-label="Viewport size">
              <button
                type="button"
                className={viewport === 'desktop' ? 'is-active' : undefined}
                aria-pressed={viewport === 'desktop'}
                aria-label="Desktop width"
                title="Desktop (1280×800)"
                onClick={() => {
                  setViewport('desktop');
                  setZoomedShot(false);
                }}
              >
                <Monitor size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={viewport === 'mobile' ? 'is-active' : undefined}
                aria-pressed={viewport === 'mobile'}
                aria-label="Mobile width"
                title="Mobile (390×844)"
                onClick={() => {
                  setViewport('mobile');
                  setZoomedShot(false);
                }}
              >
                <Smartphone size={13} aria-hidden="true" />
              </button>
            </div>
          )}
          <button
            type="button"
            className="icon-button small"
            aria-label="Reload preview"
            title="Reload preview"
            onClick={handleReload}
          >
            <RotateCw size={14} aria-hidden="true" />
          </button>
          {isSplit && onEdit && (
            <button type="button" className="text-button" onClick={onEdit} title="Edit app">
              <Pencil size={13} aria-hidden="true" /> Edit
            </button>
          )}
          {isSplit && safeUrl && (
            <a
              className="icon-button small"
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open app in new tab"
              title="Open app in new tab"
            >
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          )}
        </div>
      </div>

      {servicesOpen && externalSources.length > 0 && (
        <div className="app-live-services-drawer" role="region" aria-label="External services">
          <ExternalServicesList sources={externalSources} />
        </div>
      )}

      {sandboxError && !missingBundleError && !confidentialMode && (
        <div className="app-live-notice" role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{sandboxError}</span>
          <button type="button" className="text-button" onClick={handleReload}>
            Retry live
          </button>
        </div>
      )}

      <div className={`app-live-stage${confidentialMode ? ' is-gallery' : ` is-${isSplit ? 'desktop' : viewport}`}`}>
        {embedPublishedIframe && publishedFrameSrc ? (
          <iframe
            key={`${publishedFrameSrc}:${reloadNonce}`}
            className="app-live-iframe"
            src={publishedFrameSrc}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="strict-origin"
            title={`${appName} (${dataMode === 'sample' ? 'sample data' : 'live data'})`}
          />
        ) : confidentialMode ? (
          <div className="app-screenshot-gallery" data-testid="private-screenshot-gallery">
            {isPublishedLive && safeUrl && (
              <div className="app-screenshot-published-bar" data-testid="private-published-external-only">
                <span>
                  <LockKeyhole size={14} aria-hidden="true" /> Published apps run on a separate origin outside{' '}
                  <code>private.briand.app</code>.
                </span>
                <a className="button small primary" href={safeUrl} target="_blank" rel="noopener noreferrer">
                  Open published app <ExternalLink size={13} aria-hidden="true" />
                </a>
              </div>
            )}
            {confidentialLoading ? (
              <div className="app-screenshot-status" role="status">
                <LoaderCircle className="spin" size={18} aria-hidden="true" />
                <span>Loading desktop &amp; mobile screenshots…</span>
              </div>
            ) : artifactError ? (
              <div className="app-screenshot-status is-error" role="alert">
                <AlertTriangle size={18} aria-hidden="true" />
                <span>{artifactError}</span>
                <button type="button" className="text-button" onClick={handleReload}>
                  Retry
                </button>
              </div>
            ) : activeShot ? (
              <>
                {viewportPreviews.length > 1 && (
                  <div className="app-screenshot-tabs" role="tablist" aria-label="Captured app screens">
                    {viewportPreviews.map(shot => (
                      <button
                        key={shot.id}
                        id={`shot-tab-${shot.id}`}
                        type="button"
                        role="tab"
                        aria-selected={shot.id === activeShot.id}
                        aria-controls={`shot-panel-${shot.id}`}
                        className={`chip${shot.id === activeShot.id ? ' active' : ''}`}
                        onClick={() => {
                          setSelectedShotKey(shotKeyOf(shot.id));
                          setZoomedShot(false);
                        }}
                      >
                        {shot.label}
                      </button>
                    ))}
                  </div>
                )}
                <figure
                  id={`shot-panel-${activeShot.id}`}
                  role={viewportPreviews.length > 1 ? 'tabpanel' : undefined}
                  aria-labelledby={viewportPreviews.length > 1 ? `shot-tab-${activeShot.id}` : undefined}
                  className={`app-screenshot-figure is-${activeShot.viewport}${zoomedShot ? ' is-zoomed' : ''}`}
                >
                  <button
                    type="button"
                    className="app-screenshot-img-btn"
                    aria-pressed={zoomedShot}
                    aria-label={zoomedShot ? 'Shrink screenshot' : `Expand ${activeShot.label} screenshot`}
                    onClick={() => setZoomedShot(z => !z)}
                  >
                    <img
                      src={`data:${activeShot.mimeType};base64,${activeShot.dataBase64}`}
                      alt={`${appName} — ${activeShot.label} (${activeShot.viewport}, sample dummy data)`}
                      width={activeShot.width}
                      height={activeShot.height}
                    />
                  </button>
                  <figcaption className="app-screenshot-caption">
                    <span>
                      <strong>{activeShot.label}</strong> · {activeShot.viewport === 'desktop' ? 'Desktop' : 'Mobile'} (
                      {activeShot.width}×{activeShot.height})
                    </span>
                    <span className="muted">
                      Screen {viewportPreviews.findIndex(s => s.id === activeShot.id) + 1} of {viewportPreviews.length}{' '}
                      · Sample dummy data (no personal records)
                    </span>
                  </figcaption>
                </figure>
              </>
            ) : (
              <div className="private-published-card" role="status" data-testid="private-screenshots-empty">
                <LockKeyhole size={22} aria-hidden="true" />
                <p>
                  No desktop or mobile screenshots were stored for this version yet. Rebuild the app or refresh after a
                  worker update to capture sample-data previews.
                </p>
                <button type="button" className="button small secondary" onClick={handleReload}>
                  Refresh
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {(artifactLoading || (!confidentialMode && sandboxState === 'loading')) && !artifactError && (
              <div className="app-live-overlay" role="status">
                <LoaderCircle className="spin" size={18} aria-hidden="true" />
                <span>{artifactLoading ? 'Loading app preview…' : 'Starting interactive preview…'}</span>
              </div>
            )}
            {(artifactError || missingBundleError) && (
              <div className="app-live-overlay is-error" role="alert">
                <AlertTriangle size={18} aria-hidden="true" />
                <span>{artifactError || missingBundleError}</span>
                <button type="button" className="text-button" onClick={handleReload}>
                  Retry
                </button>
              </div>
            )}
            {!confidentialMode && currentArtifact?.appJs && (
              <iframe
                key={`draft:${artifactKey}:${reloadNonce}`}
                ref={iframeRef}
                className="app-live-iframe"
                src={SANDBOX_URL}
                sandbox="allow-scripts allow-forms"
                referrerPolicy="no-referrer"
                title={`${appName} live draft preview`}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
