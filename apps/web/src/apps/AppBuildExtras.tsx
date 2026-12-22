import { useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { AppVerificationSummary } from '@briand/shared/app-artifacts';
import type { AppJobContext, BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { steerJob } from '../background-client';
import { Modal, errorText } from '../shared/ui';
import AppCreator, { draftFromApp } from './AppCreator';
import AppPreview from './AppPreview';
import ShareAppDialog from './ShareAppDialog';

export function AppBuildSteerBox({
  jobId,
  steerings,
  onSteered,
  onError,
}: {
  jobId: string;
  steerings?: ReadonlyArray<{ id: string; text: string; status: string }>;
  onSteered(): void;
  onError(message: string): void;
}) {
  const [steerDraft, setSteerDraft] = useState('');
  const [steeringBusy, setSteeringBusy] = useState(false);

  return (
    <div className="app-steer-box">
      {steerings && steerings.length > 0 && (
        <div className="steering-pills">
          {steerings.map(note => (
            <span key={note.id} className={`steering-pill is-${note.status}`}>
              {note.status === 'applied' ? 'Applied' : 'Queued'}: {note.text}
            </span>
          ))}
        </div>
      )}
      <form
        className="app-steer-form"
        onSubmit={event => {
          event.preventDefault();
          const trimmed = steerDraft.trim();
          if (!trimmed || steeringBusy) return;
          setSteeringBusy(true);
          onError('');
          void steerJob(jobId, trimmed)
            .then(() => {
              setSteerDraft('');
              onSteered();
            })
            .catch(err => onError(errorText(err)))
            .finally(() => setSteeringBusy(false));
        }}
      >
        <input
          type="text"
          value={steerDraft}
          maxLength={1500}
          disabled={steeringBusy}
          aria-label="Guide this app build"
          placeholder="Guide this build mid-flight (e.g. make it mobile-first)…"
          onChange={event => setSteerDraft(event.target.value)}
        />
        <button type="submit" className="button secondary small" disabled={steeringBusy || !steerDraft.trim()}>
          {steeringBusy ? <LoaderCircle size={13} className="spin" /> : 'Steer'}
        </button>
      </form>
    </div>
  );
}

export function AppBuildModals({
  owner,
  appId,
  version,
  name,
  url,
  versionIsPublished,
  preview,
  onClosePreview,
  reviewingHeldVersion,
  onCloseHeldReview,
  verification,
  busy,
  onConfirmHeldPublish,
  sharingVersion,
  shareUrl,
  liveAppRecord,
  shareSupportsDemo,
  shareHasNewerDraft,
  onCloseShare,
  editing,
  editableApp,
  appContext,
  onCloseEdit,
  onEditCreated,
}: {
  owner: string;
  appId?: string;
  version?: string;
  name: string;
  url?: string;
  versionIsPublished: boolean;
  preview: boolean;
  onClosePreview(): void;
  reviewingHeldVersion?: string;
  onCloseHeldReview(): void;
  verification?: AppVerificationSummary;
  busy: boolean;
  onConfirmHeldPublish(versionId: string): void;
  sharingVersion?: string;
  shareUrl?: string;
  liveAppRecord?: PersonalApp;
  shareSupportsDemo: boolean;
  shareHasNewerDraft: boolean;
  onCloseShare(): void;
  editing: boolean;
  editableApp?: PersonalApp;
  appContext?: AppJobContext;
  onCloseEdit(): void;
  onEditCreated(nextJob: BackgroundJob): void;
}) {
  return (
    <>
      {preview && appId && version && (
        <Modal workspace title={name} className="app-preview-modal" closeLabel="Close preview" onClose={onClosePreview}>
          <AppPreview
            appId={appId}
            versionId={version}
            appName={name}
            publishedUrl={url}
            versionIsPublished={versionIsPublished}
          />
        </Modal>
      )}
      {reviewingHeldVersion && appId && version === reviewingHeldVersion && (
        <Modal
          workspace
          title={`Review ${name} before publishing`}
          subtitle="Automated workflow verification could not match a control. Inspect the sample preview before publishing this version."
          className="app-preview-modal"
          closeLabel="Cancel publish review"
          closeDisabled={busy}
          onClose={onCloseHeldReview}
        >
          {verification?.failedChecks.length ? (
            <div className="app-verification-note is-warn" role="status">
              <span className="app-verification-pill">Workflow not verified</span>
              <span>{verification.failedChecks[0]!.summary}</span>
            </div>
          ) : null}
          <AppPreview
            appId={appId}
            versionId={version}
            appName={name}
            publishedUrl={url}
            versionIsPublished={versionIsPublished}
          />
          <div className="app-card-actions" style={{ marginTop: 14 }}>
            <button type="button" className="button secondary" disabled={busy} onClick={onCloseHeldReview}>
              Cancel
            </button>
            <button
              type="button"
              className="button primary"
              disabled={busy}
              onClick={() => onConfirmHeldPublish(version)}
            >
              Confirm &amp; publish this version
            </button>
          </div>
        </Modal>
      )}
      {sharingVersion && shareUrl && liveAppRecord?.publishedVersion === sharingVersion && (
        <ShareAppDialog
          ownerDid={owner}
          appName={liveAppRecord?.name ?? name}
          publishedUrl={shareUrl}
          supportsDemo={shareSupportsDemo}
          hasNewerDraft={shareHasNewerDraft}
          onClose={onCloseShare}
        />
      )}
      {editing && editableApp && (
        <AppCreator
          owner={owner}
          draft={draftFromApp(editableApp)}
          context={appContext}
          onClose={onCloseEdit}
          onCreated={onEditCreated}
        />
      )}
    </>
  );
}
