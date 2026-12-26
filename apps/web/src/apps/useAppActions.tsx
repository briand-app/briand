import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AppVerificationSummary } from '@briand/shared/app-artifacts';
import type { AppJobContext, BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { browserBackground } from '../background-client';
import { getActiveBriandProtocolUri } from '../confidential/vault';
import { browserData } from '../enbox';
import { describeVerification } from '../job-progress';
import { Modal } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import AppCreator, { draftFromApp, type AppDraft } from './AppCreator';
import AppLiveFrame from './AppLiveFrame';
import ShareAppDialog, { useShareAppDialog } from './ShareAppDialog';

export function assertOwnerDid(ownerDid: string | undefined): asserts ownerDid is string {
  if (!ownerDid || browserData.getSnapshot().did !== ownerDid) {
    throw new Error('The connected wallet changed.');
  }
}

export async function ensureAppsAccess(
  ownerDid: string | undefined,
  access: 'read' | 'write' | 'delete',
  purpose: string,
): Promise<void> {
  assertOwnerDid(ownerDid);
  await withApprovalReason({ purpose }, () => browserBackground.ensureReady([getActiveBriandProtocolUri()], access));
  assertOwnerDid(ownerDid);
}

export async function publishPersonalApp({
  ownerDid,
  appId,
  versionId,
  appName,
  expectedPublishedVersion,
  context,
  requestId,
}: {
  ownerDid: string | undefined;
  appId: string;
  versionId: string;
  appName: string;
  expectedPublishedVersion?: string | null;
  context?: AppJobContext;
  requestId?: string;
}): Promise<BackgroundJob> {
  await ensureAppsAccess(ownerDid, 'write', `Publish “${appName}” as a live personal app.`);
  return browserBackground.submit(
    'apps.publish',
    {
      appId,
      versionId,
      ...(expectedPublishedVersion !== undefined ? { expectedPublishedVersion } : {}),
      ...(context ? { context } : {}),
    },
    requestId,
  );
}

export function isVerificationBlocked(verification?: AppVerificationSummary): boolean {
  return verification?.status === 'failed' || verification?.status === 'unavailable';
}

export function AppVerificationNote({ verification }: { verification?: AppVerificationSummary }) {
  const badge = describeVerification(verification);
  if (!badge) return null;
  return (
    <div className={`app-verification-note is-${badge.tone}`} role={badge.tone === 'error' ? 'alert' : 'status'}>
      <span className="app-verification-pill">{badge.label}</span>
      {badge.detail && <span>{badge.detail}</span>}
    </div>
  );
}

export interface AppEditSession {
  draft: AppDraft;
  context?: AppJobContext;
  intentKey?: string;
}

export interface AppPreviewModalTarget {
  appId: string;
  versionId?: string;
  appName: string;
  publishedUrl?: string;
  versionIsPublished: boolean;
}

export function useAppActions({
  ownerDid,
  apps,
  appsConfirmed,
  onError,
}: {
  ownerDid: string | undefined;
  apps: readonly PersonalApp[];
  appsConfirmed: boolean;
  onError?: (message: string) => void;
}) {
  const { sharingApp, openShare: openShareRaw, closeShare } = useShareAppDialog(ownerDid, apps, appsConfirmed);
  const [editing, setEditing] = useState<AppEditSession | undefined>(undefined);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    setEditing(undefined);
  }, [ownerDid]);

  const openShare = useCallback(
    async (appId: string) => {
      if (!ownerDid) return undefined;
      const { app, error } = await openShareRaw(appId);
      if (error) onErrorRef.current?.(error);
      return app;
    },
    [ownerDid, openShareRaw],
  );

  const openCreate = useCallback((draft: AppDraft, options?: { context?: AppJobContext; intentKey?: string }) => {
    setEditing({ draft, context: options?.context, intentKey: options?.intentKey });
  }, []);

  const openEdit = useCallback((app: PersonalApp, context?: AppJobContext) => {
    setEditing({ draft: draftFromApp(app), context });
  }, []);

  const closeEdit = useCallback(() => setEditing(undefined), []);

  const closeAll = useCallback(() => {
    setEditing(undefined);
    closeShare();
  }, [closeShare]);

  const publish = useCallback(
    (params: {
      appId: string;
      versionId: string;
      appName: string;
      expectedPublishedVersion?: string | null;
      context?: AppJobContext;
      requestId?: string;
    }) => publishPersonalApp({ ownerDid, ...params }),
    [ownerDid],
  );

  return {
    sharingApp,
    openShare,
    closeShare,
    editing,
    openCreate,
    openEdit,
    closeEdit,
    closeAll,
    publish,
  };
}

export type AppActionsController = ReturnType<typeof useAppActions>;

export function AppActionModals({
  ownerDid,
  actions,
  preview,
  previewCloseLabel = 'Close preview',
  previewCloseDisabled = false,
  previewHeader,
  previewFooter,
  previewLoading = false,
  onClosePreview,
  onCreated,
}: {
  ownerDid?: string;
  actions: Pick<AppActionsController, 'sharingApp' | 'closeShare' | 'editing' | 'closeEdit'>;
  preview?: AppPreviewModalTarget;
  previewCloseLabel?: string;
  previewCloseDisabled?: boolean;
  previewHeader?: ReactNode;
  previewFooter?: ReactNode;
  previewLoading?: boolean;
  onClosePreview(): void;
  onCreated(job: BackgroundJob): void;
}) {
  return (
    <>
      {preview && (
        <Modal
          workspace
          title={preview.appName}
          className="app-preview-modal"
          closeLabel={previewCloseLabel}
          closeDisabled={previewCloseDisabled}
          onClose={onClosePreview}
        >
          {previewHeader}
          {preview.versionId ? (
            <AppLiveFrame
              appId={preview.appId}
              versionId={preview.versionId}
              appName={preview.appName}
              publishedUrl={preview.publishedUrl}
              versionIsPublished={preview.versionIsPublished}
              layout="modal"
            />
          ) : (
            previewLoading && (
              <p role="status" className="muted">
                Loading preview…
              </p>
            )
          )}
          {previewFooter}
        </Modal>
      )}
      {ownerDid && actions.sharingApp?.publishedUrl && (
        <ShareAppDialog ownerDid={ownerDid} app={actions.sharingApp} onClose={actions.closeShare} />
      )}
      {ownerDid && actions.editing && (
        <AppCreator
          owner={ownerDid}
          draft={actions.editing.draft}
          context={actions.editing.context}
          intentKey={actions.editing.intentKey}
          onClose={actions.closeEdit}
          onCreated={onCreated}
        />
      )}
    </>
  );
}
