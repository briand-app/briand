import { detectCredentialLeak, scrubSecretFields } from '@briand/shared/memory';
import {
  captureReadablePaths,
  findModule,
  isPlatformModule,
  type DirectoryModule,
} from '@briand/shared/module-directory';
import { recordTitle } from '@briand/shared/record-display';
import { isReservedModule } from '@briand/shared/reserved-modules';
import type { JobExecutionContext } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';

export interface CollectionSnapshot {
  module: string;
  label: string;
  path: string;
  records: Array<{ id: string; title: string; data: Record<string, unknown> }>;
}

export interface ReadCollectionSnapshotsOptions {
  owner: string;
  context: JobExecutionContext;
  modules?: readonly string[];
  authorizedModules?: readonly string[];
  maxModules: number;
  maxPathsPerModule?: number;
  maxRecordsPerPath: number;
  maxTotalChars?: number;
  maxFieldsPerRecord?: number;
  maxStringLength?: number;
}

/**
 * Shared read-only snapshot reader for Dream reconciliation and proactive Routines.
 * Resolves built-in and owner-imported modules via `capture.directory()`, scrubs secret fields,
 * and drops credential-leaking records before exposing them to inference.
 */
export async function readAuthorizedCollectionSnapshots(
  workspace: Pick<BackgroundWorkspace, 'capture' | 'data'>,
  options: ReadCollectionSnapshotsOptions,
): Promise<CollectionSnapshot[]> {
  const { owner, context, maxModules, maxPathsPerModule = 2, maxRecordsPerPath, maxTotalChars } = options;
  const sourceModules = options.modules?.length
    ? options.modules
    : (options.authorizedModules ?? (await workspace.data(owner, { operation: 'status' }, context)).modules ?? []);
  const targetModules = sourceModules
    .filter(uri => !isReservedModule(uri) && !isPlatformModule(uri))
    .slice(0, maxModules);
  if (!targetModules.length) return [];

  const directory: DirectoryModule[] =
    typeof workspace.capture.directory === 'function'
      ? await workspace.capture.directory(owner, context).catch(() => [])
      : [];

  const snapshots: CollectionSnapshot[] = [];
  let totalChars = 2;

  for (const modUri of targetModules) {
    if (maxTotalChars !== undefined && totalChars >= maxTotalChars) break;
    const bundle = (directory.find(item => item.bundle.definition.module === modUri) ?? findModule(modUri))?.bundle;
    if (!bundle) continue;
    for (const pathInfo of captureReadablePaths(bundle)
      .filter(p => !p.parentPath)
      .slice(0, maxPathsPerModule)) {
      if (maxTotalChars !== undefined && totalChars >= maxTotalChars) break;
      try {
        const rows = await workspace.capture.records(owner, modUri, pathInfo.path, context);
        const records: CollectionSnapshot['records'] = [];
        const headerChars =
          maxTotalChars !== undefined
            ? JSON.stringify({ module: modUri, label: bundle.label, path: pathInfo.path, records: [] }).length + 1
            : 0;
        for (const row of rows.slice(0, maxRecordsPerPath)) {
          const scrubbed = scrubSecretFields(row.data);
          if (detectCredentialLeak(JSON.stringify(scrubbed)).leaked) continue;
          const data =
            options.maxFieldsPerRecord !== undefined || options.maxStringLength !== undefined
              ? Object.fromEntries(
                  Object.entries(scrubbed)
                    .slice(0, options.maxFieldsPerRecord)
                    .map(([k, v]) => [
                      k,
                      options.maxStringLength !== undefined && typeof v === 'string'
                        ? v.slice(0, options.maxStringLength)
                        : v,
                    ]),
                )
              : scrubbed;
          const entry = { id: row.id, title: recordTitle(scrubbed) || pathInfo.path, data };
          if (maxTotalChars !== undefined) {
            const entryChars = JSON.stringify(entry).length + 1 + (records.length ? 0 : headerChars);
            if (totalChars + entryChars > maxTotalChars) break;
            totalChars += entryChars;
          }
          records.push(entry);
        }
        if (records.length) snapshots.push({ module: modUri, label: bundle.label, path: pathInfo.path, records });
      } catch {
        /* Never fail or prompt for permissions during background read-only collection scans. */
      }
    }
  }
  return snapshots;
}
