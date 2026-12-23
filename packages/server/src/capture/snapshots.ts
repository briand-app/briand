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

export interface CollectionSnapshotRecord {
  id: string;
  title: string;
  data: Record<string, unknown>;
}

export interface CollectionSnapshot {
  module: string;
  label: string;
  path: string;
  records: CollectionSnapshotRecord[];
}

export interface ReadCollectionSnapshotsOptions {
  owner: string;
  context: JobExecutionContext;
  /** Explicit target module URIs; if omitted, reads authorized non-platform/non-reserved modules. */
  modules?: readonly string[];
  /** Pre-fetched authorized modules (skips an extra `status` call when already known). */
  authorizedModules?: readonly string[];
  maxModules: number;
  maxPathsPerModule?: number;
  maxRecordsPerPath: number;
  /** Optional total JSON character budget across all emitted snapshots. */
  maxTotalChars?: number;
  /** Optional cap on fields kept per record (with string truncation). */
  maxFieldsPerRecord?: number;
  maxStringLength?: number;
}

/**
 * Shared read-only snapshot reader for Dream reconciliation and proactive Routines.
 * Resolves both built-in catalog modules and owner-imported custom modules via `capture.directory()`,
 * scrubs secret fields, and filters out credential-leaking records before exposing them to inference.
 */
export async function readAuthorizedCollectionSnapshots(
  workspace: Pick<BackgroundWorkspace, 'capture' | 'data'>,
  options: ReadCollectionSnapshotsOptions,
): Promise<CollectionSnapshot[]> {
  const {
    owner,
    context,
    maxModules,
    maxPathsPerModule = 2,
    maxRecordsPerPath,
    maxTotalChars,
    maxFieldsPerRecord,
    maxStringLength,
  } = options;

  let targetModules: string[];
  if (options.modules?.length) {
    targetModules = options.modules
      .filter(uri => !isReservedModule(uri) && !isPlatformModule(uri))
      .slice(0, maxModules);
  } else {
    const granted =
      options.authorizedModules ?? (await workspace.data(owner, { operation: 'status' }, context)).modules ?? [];
    targetModules = granted.filter(uri => !isReservedModule(uri) && !isPlatformModule(uri)).slice(0, maxModules);
  }
  if (targetModules.length === 0) return [];

  const directory: DirectoryModule[] =
    typeof workspace.capture.directory === 'function'
      ? await workspace.capture.directory(owner, context).catch(() => [])
      : [];

  const snapshots: CollectionSnapshot[] = [];
  let totalChars = 2;

  for (const modUri of targetModules) {
    if (maxTotalChars !== undefined && totalChars >= maxTotalChars) break;
    const entry = directory.find(item => item.bundle.definition.module === modUri) ?? findModule(modUri);
    if (!entry) continue;
    const bundle = entry.bundle;
    const readablePaths = captureReadablePaths(bundle)
      .filter(p => !p.parentPath)
      .slice(0, maxPathsPerModule);
    for (const pathInfo of readablePaths) {
      if (maxTotalChars !== undefined && totalChars >= maxTotalChars) break;
      try {
        const rows = await workspace.capture.records(owner, modUri, pathInfo.path, context);
        const cleanRows: CollectionSnapshotRecord[] = [];
        const headerChars =
          maxTotalChars !== undefined
            ? JSON.stringify({ module: modUri, label: bundle.label, path: pathInfo.path, records: [] }).length + 1
            : 0;
        let addedHeader = false;
        for (const row of rows.slice(0, maxRecordsPerPath)) {
          const scrubbed = scrubSecretFields(row.data);
          if (detectCredentialLeak(JSON.stringify(scrubbed)).leaked) continue;
          let projectedData = scrubbed;
          if (maxFieldsPerRecord !== undefined || maxStringLength !== undefined) {
            const entries =
              maxFieldsPerRecord !== undefined
                ? Object.entries(scrubbed).slice(0, maxFieldsPerRecord)
                : Object.entries(scrubbed);
            const compact: Record<string, unknown> = {};
            for (const [k, v] of entries) {
              compact[k] = maxStringLength !== undefined && typeof v === 'string' ? v.slice(0, maxStringLength) : v;
            }
            projectedData = compact;
          }
          const snapshotEntry: CollectionSnapshotRecord = {
            id: row.id,
            title: recordTitle(scrubbed) || pathInfo.path,
            data: projectedData,
          };
          if (maxTotalChars !== undefined) {
            const entryChars = JSON.stringify(snapshotEntry).length + 1 + (addedHeader ? 0 : headerChars);
            if (totalChars + entryChars > maxTotalChars) break;
            totalChars += entryChars;
            addedHeader = true;
          }
          cleanRows.push(snapshotEntry);
        }
        if (cleanRows.length > 0) {
          snapshots.push({
            module: modUri,
            label: bundle.label,
            path: pathInfo.path,
            records: cleanRows,
          });
        }
      } catch {
        /* Never fail or prompt for permissions during background read-only collection scans. */
      }
    }
  }
  return snapshots;
}
