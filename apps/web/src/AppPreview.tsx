import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Globe, ImageOff, LoaderCircle, Monitor, Smartphone } from 'lucide-react';
import type { AppArtifact, AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import type { PersonalAppManifest } from '@briand/shared/personal-apps';
import { describeServicePurpose } from '@briand/shared/public-services';
import { backgroundApi } from './background-client';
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

function shotViewport(shot: AppPreviewScreenshot): 'desktop' | 'mobile' {
  if (shot.viewport === 'desktop' || shot.viewport === 'mobile') return shot.viewport;
  return shot.height > shot.width ? 'mobile' : 'desktop';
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
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [manifestState, setManifestState] = useState<PersonalAppManifest | undefined>(undefined);
  const [previews, setPreviews] = useState<AppPreviewScreenshot[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    let disposed = false;
    setLoaded(false);
    setError('');
    setManifestState(undefined);
    setPreviews([]);
    setActiveIndex(0);

    void backgroundApi<Omit<AppArtifact, 'sourceArchive'>>(
      `/apps/${encodeURIComponent(appId)}/versions/${encodeURIComponent(versionId)}/artifact?preview=1`,
    )
      .then(value => {
        if (disposed) return;
        setManifestState(parseManifest(value));
        setPreviews(Array.isArray(value.previews) ? value.previews : []);
        setLoaded(true);
      })
      .catch(err => {
        if (!disposed) {
          setError(errorText(err));
          setLoaded(true);
        }
      });

    return () => {
      disposed = true;
    };
  }, [appId, versionId]);

  if (previews.length > 0) {
    const safeIndex = Math.min(activeIndex, previews.length - 1);
    const active = previews[safeIndex]!;
    const activeViewport = shotViewport(active);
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
          <span className="app-screenshot-meta">
            <span>Demo screenshots (sample data)</span>
            <span className={`app-viewport-badge is-${activeViewport}`}>
              {activeViewport === 'mobile'
                ? <><Smartphone size={12} aria-hidden="true" /> Mobile</>
                : <><Monitor size={12} aria-hidden="true" /> Desktop</>}
            </span>
          </span>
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
        <figure className={`app-screenshot-stage is-${activeViewport}`}>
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
            {previews.map((shot, idx) => {
              const vp = shotViewport(shot);
              return (
                <button
                  key={shot.id}
                  type="button"
                  className={`app-screenshot-thumb is-${vp}${idx === safeIndex ? ' is-active' : ''}`}
                  aria-pressed={idx === safeIndex}
                  aria-label={shot.caption}
                  onClick={() => setActiveIndex(idx)}
                >
                  <img src={`data:${shot.mimeType};base64,${shot.data}`} alt="" />
                  <span className="app-screenshot-thumb-label">{shot.caption}</span>
                </button>
              );
            })}
          </div>
        )}
        <ExternalServicesBar manifest={manifestState} />
      </div>
    );
  }

  return (
    <div className="personal-app-preview">
      <div className="preview-notice">
        <span>Demo screenshots (sample data)</span>
      </div>
      {!loaded && !error && (
        <div className="background-empty">
          <LoaderCircle className="spin" size={20} aria-hidden="true" /> Loading preview screenshots…
        </div>
      )}
      {error && <p className="background-error" role="alert">{error}</p>}
      {loaded && !error && (
        <div className="background-empty app-screenshot-empty">
          <ImageOff size={22} aria-hidden="true" />
          <p>Preview screenshots aren’t available for this version yet.</p>
          <span>Publish this app to open it directly, or rebuild it to capture desktop and mobile preview screenshots.</span>
        </div>
      )}
      <ExternalServicesBar manifest={manifestState} />
    </div>
  );
}
