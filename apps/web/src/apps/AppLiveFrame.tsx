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
import type { AppArtifact } from '@briand/shared/app-artifacts';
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

export const PRIVATE_IFRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none';";

function escapeInlineClosingTag(source: string, tag: string): string {
  return source.replace(new RegExp(`</${tag}`, 'gi'), `<\\/${tag}`);
}

/**
 * Builds an isolated opaque-origin `srcDoc` preview for `private.briand.app`.
 * Never references `*.on.briand.app` or `preview.on.briand.app`, disables DNS prefetch,
 * and enforces `connect-src 'none'` inside `sandbox="allow-scripts"`.
 */
export function buildPrivatePreviewSrcDoc(artifact: LoadedDraftArtifact, theme: 'light' | 'dark'): string {
  const safeCss = escapeInlineClosingTag(artifact.stylesCss ?? '', 'style');
  const safeSourceJson = escapeInlineClosingTag(JSON.stringify(artifact.appJs ?? ''), 'script');
  const safePayload = escapeInlineClosingTag(
    JSON.stringify({
      theme,
      manifest: artifact.manifest ?? {},
      modules: artifact.modules,
      fixtures: artifact.fixtures,
    }),
    'script',
  );
  return [
    '<!doctype html>',
    `<html lang="en" data-theme="${theme}">`,
    '<head>',
    '<meta charset="utf-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${PRIVATE_IFRAME_CSP}" />`,
    '<meta http-equiv="x-dns-prefetch-control" content="off" />',
    '<meta name="referrer" content="no-referrer" />',
    `<style>${safeCss}</style>`,
    '</head>',
    '<body>',
    '<div id="app"></div>',
    `<script id="briand-private-preview-data" type="application/json">${safePayload}</script>`,
    `<script id="briand-private-preview-source" type="application/json">${safeSourceJson}</script>`,
    '<script type="module">',
    'const boot = JSON.parse(document.getElementById("briand-private-preview-data")?.textContent || "{}");',
    'const appJs = JSON.parse(document.getElementById("briand-private-preview-source")?.textContent || "\\"\\"");',
    'window.__BRIAND_PRIVATE_PREVIEW__ = boot;',
    'window.addEventListener("message", ev => {',
    '  if (ev.data && ev.data.type === "briand:preview-ready-ack" && ev.ports && ev.ports[0]) {',
    '    window.__BRIAND_PREVIEW_PORT__ = ev.ports[0];',
    '  }',
    '  if (ev.data && ev.data.type === "briand:preview-theme") {',
    '    document.documentElement.dataset.theme = ev.data.theme === "dark" ? "dark" : "light";',
    '  }',
    '});',
    'let blobUrl;',
    'try {',
    '  blobUrl = URL.createObjectURL(new Blob([appJs], { type: "text/javascript" }));',
    '  const mod = await import(blobUrl);',
    '  if (typeof mod.mountEnboxApp !== "function") {',
    '    throw new Error("Preview bundle does not export mountEnboxApp.");',
    '  }',
    '  await mod.mountEnboxApp(document.getElementById("app"), { ...boot, demo: true, demoSplash: false });',
    '  parent.postMessage({ type: "briand:private-preview-mounted" }, "*");',
    '} catch (err) {',
    '  const message = err instanceof Error ? err.message : String(err);',
    '  parent.postMessage({ type: "briand:private-preview-error", message }, "*");',
    '} finally {',
    '  if (blobUrl) URL.revokeObjectURL(blobUrl);',
    '}',
    '</script>',
    '</body>',
    '</html>',
  ].join('\n');
}

interface LoadedDraftArtifact {
  key: string;
  appJs?: string;
  stylesCss: string;
  manifest?: PersonalAppManifest;
  modules: unknown[];
  fixtures: Record<string, unknown>;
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

  // Reset modes cleanly when switching to a different app or version.
  useEffect(() => {
    setDataMode(isPublishedLive ? 'live' : 'sample');
    setViewport('desktop');
    setServicesOpen(false);
    setArtifactLoading(false);
    setArtifactError('');
    setSandboxError('');
    setSandboxState('idle');
    bootSentRef.current = false;
  }, [artifactKey, isPublishedLive]);

  // Load full artifact directly for draft live sandboxing (no ?preview=1 static gallery fallback).
  useEffect(() => {
    if (isPublishedLive) {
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
    void backgroundApi<AppArtifact>(
      `/apps/${encodeURIComponent(appId)}/versions/${encodeURIComponent(versionId)}/artifact`,
    )
      .then(res => {
        if (disposed) return;
        const fileMap = new Map(res.files.map(file => [file.path, file.data]));
        const readText = (path: string): string | undefined => {
          const encoded = fileMap.get(path);
          return encoded ? decodeBase64Utf8(encoded) : undefined;
        };
        const loaded: LoadedDraftArtifact = {
          key: artifactKey,
          appJs: readText('app.js'),
          stylesCss: readText('styles.css') ?? '',
          manifest: parseJsonSafe<PersonalAppManifest | undefined>(readText('manifest.json'), undefined),
          modules: parseJsonSafe<unknown[]>(readText('modules.json'), []),
          fixtures: parseJsonSafe<Record<string, unknown>>(readText('fixtures.json'), {}),
        };
        setArtifact(loaded);
        setArtifactLoading(false);
        if (!loaded.appJs) {
          setSandboxError('This version does not contain an interactive bundle.');
          setSandboxState('error');
        }
      })
      .catch(err => {
        if (disposed) return;
        setArtifactError(errorText(err));
        setArtifactLoading(false);
        setSandboxState('error');
      });
    return () => {
      disposed = true;
      setArtifactLoading(false);
    };
  }, [appId, versionId, artifactKey, isPublishedLive, currentArtifact, artifactAttempt]);

  const sendThemeToSandbox = useCallback(() => {
    const theme = currentDocumentTheme();
    if (confidentialMode) {
      try {
        iframeRef.current?.contentWindow?.postMessage({ type: 'briand:preview-theme', theme }, '*');
      } catch {
        /* ignore detached frame */
      }
      return;
    }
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
  // Confidential mode renders opaque-origin `srcDoc` with `sandbox="allow-scripts"` and `connect-src 'none'`.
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
    if (!isPublishedLive && (!currentArtifact?.appJs || artifactError)) {
      setArtifact(undefined);
      setArtifactError('');
      setArtifactAttempt(n => n + 1);
    }
    setReloadNonce(n => n + 1);
  };

  const privatePreviewSrcDoc = useMemo(
    () =>
      confidentialMode && !isPublishedLive && currentArtifact?.appJs
        ? buildPrivatePreviewSrcDoc(currentArtifact, currentDocumentTheme())
        : undefined,
    [confidentialMode, isPublishedLive, currentArtifact, reloadNonce],
  );

  // Listen for private opaque-origin srcDoc mount/error signals without sending messages to *.on.briand.app.
  useEffect(() => {
    if (!privatePreviewSrcDoc) return;
    setSandboxState('loading');
    setSandboxError('');
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; message?: unknown } | null;
      if (data?.type === 'briand:private-preview-mounted') {
        setSandboxState('ready');
        setSandboxError('');
      } else if (data?.type === 'briand:private-preview-error') {
        const message =
          typeof data.message === 'string' && data.message.trim()
            ? data.message.trim()
            : 'Interactive preview encountered an error.';
        setSandboxError(message);
        setSandboxState('error');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [privatePreviewSrcDoc]);

  const publishedFrameSrc =
    embedPublishedIframe && safeUrl ? (dataMode === 'sample' ? `${safeUrl}/?demo=1` : `${safeUrl}/`) : undefined;
  const externalSources = currentArtifact?.manifest?.dataSources ?? [];
  const isSplit = layout === 'split';
  const showModalViewport = layout === 'modal';
  const missingBundleError =
    !isPublishedLive && !artifactLoading && !artifactError && !currentArtifact?.appJs && sandboxError;

  return (
    <div className={`app-live-frame is-${layout}`}>
      <div className="app-live-toolbar" role="toolbar" aria-label={`${appName} preview controls`}>
        <div className="app-live-group">
          {isPublishedLive ? (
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
            <span className="pill muted app-live-draft-pill">Sample data (draft)</span>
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
          {showModalViewport && (
            <div className="segmented is-icons" role="group" aria-label="Viewport size">
              <button
                type="button"
                className={viewport === 'desktop' ? 'is-active' : undefined}
                aria-pressed={viewport === 'desktop'}
                aria-label="Desktop width"
                title="Desktop width"
                onClick={() => setViewport('desktop')}
              >
                <Monitor size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={viewport === 'mobile' ? 'is-active' : undefined}
                aria-pressed={viewport === 'mobile'}
                aria-label="Mobile width"
                title="Mobile width"
                onClick={() => setViewport('mobile')}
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

      {sandboxError && !missingBundleError && (
        <div className="app-live-notice" role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{sandboxError}</span>
          <button type="button" className="text-button" onClick={handleReload}>
            Retry live
          </button>
        </div>
      )}

      {confidentialMode && !isPublishedLive && (
        <div className="private-preview-notice" role="status" data-testid="private-preview-isolation-notice">
          <LockKeyhole size={13} aria-hidden="true" />
          <span>
            Isolated private preview: opaque sandbox, network disabled (<code>connect-src &apos;none&apos;</code>).
          </span>
        </div>
      )}

      <div className={`app-live-stage is-${isSplit ? 'desktop' : viewport}`}>
        {embedPublishedIframe && publishedFrameSrc ? (
          <iframe
            key={`${publishedFrameSrc}:${reloadNonce}`}
            className="app-live-iframe"
            src={publishedFrameSrc}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="strict-origin"
            title={`${appName} (${dataMode === 'sample' ? 'sample data' : 'live data'})`}
          />
        ) : confidentialMode && isPublishedLive && safeUrl ? (
          <div className="private-published-card" data-testid="private-published-external-only">
            <LockKeyhole size={22} aria-hidden="true" />
            <p>
              Published apps run on a separate origin outside <code>private.briand.app</code> and are never embedded
              here.
            </p>
            <a className="button primary" href={safeUrl} target="_blank" rel="noopener noreferrer">
              Open published app in new tab <ExternalLink size={14} />
            </a>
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
            {confidentialMode && privatePreviewSrcDoc && (
              <iframe
                key={`private-draft:${artifactKey}:${reloadNonce}`}
                ref={iframeRef}
                className="app-live-iframe"
                data-testid="private-app-preview-iframe"
                srcDoc={privatePreviewSrcDoc}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                title={`${appName} private isolated preview`}
              />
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
