import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import type { AppVerificationSummary } from '@briand/shared/app-artifacts';
import type { AppJobContext, BackgroundJob } from '@briand/shared/background-jobs';
import { isPlatformModule } from '@briand/shared/module-directory';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { browserBackground } from '../background-client';
import type { AppDraft } from '../chat/types';
import { getActiveBriandProtocolUri } from '../confidential/vault';
import { browserData } from '../enbox';
import { describeVerification } from '../job-progress';
import { Modal } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import AppLiveFrame from './AppLiveFrame';

const AppCreator = lazy(() => import('./AppCreator'));

export function draftFromApp(app: PersonalApp): AppDraft {
  const allModules = app.manifest.bindings.map(binding => binding.module);
  const userModules = allModules.filter(uri => !isPlatformModule(uri));
  const modules = userModules.length ? userModules : allModules;
  const moduleSet = new Set(modules);
  const writeModules = app.manifest.bindings
    .filter(binding => moduleSet.has(binding.module) && binding.permissions.includes('write'))
    .map(binding => binding.module);
  return {
    appId: app.appId,
    appName: app.name,
    modules,
    writeModules,
    dataSources: app.manifest.dataSources.map(({ id, label, url }) => ({ id, label, url })),
  };
}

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
}

export function useAppActions({ ownerDid }: { ownerDid: string | undefined }) {
  const [editing, setEditing] = useState<AppEditSession | undefined>(undefined);

  useEffect(() => {
    setEditing(undefined);
  }, [ownerDid]);

  const openCreate = useCallback((draft: AppDraft, options?: { context?: AppJobContext; intentKey?: string }) => {
    setEditing({ draft, context: options?.context, intentKey: options?.intentKey });
  }, []);

  const openEdit = useCallback((app: PersonalApp, context?: AppJobContext) => {
    setEditing({ draft: draftFromApp(app), context });
  }, []);

  const closeEdit = useCallback(() => setEditing(undefined), []);

  const closeAll = useCallback(() => {
    setEditing(undefined);
  }, []);

  return {
    editing,
    openCreate,
    openEdit,
    closeEdit,
    closeAll,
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
  actions: Pick<AppActionsController, 'editing' | 'closeEdit'>;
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
      {ownerDid && actions.editing && (
        <Suspense fallback={null}>
          <AppCreator
            owner={ownerDid}
            draft={actions.editing.draft}
            context={actions.editing.context}
            intentKey={actions.editing.intentKey}
            onClose={actions.closeEdit}
            onCreated={onCreated}
          />
        </Suspense>
      )}
    </>
  );
}
