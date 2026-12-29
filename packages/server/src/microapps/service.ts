import type { AppArtifact } from '@briand/shared/app-artifacts';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { withKeyedLock } from '../async-lock.js';
import { JobExecutionError, type JobExecutionContext, type JobOutcome } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { buildSourceZip } from '../microapp-artifacts.js';
import { runAppBuild } from './build.js';
import { collectRuntimeModuleBundles } from './permissions.js';
import { runAppPublish } from './publish.js';
import { hash, type MicroAppServiceOptions, type MutateAppRecordOptions } from './types.js';
import { appIdPattern } from './validation.js';

export class MicroAppService {
  private readonly appLocks = new Map<string, Promise<unknown>>();
  constructor(
    readonly workspace: BackgroundWorkspace,
    readonly options: MicroAppServiceOptions = {},
  ) {}

  /** Serialize final PersonalApp metadata mutations per owner + appId so interleaved builds, publishes, and deletes never clobber newer state. */
  withAppLock<T>(owner: string, appId: string, fn: () => Promise<T>): Promise<T> {
    return withKeyedLock(this.appLocks, `${owner}\n${appId}`, fn);
  }

  async mutateAppRecordUnlocked<T extends Record<string, unknown>>(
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

  async mutateAppRecord<T extends Record<string, unknown>>(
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

  /** Authoritatively reads a PersonalApp record directly from DWN (never from the 5-min in-memory listing cache). */
  async getOwnerApp(owner: string, appId: string, context?: JobExecutionContext): Promise<PersonalApp | undefined> {
    if (!appIdPattern.test(appId)) return undefined;
    const matches = await this.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app', context, {
      key: hash(appId),
    });
    if (matches.length > 1) {
      throw new JobExecutionError('METADATA_CONFLICT', 'Conflicting workspace records require review.', false);
    }
    return matches[0] ? (matches[0].data as unknown as PersonalApp) : undefined;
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

  async artifact(
    owner: string,
    appId: string,
    versionId: string,
    options?: { previewsOnly?: boolean; signal?: AbortSignal },
  ): Promise<AppArtifact> {
    const version = (await this.versions(owner, appId)).find(item => item.versionId === versionId);
    if (!version) throw new JobExecutionError('APP_VERSION_NOT_FOUND', 'App version not found.', false);
    let artifact: AppArtifact;
    let rebuilt = false;
    try {
      artifact = await this.workspace.coordinator.appArtifact(
        owner,
        { operation: 'read', appId, versionId },
        options?.signal,
      );
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (code !== 'APP_ARTIFACT_NOT_FOUND' || !version.source) throw err;
      rebuilt = true;
      const directory = await this.workspace.capture.directory(owner);
      const modules = collectRuntimeModuleBundles(
        version.manifest.bindings.map(binding => binding.module),
        directory,
        { fallbackFiles: true },
      );
      artifact = await this.workspace.coordinator.appArtifact(
        owner,
        {
          operation: 'build',
          versionId: version.versionId,
          expectedDigest: version.artifactDigest,
          package: {
            manifest: version.manifest,
            modules,
            source: version.source,
            requireWalletUi: true,
            fixtureDate: version.fixtureDate ?? version.createdAt.slice(0, 10),
          },
        },
        options?.signal,
      );
    }
    if (artifact.digest !== version.artifactDigest)
      throw new JobExecutionError(
        'APP_ARTIFACT_MISMATCH',
        'This app version was built with an older runtime template and needs to be rebuilt.',
        false,
      );
    const normalized: AppArtifact = rebuilt ? { ...artifact, versionId: version.versionId } : artifact;
    if (options?.previewsOnly) {
      // Omit the ~10 MiB JS/SW/fixtures files array so confidential screenshot fetches stay
      // well below the 8 MiB encrypted RPC response cap while preserving manifest.json (dataSources).
      return {
        ...normalized,
        files: normalized.files.filter(file => file.path === 'manifest.json'),
      };
    }
    return normalized;
  }

  /** Assembles a downloadable standalone source ZIP on demand from the saved DWN appVersion and live module directory. */
  async exportAppSourceZip(
    ownerDid: string,
    appId: string,
    versionId: string,
  ): Promise<{ filename: string; zip: Buffer } | undefined> {
    if (!appIdPattern.test(appId)) return undefined;
    const version = (await this.versions(ownerDid, appId)).find(item => item.versionId === versionId);
    if (!version) return undefined;
    const directory = await this.workspace.capture.directory(ownerDid);
    const modules = collectRuntimeModuleBundles(
      version.manifest.bindings.map(binding => binding.module),
      directory,
      { fallbackFiles: true },
    );
    const zip = await buildSourceZip({ manifest: version.manifest, modules, source: version.source });
    return { filename: `${version.appId}-${version.versionId}.zip`, zip };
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
    return runAppBuild(this, raw, context, eligibleWriteModules);
  }

  async publish(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    return runAppPublish(this, raw, context);
  }
}
