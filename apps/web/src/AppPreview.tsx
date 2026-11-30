import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Globe, LoaderCircle } from 'lucide-react';
import type { AppArtifact, AppPreviewScreenshot, RuntimeModuleBundle } from '@briand/shared/app-artifacts';
import type { PersonalAppManifest } from '@briand/shared/personal-apps';
import { describeServicePurpose } from '@briand/shared/public-services';
import { previewRows, writePreviewRecord, type PreviewFixtures } from '@briand/microapp-runtime/preview-records';
import { normalizeRecordForSchema } from '@briand/microapp-runtime/record-normalize';
import { backgroundApi } from './background-client';
import { validateBrowserSchema } from './browser-schema-validation';
import { errorText } from './ui';

const decode = (data: string) => new TextDecoder().decode(Uint8Array.from(atob(data), char => char.charCodeAt(0)));

function parseManifest(artifact: Omit<AppArtifact, 'sourceArchive'>): PersonalAppManifest | undefined {
  const file = artifact.files.find(item => item.path === 'manifest.json');
  if (!file) return undefined;
  try {
    return JSON.parse(decode(file.data)) as PersonalAppManifest;
  } catch {
    return undefined;
  }
}

function sourceHost(url: string): string {
  try {
    return new URL(url.replace(/\{[^}]+\}/g, 'example')).hostname;
  } catch {
    return url;
  }
}

function walletStateFor(splash: boolean, manifest: PersonalAppManifest) {
  const externalHosts = [...new Set((manifest.dataSources ?? []).map(source => sourceHost(source.url)).filter(Boolean))];
  return {
    connected: !splash,
    connecting: false,
    reapprovalRequired: false,
    demo: !splash,
    status: splash ? `Connect your wallet to use ${manifest.name}.` : 'Sample data preview',
    appName: manifest.name,
    appDescription: manifest.description || '',
    externalHosts,
  };
}

function ExternalServicesBar({ manifest }: { manifest?: PersonalAppManifest }) {
  const sources = manifest?.dataSources ?? [];
  if (sources.length === 0) return null;
  return (
    <section className="preview-services" aria-label="External services">
      <header className="preview-services-header">
        <Globe size={14} aria-hidden="true" />
        <strong>External services used by this app</strong>
      </header>
      <ul>
        {sources.map(source => {
          const host = sourceHost(source.url);
          const purpose = describeServicePurpose(source.url, source.purpose, source.label);
          return (
            <li key={source.id || source.url}>
              <div className="preview-service-main">
                <strong>{source.label || host}</strong>
                <code className="sharing-url">{source.url}</code>
              </div>
              <p className="preview-service-purpose">{purpose}</p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default function AppPreview({ appId, versionId }: { appId: string; versionId: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const channelRef = useRef<MessageChannel | undefined>(undefined);
  const manifestRef = useRef<PersonalAppManifest | undefined>(undefined);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [handlesWallet, setHandlesWallet] = useState(false);
  const [previewSplash, setPreviewSplash] = useState(false);
  const [artifactState, setArtifactState] = useState<Omit<AppArtifact, 'sourceArchive'> | undefined>(undefined);
  const [manifestState, setManifestState] = useState<PersonalAppManifest | undefined>(undefined);
  const [previews, setPreviews] = useState<AppPreviewScreenshot[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  const setSplashPreview = (splash: boolean) => {
    setPreviewSplash(splash);
    if (channelRef.current && manifestRef.current) {
      channelRef.current.port1.postMessage({ type: 'wallet-state', state: walletStateFor(splash, manifestRef.current) });
    }
  };

  useEffect(() => {
    let disposed = false;
    setLoaded(false);
    setError('');
    setHandlesWallet(false);
    setPreviewSplash(false);
    setArtifactState(undefined);
    setManifestState(undefined);
    setPreviews([]);
    setActiveIndex(0);

    void backgroundApi<Omit<AppArtifact, 'sourceArchive'>>(
      `/apps/${encodeURIComponent(appId)}/versions/${encodeURIComponent(versionId)}/artifact?preview=1`,
    )
      .then(value => {
        if (disposed) return;
        setArtifactState(value);
        const parsedManifest = parseManifest(value);
        manifestRef.current = parsedManifest;
        setManifestState(parsedManifest);
        if (Array.isArray(value.previews) && value.previews.length > 0) {
          setPreviews(value.previews);
          setLoaded(true);
        }
      })
      .catch(err => {
        if (!disposed) setError(errorText(err));
      });

    return () => {
      disposed = true;
      manifestRef.current = undefined;
    };
  }, [appId, versionId]);

  useEffect(() => {
    if (!artifactState || (artifactState.previews?.length ?? 0) > 0) return;
    let disposed = false;
    let channel: MessageChannel | undefined;
    let ready = false;
    let initialized = false;

    const mount = () => {
      if (disposed || !ready || !artifactState || !frame.current?.contentWindow || initialized) return;
      initialized = true;
      const hasAppBundle = artifactState.files.some(item => item.path === 'app.js');
      if (!hasAppBundle) {
        setError('This older preview version uses a retired runtime. Rebuild the app to preview it.');
        return;
      }
      const text = (path: string) => {
        const file = artifactState.files.find(item => item.path === path);
        if (!file) throw new Error('This app version is missing a preview file.');
        return decode(file.data);
      };
      const fixtures = JSON.parse(text('fixtures.json')) as PreviewFixtures;
      const manifest = JSON.parse(text('manifest.json')) as PersonalAppManifest;
      manifestRef.current = manifest;
      const bundles = JSON.parse(text('modules.json')) as RuntimeModuleBundle[];
      channel = new MessageChannel();
      channelRef.current = channel;
      channel.port1.onmessage = async event => {
        const message = event.data;
        if (message?.type === 'rendered') {
          setLoaded(true);
          if (message.handlesWallet === true) setHandlesWallet(true);
          return;
        }
        if (message?.type === 'error') { setError(String(message.message)); return; }
        if (message?.type !== 'rpc') return;
        try {
          const { method, args = {}, id } = message;
          let result: unknown;
          if (method === 'wallet.connect') {
            setSplashPreview(false);
            result = { started: true };
          } else if (method === 'wallet.disconnect') {
            setSplashPreview(true);
            result = { started: true };
          } else if (method.startsWith('records.')) {
            const binding = manifest.bindings.find(item => item.module === args.module && item.paths.includes(args.path));
            if (!binding || (method !== 'records.list' && !binding.permissions.includes('write'))) throw new Error('This app has not requested that module permission.');
            const bundle = bundles.find(item => item.definition.module === args.module);
            const path = bundle?.paths.find(item => item.path === args.path);
            if (!bundle || !path) throw new Error('This app version is missing its module definition.');
            if (method === 'records.list') result = previewRows(fixtures, args.module, path, args.parentContextId, args.parentContextIds);
            else if (method === 'records.create' || method === 'records.update') {
              if (method === 'records.create' && path.parentPath) {
                const parentBinding = manifest.bindings.find(item => item.module === (path.parentModule ?? args.module));
                if (!parentBinding?.paths.includes(path.parentPath)) throw new Error('This app has not requested access to the parent collection.');
              }
              if (!args.data || typeof args.data !== 'object' || Array.isArray(args.data) || JSON.stringify(args.data).length > 65536) throw new Error('Invalid record fields.');
              const schema = path.schemaUri ? bundle.schemas[path.schemaUri] : undefined;
              if (schema === undefined) throw new Error('Unknown module schema.');
              const normalizedData = normalizeRecordForSchema(args.data, schema as Record<string, unknown>);
              const validation = await validateBrowserSchema(schema, bundle.schemas, normalizedData);
              if (disposed) return;
              if (!validation.valid) throw new Error(validation.errors.map(err => `${err.instancePath || '/'} ${err.message}`).join('; '));
              result = writePreviewRecord(fixtures, method, path, { ...args, data: normalizedData });
              channel?.port1.postMessage({ type: 'records-changed', module: args.module, path: args.path });
            } else throw new Error('Unsupported preview operation.');
          } else if (method === 'source.read') {
            const source = manifest.dataSources.find(item => item.id === args.id);
            if (!source) throw new Error('This data source is not declared by the app.');
            result = { data: source.sampleData ?? null, fetchedAt: '2026-01-02T12:00:00Z', sourceUrl: source.url, demo: true };
          } else throw new Error('This action is available after connecting your wallet in the published app.');
          channel!.port1.postMessage({ type: 'rpc-result', id, result });
        } catch (err) { channel!.port1.postMessage({ type: 'rpc-result', id: message.id, error: errorText(err) }); }
      };
      frame.current.contentWindow.postMessage({
        type: 'initialize',
        appSource: text('app.js'),
        css: text('styles.css'),
        theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
        wallet: walletStateFor(false, manifest),
      }, '*', [channel.port2]);
    };

    const observer = new MutationObserver(() => {
      const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
      channel?.port1.postMessage({ type: 'theme', theme });
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    const onReady = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.data?.type !== 'frame-ready') return;
      ready = true;
      try { mount(); } catch (problem) { setError(errorText(problem)); }
    };
    window.addEventListener('message', onReady);
    const el = frame.current;
    const onLoad = () => { if (!disposed) el?.contentWindow?.postMessage({ type: 'host-ready' }, '*'); };
    el?.addEventListener('load', onLoad);
    if (el) el.src = '/assets/microapp-preview.html';

    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener('message', onReady);
      el?.removeEventListener('load', onLoad);
      channel?.port1.close();
      channelRef.current = undefined;
      if (el) el.src = 'about:blank';
    };
  }, [artifactState]);

  if (previews.length > 0) {
    const safeIndex = Math.min(activeIndex, previews.length - 1);
    const active = previews[safeIndex]!;
    const goPrev = () => setActiveIndex(i => (i - 1 + previews.length) % previews.length);
    const goNext = () => setActiveIndex(i => (i + 1) % previews.length);

    return (
      <div
        className="personal-app-preview app-screenshot-gallery"
        tabIndex={0}
        onKeyDown={event => {
          if (previews.length <= 1) return;
          if (event.key === 'ArrowLeft') { event.preventDefault(); goPrev(); }
          else if (event.key === 'ArrowRight') { event.preventDefault(); goNext(); }
        }}
      >
        <div className="preview-notice">
          <span>Demo screenshots (sample data)</span>
          {previews.length > 1 && (
            <div className="app-screenshot-controls">
              <span className="app-screenshot-counter">{safeIndex + 1} / {previews.length}</span>
              <button type="button" className="button secondary small" aria-label="Previous screenshot" onClick={goPrev}>
                <ChevronLeft size={14} aria-hidden="true" /> Previous
              </button>
              <button type="button" className="button secondary small" aria-label="Next screenshot" onClick={goNext}>
                Next <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
        <figure className="app-screenshot-stage">
          <img
            src={`data:${active.mimeType};base64,${active.data}`}
            alt={active.caption}
            width={active.width}
            height={active.height}
          />
          <figcaption>{active.caption}</figcaption>
        </figure>
        {previews.length > 1 && (
          <div className="app-screenshot-thumbs" role="group" aria-label="Screenshot selector">
            {previews.map((shot, idx) => (
              <button
                key={shot.id}
                type="button"
                className={`app-screenshot-thumb${idx === safeIndex ? ' is-active' : ''}`}
                aria-pressed={idx === safeIndex}
                aria-label={shot.caption}
                onClick={() => setActiveIndex(idx)}
              >
                <img src={`data:${shot.mimeType};base64,${shot.data}`} alt="" />
                <span>{shot.caption}</span>
              </button>
            ))}
          </div>
        )}
        <ExternalServicesBar manifest={manifestState} />
      </div>
    );
  }

  return (
    <div className="personal-app-preview">
      <div className="preview-notice">
        <span>{previewSplash ? 'Previewing connect screen' : 'Preview with sample data'}</span>
        {handlesWallet ? (
          <button type="button" className="button secondary small preview-toggle" onClick={() => setSplashPreview(!previewSplash)}>
            {previewSplash ? 'Preview sample data' : 'Preview splash screen'}
          </button>
        ) : null}
      </div>
      {!loaded && !error && <div className="background-empty"><LoaderCircle className="spin" size={20}/> Loading preview…</div>}
      {error && <p className="background-error" role="alert">{error}</p>}
      {artifactState && !artifactState.previews?.length && <iframe ref={frame} title="Micro-dapp preview" sandbox="allow-scripts" />}
      <ExternalServicesBar manifest={manifestState} />
    </div>
  );
}
