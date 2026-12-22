import { createHash } from 'node:crypto';
import { captureDescriptors, moduleFingerprintSource, moduleTitle } from '@briand/shared/module-directory';
import { isStrictlyAdditiveUpgrade } from '@briand/shared/module-upgrade';
import type { PersonalApp, PersonalAppSchemaUpdate, PersonalAppSuggestion } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { APP_CACHE_PROTOCOL_URI, APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import {
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import { EntitlementError } from '../entitlement-ledger.js';
import { hashText, type WorkspaceHost } from './types.js';

export function appRefreshScheduleId(owner: string, appId: string): string {
  return `refresh-${hashText(`${owner}\0${appId}`).slice(0, 32)}`;
}

export function getAppRefreshSchedule(host: WorkspaceHost, owner: string, appId: string) {
  const id = appRefreshScheduleId(owner, appId);
  return host.coordinator.jobs.listSchedules(owner).find(schedule => schedule.id === id) ?? null;
}

export async function listOwnerApps(
  host: WorkspaceHost,
  owner: string,
): Promise<{ apps: PersonalApp[]; suggestions: PersonalAppSuggestion[]; accessRequired?: boolean }> {
  let apps: PersonalApp[] = [];
  let savedIdeas: PersonalAppSuggestion[] = [];
  let accessRequired = false;
  try {
    const [appRows, ideaRows] = await Promise.all([
      host.capture.listed(owner, APPS_PROTOCOL_URI, 'app'),
      host.capture.listed(owner, APPS_PROTOCOL_URI, 'appSuggestion'),
    ]);
    apps = appRows.map(row => row.data as unknown as PersonalApp);
    savedIdeas = ideaRows.map(row => row.data as unknown as PersonalAppSuggestion);
  } catch (error) {
    if (error instanceof EntitlementError) throw error;
    if (![401, 403].includes((error as { status?: number }).status ?? 0)) throw error;
    accessRequired = true;
  }
  const suggestions = new Map(savedIdeas.map(idea => [idea.suggestionId, idea]));
  for (const job of host.coordinator.jobs.list(owner, { kind: 'apps.suggest' })) {
    if (job.status !== 'succeeded' || !isRecord(job.result) || !Array.isArray(job.result.ideas)) continue;
    for (const idea of job.result.ideas as PersonalAppSuggestion[]) {
      if (
        !suggestions.has(idea.suggestionId) &&
        !apps.some(app => app.manifest.bindings.some(binding => idea.modules.includes(binding.module)))
      )
        suggestions.set(idea.suggestionId, idea);
    }
  }
  const directory = apps.length ? await host.capture.directory(owner).catch(() => []) : [];
  const liveByUri = new Map(directory.map(entry => [entry.bundle.definition.module, entry.bundle]));
  const enrichedApps: PersonalApp[] = apps.map(app => {
    const updates: PersonalAppSchemaUpdate[] = [];
    for (const binding of app.manifest.bindings) {
      const liveBundle = liveByUri.get(binding.module);
      if (!liveBundle) {
        updates.push({
          module: binding.module,
          label: binding.module,
          currentFingerprint: '',
          compatibility: 'unknown',
          reasons: ['Current module definition is unavailable.'],
        });
        continue;
      }
      const currentFingerprint = createHash('sha256').update(moduleFingerprintSource(liveBundle)).digest('hex');
      if (currentFingerprint !== binding.fingerprint) {
        if (binding.schemaSnapshot?.definition && binding.schemaSnapshot?.schemas) {
          const check = isStrictlyAdditiveUpgrade(
            { definition: binding.schemaSnapshot.definition, schemas: binding.schemaSnapshot.schemas },
            { definition: liveBundle.definition, schemas: liveBundle.schemas },
          );
          updates.push({
            module: binding.module,
            label: moduleTitle(liveBundle),
            currentFingerprint,
            compatibility: check.additive ? 'additive' : 'breaking',
            ...(check.reasons.length ? { reasons: check.reasons.slice(0, 6) } : {}),
          });
        } else {
          updates.push({
            module: binding.module,
            label: moduleTitle(liveBundle),
            currentFingerprint,
            compatibility: 'unknown',
            reasons: ['Previous module schema snapshot is unavailable; inspect changes before rebuilding.'],
          });
        }
      }
    }
    const cleanApp: PersonalApp = {
      ...app,
      manifest: {
        ...app.manifest,
        bindings: app.manifest.bindings.map(({ schemaSnapshot: _snapshot, ...binding }) => binding),
      },
    };
    return updates.length ? { ...cleanApp, schemaUpdates: updates } : cleanApp;
  });
  return {
    apps: enrichedApps,
    suggestions: [...suggestions.values()],
    ...(accessRequired ? { accessRequired: true } : {}),
  };
}

export async function dismissAppSuggestion(
  host: WorkspaceHost,
  owner: string,
  id: string,
  requestId: string,
): Promise<void> {
  const { suggestions } = await listOwnerApps(host, owner);
  const suggestion = suggestions.find(item => item.suggestionId === id);
  if (!suggestion) throw new JobExecutionError('SUGGESTION_NOT_FOUND', 'App suggestion not found.', false);
  await host.capture.upsertModule(
    owner,
    APPS_PROTOCOL_URI,
    'appSuggestion',
    id,
    { ...suggestion, status: 'dismissed' },
    `dismiss-suggestion:${requestId}`,
  );
}

export async function deleteOwnerApp(
  host: WorkspaceHost,
  owner: string,
  appId: string,
): Promise<{ deleted: true; appId: string }> {
  if (!/^[a-z0-9][a-z0-9-]{8,79}$/.test(appId)) {
    throw new JobExecutionError('INVALID_APP_ID', 'Invalid app ID.', false);
  }
  const access = await host.data(owner, { operation: 'check-access', module: APPS_PROTOCOL_URI, access: 'delete' });
  if (!access.ready) {
    throw new JobWaitError(
      'waiting_permission',
      'BACKGROUND_PERMISSION_REQUIRED',
      'Allow Briand to delete personal apps in your wallet to continue.',
      {
        permissionRequest: { modules: [APPS_PROTOCOL_URI], access: 'delete' },
      },
    );
  }

  return host.microapps.withAppLock(owner, appId, async () => {
    const status = await host.data(owner, { operation: 'status' });
    const [cacheRows, versionRows, appRows] = await Promise.all([
      status.modules?.includes(APP_CACHE_PROTOCOL_URI)
        ? host.capture.records(owner, APP_CACHE_PROTOCOL_URI, 'cache').catch(() => [])
        : Promise.resolve([]),
      host.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion'),
      host.capture.records(owner, APPS_PROTOCOL_URI, 'app'),
    ]);

    const matchingAppRows = appRows.filter(row => row.data?.appId === appId || row.id === appId);
    const targets: Array<{ module: string; path: 'cache' | 'appVersion' | 'app'; row: (typeof appRows)[number] }> = [
      ...cacheRows
        .filter(row => row.data?.appId === appId)
        .map(row => ({ module: APP_CACHE_PROTOCOL_URI, path: 'cache' as const, row })),
      ...versionRows
        .filter(row => row.data?.appId === appId)
        .map(row => ({ module: APPS_PROTOCOL_URI, path: 'appVersion' as const, row })),
      ...matchingAppRows.map(row => ({ module: APPS_PROTOCOL_URI, path: 'app' as const, row })),
    ];

    const linkedBuildJobIds = new Set<string>();
    for (const row of matchingAppRows) {
      if (typeof row.data?.buildJobId === 'string' && row.data.buildJobId) {
        linkedBuildJobIds.add(row.data.buildJobId);
      }
    }
    const activeJobs = host.coordinator.jobs.list(owner, { activeOnly: true, limit: 100 });
    for (const job of activeJobs) {
      if (job.kind === 'apps.build' && `app-${hashText(job.id).slice(0, 24)}` === appId) {
        linkedBuildJobIds.add(job.id);
      }
    }
    for (const job of activeJobs) {
      if (!['apps.build', 'apps.publish', 'apps.refresh'].includes(job.kind)) continue;
      const input = (() => {
        try {
          return host.coordinator.jobs.input(owner, job.id);
        } catch {
          return undefined;
        }
      })();
      const inputAppId = isRecord(input) && typeof input.appId === 'string' ? input.appId : undefined;
      const resultAppId =
        isRecord(job.result) && isRecord(job.result.app) && typeof job.result.app.appId === 'string'
          ? job.result.app.appId
          : isRecord(job.result) && typeof job.result.appId === 'string'
            ? job.result.appId
            : undefined;
      const contextBuildJobId =
        job.kind === 'apps.publish' && typeof job.appContext?.buildJobId === 'string'
          ? job.appContext.buildJobId
          : undefined;
      if (
        linkedBuildJobIds.has(job.id) ||
        inputAppId === appId ||
        resultAppId === appId ||
        (contextBuildJobId !== undefined && linkedBuildJobIds.has(contextBuildJobId))
      ) {
        host.coordinator.jobRunner.cancel(owner, job.id);
      }
    }

    const scheduleId = appRefreshScheduleId(owner, appId);
    host.coordinator.jobs.deleteSchedule(owner, scheduleId);

    await host.microapps.unpublish(owner, appId);

    for (const { module, path, row } of targets) {
      try {
        await host.data(owner, {
          operation: 'delete',
          module,
          path,
          operationId: `delete-app:${appId}:${path}:${row.id}:${row.dataCid.slice(0, 16)}`,
          recordId: row.id,
          expectedDataCid: row.dataCid,
        });
      } catch (error) {
        if ((error as { code?: string })?.code !== 'BACKGROUND_RECORD_MISSING') throw error;
      }
    }

    await host.coordinator.deleteAppArtifact?.(owner, appId)?.catch(() => undefined);
    host.capture.invalidateListing(owner, APPS_PROTOCOL_URI, 'app');
    host.capture.invalidateListing(owner, APPS_PROTOCOL_URI, 'appVersion');
    host.listingChanges.emit(owner, 'apps');
    return { deleted: true as const, appId };
  });
}

export async function suggestOwnerApps(
  host: WorkspaceHost,
  raw: unknown,
  context: JobExecutionContext,
): Promise<JobOutcome> {
  const owner = context.lease.ownerDid;
  const input = isRecord(raw) ? raw : {};
  const directory = await host.capture.directory(owner, context);
  const status = await host.data(owner, { operation: 'status' }, context);
  const allowed = new Set(status.modules);
  const { apps, suggestions } = await listOwnerApps(host, owner);
  const ideas: PersonalAppSuggestion[] = [];
  const created: string[] = [];
  for (const item of directory) {
    const module = item.bundle.definition.module;
    if (!allowed.has(module) || (Array.isArray(input.modules) && !input.modules.includes(module))) continue;
    if (context.lease.job.origin?.channel === 'mcp' && !host.connector(owner, context.lease.job.origin, module).read)
      continue;
    if (apps.some(app => app.manifest.bindings.some(binding => binding.module === module))) continue;
    const suggestionId = `app-idea-${hashText(module).slice(0, 24)}`;
    const existing = suggestions.find(suggestion => suggestion.suggestionId === suggestionId);
    if (existing) {
      if (existing.status === 'available' && context.lease.job.origin?.channel === 'mcp') {
        await host.data(owner, { operation: 'check-access', module, access: 'read' }, context);
        ideas.push(existing);
      }
      continue;
    }
    const paths = captureDescriptors(item.bundle).filter(path => !path.parentPath);
    let count = 0;
    for (const path of paths) count += (await host.capture.records(owner, module, path.path, context)).length;
    if (!count) continue;
    const suggestion: PersonalAppSuggestion = {
      schemaVersion: 1,
      suggestionId,
      name: `An app for ${item.bundle.label}`,
      description:
        item.bundle.description || `Build an app around your ${count} saved ${count === 1 ? 'record' : 'records'}.`,
      modules: [module],
      recordCount: count,
      status: 'available',
      createdAt: context.lease.job.createdAt,
    };
    if (allowed.has(APPS_PROTOCOL_URI)) {
      try {
        await host.capture.upsertModule(
          owner,
          APPS_PROTOCOL_URI,
          'appSuggestion',
          suggestionId,
          { ...suggestion, moduleFingerprint: hashText(moduleFingerprintSource(item.bundle)) },
          `suggestion:${suggestionId}`,
          context,
        );
      } catch (error) {
        if (!(error instanceof JobWaitError) || error.status !== 'waiting_permission') throw error;
        ideas.push(suggestion);
      }
    } else ideas.push(suggestion);
    if (context.lease.job.origin?.channel === 'mcp' && !ideas.includes(suggestion)) ideas.push(suggestion);
    created.push(suggestionId);
    context.checkpoint('suggesting', { created });
  }
  return { result: { suggestions: created, ...(ideas.length ? { ideas } : {}) } };
}
