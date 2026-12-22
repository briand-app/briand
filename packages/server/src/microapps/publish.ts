import { hasCompleteAppVerification } from '@briand/shared/app-artifacts';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { AppPublishTrace } from '@briand/shared/traces';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import {
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import { errorOrigin } from '../error-origin.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import { hash, type AppPublication, type CurrentAppDeployment, type MicroAppStore } from './types.js';
import { validateAppPublish } from './validation.js';

type ValidatedPublish = ReturnType<typeof validateAppPublish>;

function assertPublishableVersion(
  version: PersonalAppVersion,
  validated: ValidatedPublish,
  originChannel: string | undefined,
): void {
  // Unified release gate for manual & connector publication (historical versions without verification remain publishable).
  if (!version.verification) return;
  const v = version.verification;
  if (v.status === 'unavailable' || v.status === 'failed') {
    throw new JobExecutionError(
      'APP_NOT_PUBLISHABLE',
      'This app version did not complete verification and cannot be published yet.',
      false,
    );
  }
  if (v.status === 'skipped' && v.requestedCheckIds.length > 0) {
    throw new JobExecutionError(
      'APP_NOT_PUBLISHABLE',
      'Required workflow checks were skipped for this version; run verification before publishing.',
      false,
    );
  }
  if (v.status === 'verified' && !hasCompleteAppVerification(v, v.requestedCheckIds, { requireWalletUi: true })) {
    throw new JobExecutionError(
      'APP_NOT_PUBLISHABLE',
      'This app version does not have complete verification evidence and cannot be published.',
      false,
    );
  }
  if (v.status === 'workflow_unverified') {
    if (originChannel === 'mcp') {
      throw new JobExecutionError(
        'APP_VERIFICATION_HELD',
        'This app version passed structural checks, but automated workflow checks did not complete. Open Briand to review the sample preview before publishing.',
        false,
      );
    }
    if (validated.acknowledgeUnverifiedVersionId !== version.versionId) {
      throw new JobExecutionError(
        'APP_VERIFICATION_REVIEW_REQUIRED',
        'Review the sample preview for this version and confirm before publishing.',
        false,
      );
    }
  }
}

async function cleanupDeletedAppOnPublish(
  store: MicroAppStore,
  owner: string,
  appId: string,
  context: JobExecutionContext,
  options: {
    alreadyDeletedAtPublisher: boolean;
    orphanVersion?: { versionId: string; publishedVersionRecordId: string };
  },
): Promise<never> {
  if (!options.alreadyDeletedAtPublisher) {
    await store.unpublish(owner, appId).catch(() => undefined);
  }
  await store.workspace.coordinator.deleteAppArtifact?.(owner, appId)?.catch(() => undefined);
  if (options.orphanVersion) {
    const { versionId, publishedVersionRecordId } = options.orphanVersion;
    const orphanVersions = await store.workspace.capture
      .records(owner, APPS_PROTOCOL_URI, 'appVersion', undefined, {
        key: hash(`${appId}:${versionId}`),
      })
      .catch(() => []);
    for (const row of orphanVersions) {
      if (row.id !== publishedVersionRecordId && row.data?.appId !== appId) continue;
      await store.workspace
        .data(owner, {
          operation: 'delete',
          module: APPS_PROTOCOL_URI,
          path: 'appVersion',
          operationId: `cleanup-deleted-app:${context.lease.job.id}:${row.id}:${row.dataCid.slice(0, 16)}`,
          recordId: row.id,
          expectedDataCid: row.dataCid,
        })
        .catch(() => undefined);
    }
  }
  context.assertActive();
  throw new JobExecutionError('APP_DELETED', 'This app was deleted before publication finished.', false);
}

async function commitPublishedAppRecord(
  store: MicroAppStore,
  owner: string,
  app: PersonalApp,
  version: PersonalAppVersion,
  validated: ValidatedPublish,
  publication: AppPublication,
  publishedVersionRecordId: string,
  liveDeployment: CurrentAppDeployment | undefined,
  context: JobExecutionContext,
): Promise<PersonalApp> {
  return store.withAppLock(owner, app.appId, async () => {
    const deletedNow =
      liveDeployment?.deleted === true ||
      store.options.publisher?.isDeleted?.(owner, app.appId, publication.generation) === true;
    const liveAppRows = deletedNow
      ? []
      : await store.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app', undefined, { key: hash(app.appId) });
    if (deletedNow || liveAppRows.length === 0) {
      return cleanupDeletedAppOnPublish(store, owner, app.appId, context, {
        alreadyDeletedAtPublisher: deletedNow,
        orphanVersion: { versionId: version.versionId, publishedVersionRecordId },
      });
    }
    context.assertActive();
    // If a newer publication (e.g. v2) is already active at the host, do NOT regress the DWN's
    // publishedVersion pointer back to this older resumed receipt.
    const supersededByLive = Boolean(
      liveDeployment &&
        !liveDeployment.deleted &&
        ((liveDeployment.generation !== undefined &&
          publication.generation !== undefined &&
          liveDeployment.generation > publication.generation) ||
          (liveDeployment.deploymentId && liveDeployment.deploymentId !== publication.deploymentId)),
    );
    if (supersededByLive) {
      return liveAppRows[0]!.data as unknown as PersonalApp;
    }
    return store.mutateAppRecordUnlocked(
      owner,
      app.appId,
      `${context.lease.job.id}:published-app`,
      context,
      latest => {
        const base = latest!;
        if (validated.expectedPublishedVersion !== undefined) {
          const livePublished = base.publishedVersion ?? null;
          if (livePublished !== validated.expectedPublishedVersion && livePublished !== version.versionId) {
            throw new JobExecutionError(
              'STALE_PUBLISHED_VERSION',
              'The live published version changed during publication. Refresh app status to verify the active release.',
              false,
            );
          }
        }
        const latestCurrent = base.currentVersion;
        const publishingCurrent = !latestCurrent || latestCurrent === version.versionId;
        return {
          ...base,
          ...(publishingCurrent ? { manifest: version.manifest } : {}),
          status: 'published' as const,
          publishedVersion: version.versionId,
          publishedUrl: publication.url,
          updatedAt: publication.publishedAt,
        };
      },
      {
        requireExisting: true,
        isApplied: latest =>
          Boolean(
            latest &&
              latest.status === 'published' &&
              latest.publishedVersion === version.versionId &&
              latest.publishedUrl === publication.url,
          ),
      },
    ) as unknown as PersonalApp;
  });
}

async function resolvePublishTarget(
  store: MicroAppStore,
  owner: string,
  validated: ValidatedPublish,
  context: JobExecutionContext,
): Promise<{ app: PersonalApp; version: PersonalAppVersion }> {
  if (!store.options.publisher?.configured)
    throw new JobWaitError(
      'waiting_configuration',
      'APP_PUBLISHER_NOT_CONFIGURED',
      'The operator must configure the app hosting account before publication can continue.',
    );
  const app = (await store.workspace.apps(owner)).apps.find(item => item.appId === validated.appId);
  if (
    context.lease.job.origin?.channel === 'mcp' &&
    (!app || !store.workspace.connectorOwnsApp(owner, context.lease.job.origin, app))
  )
    throw new JobExecutionError('APP_NOT_FOUND', 'The app to publish was not found.', false);
  const version = (await store.versions(owner, validated.appId)).find(item => item.versionId === validated.versionId);
  if (!app || !version) throw new JobExecutionError('APP_VERSION_NOT_FOUND', 'App version not found.', false);
  if (validated.expectedPublishedVersion !== undefined) {
    const currentPublished = app.publishedVersion ?? null;
    if (currentPublished !== validated.expectedPublishedVersion) {
      throw new JobExecutionError(
        'STALE_PUBLISHED_VERSION',
        'The live published version changed before this release ran. Refresh the app versions and confirm again.',
        false,
      );
    }
  }
  assertPublishableVersion(version, validated, context.lease.job.origin?.channel);
  return { app, version };
}

export async function runAppPublish(
  store: MicroAppStore,
  raw: unknown,
  context: JobExecutionContext,
): Promise<JobOutcome> {
  const validated = validateAppPublish(raw);
  const owner = context.lease.ownerDid;
  const pubStartedAt = new Date().toISOString();
  const pubStartMs = Date.now();
  const writePubTrace = (status: AppPublishTrace['status'], extra: Partial<AppPublishTrace> = {}) => {
    const trace: AppPublishTrace = {
      schemaVersion: 1,
      traceId: context.lease.job.id,
      kind: 'apps.publish',
      ...(validated.context?.conversationId ? { conversationId: validated.context.conversationId } : {}),
      ...(validated.context?.messageId ? { messageId: validated.context.messageId } : {}),
      ...(validated.context?.buildJobId ? { parentJobId: validated.context.buildJobId } : {}),
      appId: validated.appId,
      versionId: validated.versionId,
      status,
      durationMs: Math.max(0, Date.now() - pubStartMs),
      createdAt: pubStartedAt,
      updatedAt: new Date().toISOString(),
      ...extra,
    };
    return writeTraceBestEffort(store.workspace, owner, trace, context);
  };
  try {
    const { app, version } = await resolvePublishTarget(store, owner, validated, context);
    const artifact = await store.artifact(owner, app.appId, version.versionId);
    const savedPublication =
      isRecord(context.lease.checkpoint) &&
      context.lease.checkpoint.appId === app.appId &&
      context.lease.checkpoint.versionId === version.versionId &&
      isRecord(context.lease.checkpoint.publication) &&
      typeof context.lease.checkpoint.publication.url === 'string' &&
      typeof context.lease.checkpoint.publication.deploymentId === 'string' &&
      typeof context.lease.checkpoint.publication.publishedAt === 'string'
        ? (context.lease.checkpoint.publication as unknown as AppPublication)
        : undefined;
    let publication: AppPublication;
    if (savedPublication) {
      publication = savedPublication;
    } else {
      context.checkpoint('publishing', { appId: app.appId, versionId: version.versionId });
      // Never unpublish on an ordinary abort/cancel or transient upload error: live v1 must
      // stay online when a v2 upload is cancelled or times out. Explicit Delete handles unpublish
      // authoritatively via generation fencing.
      publication = await store.options.publisher!.publish(owner, artifact, context.lease.job.id, context.signal);
    }
    // Re-check app liveness after publish returns (never swallow transient DWN lookup errors as deletion).
    const publisherDeleted = store.options.publisher?.isDeleted?.(owner, app.appId, publication.generation) === true;
    const liveBeforeVersion = publisherDeleted
      ? []
      : await store.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app', undefined, { key: hash(app.appId) });
    if (publisherDeleted || liveBeforeVersion.length === 0) {
      return cleanupDeletedAppOnPublish(store, owner, app.appId, context, {
        alreadyDeletedAtPublisher: publisherDeleted,
      });
    }
    context.assertActive();
    if (!savedPublication) {
      context.checkpoint('published', { appId: app.appId, versionId: version.versionId, publication });
    }
    // Commit deployment metadata on appVersion FIRST (preserving v1's historical receipt even if
    // a newer publication v2 superseded it before this job resumed).
    const publishedVersionRecordId = await store.workspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${app.appId}:${version.versionId}`,
      { ...version, deployment: publication },
      `${context.lease.job.id}:published-version`,
      context,
    );
    const liveDeployment = await store.options.publisher?.currentDeployment?.(owner, app.appId, context.signal);
    const next = await commitPublishedAppRecord(
      store,
      owner,
      app,
      version,
      validated,
      publication,
      publishedVersionRecordId,
      liveDeployment,
      context,
    );
    await writePubTrace('completed', { url: publication.url, deploymentId: publication.deploymentId });
    return { result: { app: next, publication } };
  } catch (error) {
    const waitErr = error instanceof JobWaitError ? error : undefined;
    const status: AppPublishTrace['status'] =
      waitErr?.status === 'waiting_configuration'
        ? 'waiting_configuration'
        : context.signal.aborted
          ? 'cancelled'
          : 'failed';
    await writePubTrace(status, {
      error: {
        ...(typeof (error as { code?: string }).code === 'string' ? { code: (error as { code?: string }).code } : {}),
        message: error instanceof Error ? error.message.slice(0, 500) : 'App publication failed.',
        ...(errorOrigin(error) ? { at: errorOrigin(error) } : {}),
      },
    });
    throw error;
  }
}
