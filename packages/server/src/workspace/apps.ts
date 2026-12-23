import { createHash } from 'node:crypto';
import { moduleFingerprintSource, moduleTitle } from '@briand/shared/module-directory';
import { isStrictlyAdditiveUpgrade } from '@briand/shared/module-upgrade';
import type { PersonalApp, PersonalAppSchemaUpdate } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { JobExecutionError, JobWaitError } from '../background-job-runner.js';
import { EntitlementError } from '../entitlement-ledger.js';
import type { BackgroundWorkspace } from './service.js';
import { hashText } from './types.js';

export async function listOwnerApps(
  host: BackgroundWorkspace,
  owner: string,
): Promise<{ apps: PersonalApp[]; accessRequired?: boolean }> {
  let apps: PersonalApp[] = [];
  let accessRequired = false;
  try {
    const appRows = await host.capture.listed(owner, APPS_PROTOCOL_URI, 'app');
    apps = appRows.map(row => row.data as unknown as PersonalApp);
  } catch (error) {
    if (error instanceof EntitlementError) throw error;
    if (![401, 403].includes((error as { status?: number }).status ?? 0)) throw error;
    accessRequired = true;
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
    ...(accessRequired ? { accessRequired: true } : {}),
  };
}

export async function deleteOwnerApp(
  host: BackgroundWorkspace,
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
    const [versionRows, appRows] = await Promise.all([
      host.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion'),
      host.capture.records(owner, APPS_PROTOCOL_URI, 'app'),
    ]);

    const matchingAppRows = appRows.filter(row => row.data?.appId === appId || row.id === appId);
    const targets: Array<{ module: string; path: 'appVersion' | 'app'; row: (typeof appRows)[number] }> = [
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
      if (!['apps.build', 'apps.publish'].includes(job.kind)) continue;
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
