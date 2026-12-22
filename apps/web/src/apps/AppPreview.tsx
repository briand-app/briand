import { useState } from 'react';
import { ChevronLeft, ChevronRight, Globe, ImageOff, LoaderCircle, Monitor, Smartphone } from 'lucide-react';
import type { AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import type { PersonalAppManifest } from '@briand/shared/personal-apps';
import { describeServicePurpose } from '@briand/shared/public-services';
import AppLiveFrame from './AppLiveFrame';
import './apps.css';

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

/** Keyboard-navigable Desktop/Mobile screenshot gallery used as a tab and offline fallback. */
export function AppScreenshotsGallery({
  previews,
  manifest,
  loaded,
  error,
}: {
  previews: AppPreviewScreenshot[];
  manifest?: PersonalAppManifest;
  loaded: boolean;
  error?: string;
}) {
  const [activeIndex, setActiveIndex] = useState(0);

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
          if (event.key === 'ArrowLeft') {
            event.preventDefault();
            goPrev();
          } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            goNext();
          }
        }}
      >
        <div className="preview-notice">
          <span className="app-screenshot-meta">
            <span>Demo screenshots (sample data)</span>
            <span className={`app-viewport-badge is-${activeViewport}`}>
              {activeViewport === 'mobile' ? (
                <>
                  <Smartphone size={12} aria-hidden="true" /> Mobile
                </>
              ) : (
                <>
                  <Monitor size={12} aria-hidden="true" /> Desktop
                </>
              )}
            </span>
          </span>
          {previews.length > 1 && (
            <div className="app-screenshot-controls">
              <span className="app-screenshot-counter">
                {safeIndex + 1} / {previews.length}
              </span>
              <button
                type="button"
                className="button secondary small"
                aria-label="Previous screenshot"
                onClick={goPrev}
              >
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
        <ExternalServicesBar manifest={manifest} />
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
      {error && (
        <p className="background-error" role="alert">
          {error}
        </p>
      )}
      {loaded && !error && (
        <div className="background-empty app-screenshot-empty">
          <ImageOff size={22} aria-hidden="true" />
          <p>Preview screenshots aren’t available for this version yet.</p>
          <span>
            Publish this app to open it directly, or rebuild it to capture desktop and mobile preview screenshots.
          </span>
        </div>
      )}
      <ExternalServicesBar manifest={manifest} />
    </div>
  );
}

/** Interactive live micro-app preview (with seamless fallback to builder screenshots). */
export default function AppPreview({
  appId,
  versionId,
  appName = 'App',
  publishedUrl,
  versionIsPublished = false,
  defaultView = 'live',
}: {
  appId: string;
  versionId: string;
  appName?: string;
  publishedUrl?: string;
  versionIsPublished?: boolean;
  defaultView?: 'live' | 'screenshots';
}) {
  return (
    <AppLiveFrame
      appId={appId}
      versionId={versionId}
      appName={appName}
      publishedUrl={publishedUrl}
      versionIsPublished={versionIsPublished}
      layout="modal"
      defaultView={defaultView}
    />
  );
}
