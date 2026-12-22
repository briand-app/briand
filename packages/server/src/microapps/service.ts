import type { AppArtifact } from '@briand/shared/app-artifacts';
import type { AppModelVariant } from '@briand/shared/app-model-variants';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { JobExecutionError, type JobExecutionContext, type JobOutcome } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { runAppBuild } from './build.js';
import { runAppPublish } from './publish.js';
import { runAppRefresh } from './refresh.js';
import { hash, type MicroAppServiceOptions, type MicroAppStore, type MutateAppRecordOptions } from './types.js';
import { appIdPattern } from './validation.js';

export class MicroAppService {
  private readonly appLocks = new Map<string, Promise<void>>();
  constructor(
    private readonly workspace: BackgroundWorkspace,
    private readonly options: MicroAppServiceOptions = {},
  ) {}

  /** Serialize final PersonalApp metadata mutations per owner + appId so interleaved builds, publishes, refreshes, and deletes never clobber newer state. */
  async withAppLock<T>(owner: string, appId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${owner}\n${appId}`;
    const prior = this.appLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = prior.then(
      () => next,
      () => next,
    );
    this.appLocks.set(key, tail);
    await prior.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.appLocks.get(key) === tail) this.appLocks.delete(key);
    }
  }

  private async mutateAppRecordUnlocked<T extends Record<string, unknown>>(
    owner: string,
    appId: string,
    operationId: string,
    context: JobExecutionContext,
    merge: (existing: PersonalApp | undefined) => T,
    options?: MutateAppRecordOptions,
  ): Promise<T> {
    const tags = { key: hash(appId) };
    for (let attempt = 0; attempt < 4; attempt++) {
      context.assertActive();
      const matches = await this.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app', context, tags);
      if (matches.length > 1) {
        throw new JobExecutionError('METADATA_CONFLICT', 'Conflicting workspace records require review.', false);
      }
      const existingRecord = matches[0];
      const existingApp = existingRecord ? (existingRecord.data as unknown as PersonalApp) : undefined;
      if (options?.requireExisting && !existingApp) {
        throw new JobExecutionError('APP_DELETED', 'This app was deleted.', false);
      }
      if (options?.isApplied?.(existingApp)) {
        return existingApp as unknown as T;
      }
      const next = merge(existingApp);
      const { schemaUpdates: _transientUpdates, ...persisted } = next as Record<string, unknown>;
      const opId = attempt === 0 ? operationId : `${operationId}:r${attempt}`;
      try {
        await this.workspace.capture.upsertModule(
          owner,
          APPS_PROTOCOL_URI,
          'app',
          appId,
          persisted,
          opId,
          context,
          existingRecord ?? null,
        );
        return persisted as T;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if ((code === 'BACKGROUND_RECORD_CONFLICT' || code === 'BACKGROUND_CONFLICT') && attempt < 3) {
          continue;
        }
        throw error;
      }
    }
    throw new JobExecutionError(
      'BACKGROUND_RECORD_CONFLICT',
      'Could not update app metadata after concurrent changes.',
      true,
    );
  }

  private async mutateAppRecord<T extends Record<string, unknown>>(
    owner: string,
    appId: string,
    operationId: string,
    context: JobExecutionContext,
    merge: (existing: PersonalApp | undefined) => T,
    options?: MutateAppRecordOptions,
  ): Promise<T> {
    return this.withAppLock(owner, appId, () =>
      this.mutateAppRecordUnlocked(owner, appId, operationId, context, merge, options),
    );
  }

  private asStore(): MicroAppStore {
    return {
      workspace: this.workspace,
      options: this.options,
      withAppLock: (owner, appId, fn) => this.withAppLock(owner, appId, fn),
      mutateAppRecord: (owner, appId, operationId, context, merge, options) =>
        this.mutateAppRecord(owner, appId, operationId, context, merge, options),
      mutateAppRecordUnlocked: (owner, appId, operationId, context, merge, options) =>
        this.mutateAppRecordUnlocked(owner, appId, operationId, context, merge, options),
      resolveVariant: id => this.resolveVariant(id),
      versions: (owner, appId) => this.versions(owner, appId),
      artifact: (owner, appId, versionId) => this.artifact(owner, appId, versionId),
      unpublish: (owner, appId, signal) => this.unpublish(owner, appId, signal),
    };
  }

  resolveVariant(id?: string): AppModelVariant | undefined {
    return id ? this.options.appModelVariants?.find(variant => variant.id === id) : undefined;
  }

  /** Loads all app versions for this owner in a single DWN query, grouped by appId and sorted deterministically. */
  async allVersions(owner: string): Promise<Map<string, PersonalAppVersion[]>> {
    const rows = await this.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion');
    const grouped = new Map<string, PersonalAppVersion[]>();
    for (const record of rows) {
      const version = record.data as unknown as PersonalAppVersion;
      if (!version || typeof version.appId !== 'string') continue;
      const list = grouped.get(version.appId) ?? [];
      list.push(version);
      grouped.set(version.appId, list);
    }
    for (const list of grouped.values()) {
      list.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.versionId.localeCompare(a.versionId));
    }
    return grouped;
  }

  async versions(owner: string, appId: string): Promise<PersonalAppVersion[]> {
    if (!appIdPattern.test(appId)) throw new JobExecutionError('APP_NOT_FOUND', 'App not found.', false);
    return (await this.allVersions(owner)).get(appId) ?? [];
  }

  async artifact(owner: string, appId: string, versionId: string): Promise<AppArtifact> {
    const version = (await this.versions(owner, appId)).find(item => item.versionId === versionId);
    if (!version) throw new JobExecutionError('APP_VERSION_NOT_FOUND', 'App version not found.', false);
    const artifact = await this.workspace.coordinator.appArtifact(owner, { operation: 'read', appId, versionId });
    if (artifact.digest !== version.artifactDigest)
      throw new JobExecutionError('APP_ARTIFACT_MISMATCH', 'The app artifact does not match its DWN version.', false);
    return artifact;
  }

  async unpublish(owner: string, appId: string, signal?: AbortSignal): Promise<void> {
    if (!appIdPattern.test(appId)) throw new JobExecutionError('APP_NOT_FOUND', 'App not found.', false);
    await this.options.publisher?.unpublish?.(owner, appId, signal);
  }

  async build(
    raw: unknown,
    context: JobExecutionContext,
    eligibleWriteModules?: readonly string[],
  ): Promise<JobOutcome> {
    return runAppBuild(this.asStore(), raw, context, eligibleWriteModules);
  }

  async publish(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    return runAppPublish(this.asStore(), raw, context);
  }

  async refresh(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    return runAppRefresh(this.asStore(), raw, context);
  }
}
