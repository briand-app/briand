import { hasCompleteAppVerification, sanitizeAppVerificationSummary } from '@briand/shared/app-artifacts';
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
import { writeTraceBestEffort } from '../trace-writer.js';
import type { MicroAppService } from './service.js';
import { hash, stripUndefined, traceError, type AppPublication, type CurrentAppDeployment } from './types.js';
import { validateAppPublish } from './validation.js';

type ValidatedPublish = ReturnType<typeof validateAppPublish>;

function assertPublishableVersion(version: PersonalAppVersion): void {
  const v = sanitizeAppVerificationSummary(version.verification);
  if (v?.status === 'skipped' || hasCompleteAppVerification(v, { requireWalletUi: true })) return;
  throw new JobExecutionError(
    'APP_NOT_PUBLISHABLE',
    v?.status === 'unavailable' || v?.status === 'failed'
      ? 'This app version did not complete verification and cannot be published yet.'
      : 'This app version does not have complete verification evidence and cannot be published.',
    false,
  );
}

async function cleanupDeletedAppOnPublish(
  service: MicroAppService,
  owner: string,
  appId: string,
  context: JobExecutionContext,
  options: {
    alreadyDeletedAtPublisher: boolean;
    orphanVersion?: { versionId: string; publishedVersionRecordId: string };
  },
): Promise<never> {
  if (!options.alreadyDeletedAtPublisher) {
    await service.unpublish(owner, appId).catch(() => undefined);
  }
  await service.workspace.coordinator.deleteAppArtifact?.(owner, appId)?.catch(() => undefined);
  if (options.orphanVersion) {
    const { versionId, publishedVersionRecordId } = options.orphanVersion;
    const orphanVersions = await service.workspace.capture
      .records(owner, APPS_PROTOCOL_URI, 'appVersion', undefined, { key: hash(`${appId}:${versionId}`) })
      .catch(() => []);
    for (const row of orphanVersions) {
      if (row.id !== publishedVersionRecordId && row.data?.appId !== appId) continue;
      await service.workspace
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
  service: MicroAppService,
  owner: string,
  app: PersonalApp,
  version: PersonalAppVersion,
  validated: ValidatedPublish,
  publication: AppPublication,
  publishedVersionRecordId: string,
  liveDeployment: CurrentAppDeployment | undefined,
  context: JobExecutionContext,
): Promise<PersonalApp> {
  return service.withAppLock(owner, app.appId, async () => {
    const deletedNow =
      liveDeployment?.deleted === true ||
      service.options.publisher?.isDeleted?.(owner, app.appId, publication.generation) === true;
    const liveAppRows = deletedNow
      ? []
      : await service.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app', undefined, { key: hash(app.appId) });
    if (deletedNow || liveAppRows.length === 0) {
      return cleanupDeletedAppOnPublish(service, owner, app.appId, context, {
        alreadyDeletedAtPublisher: deletedNow,
        orphanVersion: { versionId: version.versionId, publishedVersionRecordId },
      });
    }
    context.assertActive();
    const supersededByLive = Boolean(
      liveDeployment &&
        !liveDeployment.deleted &&
        ((liveDeployment.generation !== undefined &&
          publication.generation !== undefined &&
          liveDeployment.generation > publication.generation) ||
          (liveDeployment.deploymentId && liveDeployment.deploymentId !== publication.deploymentId)),
    );
    if (supersededByLive) return liveAppRows[0]!.data as unknown as PersonalApp;
    return service.mutateAppRecordUnlocked(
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
        const publishingCurrent = !base.currentVersion || base.currentVersion === version.versionId;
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
  service: MicroAppService,
  owner: string,
  validated: ValidatedPublish,
  context: JobExecutionContext,
): Promise<{ app: PersonalApp; version: PersonalAppVersion }> {
  if (!service.options.publisher?.configured)
    throw new JobWaitError(
      'waiting_configuration',
      'APP_PUBLISHER_NOT_CONFIGURED',
      'The operator must configure the app hosting account before publication can continue.',
    );
  const app = await service.getOwnerApp(owner, validated.appId, context);
  if (
    context.lease.job.origin?.channel === 'mcp' &&
    (!app || !service.workspace.connectorOwnsApp(owner, context.lease.job.origin, app))
  )
    throw new JobExecutionError('APP_NOT_FOUND', 'The app to publish was not found.', false);
  const version = (await service.versions(owner, validated.appId)).find(item => item.versionId === validated.versionId);
  if (!app || !version) throw new JobExecutionError('APP_VERSION_NOT_FOUND', 'App version not found.', false);
  if (
    validated.expectedPublishedVersion !== undefined &&
    (app.publishedVersion ?? null) !== validated.expectedPublishedVersion
  ) {
    throw new JobExecutionError(
      'STALE_PUBLISHED_VERSION',
      'The live published version changed before this release ran. Refresh the app versions and confirm again.',
      false,
    );
  }
  assertPublishableVersion(version);
  return { app, version };
}

export async function runAppPublish(
  service: MicroAppService,
  raw: unknown,
  context: JobExecutionContext,
): Promise<JobOutcome> {
  const validated = validateAppPublish(raw);
  const owner = context.lease.ownerDid;
  const pubStartedAt = new Date().toISOString();
  const pubStartMs = Date.now();
  const writePubTrace = (status: AppPublishTrace['status'], extra: Partial<AppPublishTrace> = {}) =>
    writeTraceBestEffort(
      service.workspace,
      owner,
      stripUndefined<AppPublishTrace>({
        schemaVersion: 1,
        traceId: context.lease.job.id,
        kind: 'apps.publish',
        conversationId: validated.context?.conversationId || undefined,
        messageId: validated.context?.messageId || undefined,
        parentJobId: validated.context?.buildJobId || undefined,
        appId: validated.appId,
        versionId: validated.versionId,
        status,
        durationMs: Math.max(0, Date.now() - pubStartMs),
        createdAt: pubStartedAt,
        updatedAt: new Date().toISOString(),
        ...extra,
      }),
      context,
    );
  try {
    const { app, version } = await resolvePublishTarget(service, owner, validated, context);
    const artifact = await service.artifact(owner, app.appId, version.versionId);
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
    const publication =
      savedPublication ??
      (context.checkpoint('publishing', { appId: app.appId, versionId: version.versionId }),
      await service.options.publisher!.publish(owner, artifact, context.lease.job.id, context.signal));
    const publisherDeleted = service.options.publisher?.isDeleted?.(owner, app.appId, publication.generation) === true;
    const liveBeforeVersion = publisherDeleted
      ? []
      : await service.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app', undefined, { key: hash(app.appId) });
    if (publisherDeleted || liveBeforeVersion.length === 0) {
      return cleanupDeletedAppOnPublish(service, owner, app.appId, context, {
        alreadyDeletedAtPublisher: publisherDeleted,
      });
    }
    context.assertActive();
    if (!savedPublication) {
      context.checkpoint('published', { appId: app.appId, versionId: version.versionId, publication });
    }
    const publishedVersionRecordId = await service.workspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${app.appId}:${version.versionId}`,
      { ...version, deployment: publication },
      `${context.lease.job.id}:published-version`,
      context,
    );
    const liveDeployment = await service.options.publisher?.currentDeployment?.(owner, app.appId, context.signal);
    const next = await commitPublishedAppRecord(
      service,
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
    await writePubTrace(status, { error: traceError(error, 'App publication failed.') });
    throw error;
  }
}
