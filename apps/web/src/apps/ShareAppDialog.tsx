import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, QrCode, Share2, Sparkles, Wallet } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { copyTextToClipboard } from '../format';
import { canNativeShare, nativeShare } from '../pwa';
import { Modal } from '../shared/ui';
import { buildShareAppUrls, type ShareAppMode } from '../share-app-urls';
import { refreshSharedApps } from '../workspace-stores';
import './apps.css';

export { buildShareAppUrls };

export const isShareableApp = (app?: PersonalApp): app is PersonalApp =>
  Boolean(app?.publishedVersion && app.publishedUrl && buildShareAppUrls(app.publishedUrl)?.ownWalletUrl);

export const hasUnpublishedDraft = (app?: Pick<PersonalApp, 'publishedVersion' | 'currentVersion'>): boolean =>
  Boolean(app?.publishedVersion && app.currentVersion && app.publishedVersion !== app.currentVersion);

/** Shared ShareAppDialog controller: verifies fresh published release on open and auto-closes on delete/unpublish/republish. */
export function useShareAppDialog(ownerDid: string | undefined, apps: readonly PersonalApp[], appsConfirmed: boolean) {
  const [sharingApp, setSharingApp] = useState<PersonalApp>();
  const checkingRef = useRef(false);
  useEffect(() => setSharingApp(undefined), [ownerDid]);
  useEffect(() => {
    if (!appsConfirmed) return;
    setSharingApp(cur => {
      const fresh = cur && apps.find(item => item.appId === cur.appId);
      return isShareableApp(fresh) && fresh.publishedVersion === cur?.publishedVersion ? fresh : undefined;
    });
  }, [apps, appsConfirmed]);
  const openShare = useCallback(
    async (appId: string): Promise<{ app?: PersonalApp; error?: string }> => {
      if (!ownerDid || checkingRef.current) return {};
      checkingRef.current = true;
      try {
        const fresh = await refreshSharedApps(ownerDid);
        if (!fresh || fresh.error || fresh.accessRequired) {
          setSharingApp(undefined);
          return { error: fresh?.error };
        }
        const current = fresh.apps.find(item => item.appId === appId);
        const app = isShareableApp(current) ? current : undefined;
        setSharingApp(app);
        return { app };
      } finally {
        checkingRef.current = false;
      }
    },
    [ownerDid],
  );
  const closeShare = useCallback(() => setSharingApp(undefined), []);
  return { sharingApp, openShare, closeShare };
}

export function PublishedAppLinks({
  url,
  canShare,
  hasNewerDraft = false,
  onShare,
}: {
  url?: string;
  canShare: boolean;
  hasNewerDraft?: boolean;
  onShare(): void;
}) {
  return (
    <>
      {url && (
        <a className="button primary" href={url} target="_blank" rel="noopener noreferrer">
          Open app <ExternalLink size={14} />
        </a>
      )}
      {canShare && (
        <button type="button" className="button secondary" onClick={onShare}>
          <QrCode size={14} aria-hidden="true" /> {hasNewerDraft ? 'Share published version' : 'Share app'}
        </button>
      )}
    </>
  );
}

export interface ShareAppDialogProps {
  ownerDid: string;
  app: PersonalApp;
  onClose(): void;
}

export default function ShareAppDialog({ ownerDid, app, onClose }: ShareAppDialogProps) {
  const appName = app.name;
  const hasNewerDraft = hasUnpublishedDraft(app);
  const urls = useMemo(() => buildShareAppUrls(app.publishedUrl), [app.publishedUrl]);
  const [mode, setMode] = useState<ShareAppMode>('sample');
  const [copied, setCopied] = useState(false);
  const [manualCopyHint, setManualCopyHint] = useState(false);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const initialOwnerRef = useRef(ownerDid);
  const tabIdPrefix = useId();

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // Close cleanly if owner switches or the published URL becomes unavailable.
  useEffect(() => {
    if (ownerDid !== initialOwnerRef.current || !urls) {
      onClose();
    }
  }, [ownerDid, urls, onClose]);

  useEffect(() => {
    setMode(urls?.sampleDataUrl ? 'sample' : 'wallet');
    setCopied(false);
    setManualCopyHint(false);
  }, [urls?.ownWalletUrl, urls?.sampleDataUrl]);

  useEffect(() => {
    setCopied(false);
    setManualCopyHint(false);
  }, [mode]);

  if (!urls) return null;

  const activeMode: ShareAppMode = mode === 'sample' && urls.sampleDataUrl ? 'sample' : 'wallet';
  const activeUrl = activeMode === 'sample' && urls.sampleDataUrl ? urls.sampleDataUrl : urls.ownWalletUrl;
  const dialogTitle = hasNewerDraft ? `Share published version · ${appName}` : `Share ${appName}`;

  const handleCopy = async () => {
    setManualCopyHint(false);
    const ok = await copyTextToClipboard(activeUrl, { fallbackExecCommand: false });
    if (ok) {
      setCopied(true);
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = undefined;
        setCopied(false);
      }, 2000);
    } else {
      setCopied(false);
      setManualCopyHint(true);
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
    }
  };

  return (
    <Modal
      workspace
      title={dialogTitle}
      subtitle={`Hosted at ${urls.hostname}`}
      closeLabel="Close share dialog"
      className="share-app-modal"
      onClose={onClose}
    >
      <div className="share-app-body">
        {hasNewerDraft && (
          <p className="share-app-draft-note" role="status">
            This opens your existing live release. Your newer unpublished preview stays private until you publish it.
          </p>
        )}

        {urls.sampleDataUrl && (
          <div className="segmented" role="tablist" aria-label="Share mode">
            <button
              id={`${tabIdPrefix}-sample`}
              type="button"
              role="tab"
              aria-selected={activeMode === 'sample'}
              className={activeMode === 'sample' ? 'is-active' : undefined}
              onClick={() => setMode('sample')}
            >
              <Sparkles size={14} aria-hidden="true" />
              <span>Try with sample data</span>
            </button>
            <button
              id={`${tabIdPrefix}-wallet`}
              type="button"
              role="tab"
              aria-selected={activeMode === 'wallet'}
              className={activeMode === 'wallet' ? 'is-active' : undefined}
              onClick={() => setMode('wallet')}
            >
              <Wallet size={14} aria-hidden="true" />
              <span>Use your own wallet</span>
            </button>
          </div>
        )}

        <p className="share-app-explanation" role="status">
          {activeMode === 'sample'
            ? 'Opens immediately with built-in sample data — no wallet needed, and none of your private records are shared. Any edits reset on reload.'
            : 'Opens the live app so anyone who scans it connects their own Enbox Wallet and sees only their own data.'}
        </p>

        <div className="share-app-qr-stage">
          <div className="share-app-qr-surface" data-share-mode={activeMode} data-share-url={activeUrl}>
            <QRCodeSVG
              value={activeUrl}
              size={224}
              level="M"
              marginSize={4}
              bgColor="#ffffff"
              fgColor="#111318"
              title={`${appName} QR code (${activeMode === 'sample' ? 'sample data' : 'own wallet'})`}
            />
          </div>
          <span className="share-app-host-caption">{urls.hostname}</span>
        </div>

        <div className="share-app-link-row">
          <input
            ref={urlInputRef}
            type="text"
            readOnly
            aria-label="Shareable app link"
            className="share-app-url-input"
            value={activeUrl}
            onFocus={event => event.currentTarget.select()}
          />
          <button type="button" className="button primary" onClick={() => void handleCopy()}>
            {copied ? (
              <>
                <Check size={14} aria-hidden="true" /> Copied
              </>
            ) : (
              <>
                <Copy size={14} aria-hidden="true" /> Copy link
              </>
            )}
          </button>
          {canNativeShare({ title: appName, url: activeUrl }) && (
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                void nativeShare({ title: appName, url: activeUrl }).then(result => {
                  if (result === 'unsupported') void handleCopy();
                })
              }
            >
              <Share2 size={14} aria-hidden="true" /> Share
            </button>
          )}
          <a className="button secondary" href={activeUrl} target="_blank" rel="noopener noreferrer">
            Open <ExternalLink size={14} aria-hidden="true" />
          </a>
        </div>

        {manualCopyHint && (
          <p className="share-app-copy-fallback" role="status">
            Automatic copy is unavailable in this browser. The link above is selected — press Ctrl+C (or Cmd+C) to copy
            it.
          </p>
        )}
      </div>
    </Modal>
  );
}
