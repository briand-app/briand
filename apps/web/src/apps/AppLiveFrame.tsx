import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Globe, LoaderCircle, LockKeyhole, Monitor, Pencil, RotateCw, Smartphone } from 'lucide-react';
import type { AppArtifact, AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import type { PersonalAppManifest } from '@briand/shared/personal-apps';
import { backgroundApi } from '../background-client';
import { errorText } from '../shared/ui';
import { ExternalServicesList } from './AppPreviewParts';
import '../confidential/confidential.css';
import './apps.css';

export interface AppLiveFrameProps {
  appId: string;
  versionId: string;
  appName: string;
  /** 'split' inside chat right pane, 'modal' inside Apps/Inbox dialog. */
  layout?: 'split' | 'modal';
  onEdit?: () => void;
}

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

interface LoadedPreviewArtifact {
  key: string;
  manifest?: PersonalAppManifest;
  previews?: AppPreviewScreenshot[];
}

export default function AppLiveFrame({ appId, versionId, appName, layout = 'split', onEdit }: AppLiveFrameProps) {
  const artifactKey = `${appId}:${versionId}`;

  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [selectedShotKey, setSelectedShotKey] = useState<string>('');
  const [zoomedShot, setZoomedShot] = useState(false);
  const [servicesOpen, setServicesOpen] = useState(false);
  const [artifactAttempt, setArtifactAttempt] = useState(0);

  const [artifact, setArtifact] = useState<LoadedPreviewArtifact | undefined>(undefined);
  const [artifactLoading, setArtifactLoading] = useState(false);
  const [artifactError, setArtifactError] = useState('');

  const currentArtifact = artifact?.key === artifactKey ? artifact : undefined;
  const loading = artifactLoading || (!currentArtifact && !artifactError);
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
    setViewport('desktop');
    setSelectedShotKey('');
    setZoomedShot(false);
    setServicesOpen(false);
    setArtifactLoading(false);
    setArtifactError('');
  }, [artifactKey]);

  // Load static worker-captured desktop/mobile screenshots and manifest metadata.
  useEffect(() => {
    if (currentArtifact) {
      setArtifactLoading(false);
      return;
    }
    let disposed = false;
    setArtifactLoading(true);
    setArtifactError('');
    const artifactPath = `/apps/${encodeURIComponent(appId)}/versions/${encodeURIComponent(versionId)}/artifact?previewsOnly=1`;
    void backgroundApi<AppArtifact>(artifactPath)
      .then(res => {
        if (disposed) return;
        const fileMap = new Map((res.files ?? []).map(file => [file.path, file.data]));
        const encodedManifest = fileMap.get('manifest.json');
        const manifestText = encodedManifest ? decodeBase64Utf8(encodedManifest) : undefined;
        setArtifact({
          key: artifactKey,
          manifest: parseJsonSafe<PersonalAppManifest | undefined>(manifestText, undefined),
          previews: res.previews,
        });
        setArtifactLoading(false);
      })
      .catch(err => {
        if (disposed) return;
        setArtifactError(errorText(err));
        setArtifactLoading(false);
      });
    return () => {
      disposed = true;
      setArtifactLoading(false);
    };
  }, [appId, versionId, artifactKey, currentArtifact, artifactAttempt]);

  const handleReload = () => {
    setArtifact(undefined);
    setArtifactError('');
    setArtifactAttempt(n => n + 1);
  };

  const externalSources = currentArtifact?.manifest?.dataSources ?? [];
  const isSplit = layout === 'split';

  return (
    <div className={`app-live-frame is-${layout}`}>
      <div className="app-live-toolbar" role="toolbar" aria-label={`${appName} preview controls`}>
        <div className="app-live-group">
          <span className="pill muted app-live-draft-pill">Sample data screenshots</span>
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
        </div>
      </div>

      {servicesOpen && externalSources.length > 0 && (
        <div className="app-live-services-drawer" role="region" aria-label="External services">
          <ExternalServicesList sources={externalSources} />
        </div>
      )}

      <div className="app-live-stage is-gallery">
        <div className="app-screenshot-gallery" data-testid="private-screenshot-gallery">
          {loading ? (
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
                    Screen {viewportPreviews.findIndex(s => s.id === activeShot.id) + 1} of {viewportPreviews.length} ·
                    Sample dummy data (no personal records)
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
      </div>
    </div>
  );
}
