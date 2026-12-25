import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { JobWaitError, type JobExecutionContext } from '../background-job-runner.js';
import type { CaptureService } from './service.js';
import { extractPermissionRequest } from './types.js';

const MAX_PARENT_TRAVERSAL_PER_LEVEL = 250;

interface ParentChainLoadResult {
  rows: Array<{ record: BackgroundDataRecord; trail: string[] }>;
  truncated: boolean;
}

export type ParentChainCache = Map<string, Promise<ParentChainLoadResult | undefined>>;

export function parentLabelOf(data: Record<string, unknown>): string {
  for (const field of ['name', 'title', 'nickname', 'institution', 'label', 'make', 'model', 'device']) {
    if (typeof data[field] === 'string' && data[field].trim().length >= 2) return data[field].trim();
  }
  return '';
}

export function ancestorChain(
  bundle: ProtocolBundle,
  childPath: string,
  directory: DirectoryModule[],
): Array<{ module: string; path: string }> {
  const chain: Array<{ module: string; path: string }> = [];
  let cursorBundle: ProtocolBundle | undefined = bundle;
  let cursorPath = childPath;
  const seen = new Set<string>();
  while (cursorBundle) {
    const parent = appPathParent(cursorBundle, cursorPath);
    if (!parent) break;
    const key = `${parent.module}\0${parent.path}`;
    if (seen.has(key)) break;
    seen.add(key);
    chain.unshift(parent);
    cursorBundle = directory.find(entry => entry.bundle.definition.module === parent.module)?.bundle;
    cursorPath = parent.path;
  }
  return chain;
}

/**
 * Recursively extracts canonical Enbox RecordReference objects (`{ recordId, moduleUri, modulePath?, tenantDid? }`)
 * from a candidate record payload for lightweight O(1) existence checks.
 */
function extractRecordReferences(
  value: unknown,
  basePath = '',
  depth = 0,
  out: Array<{ path: string; recordId: string; moduleUri: string; modulePath?: string; tenantDid?: string }> = [],
) {
  if (depth > 16 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && i < 64; i++) {
      extractRecordReferences(value[i], `${basePath}/${i}`, depth + 1, out);
    }
    return out;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.recordId === 'string' &&
    obj.recordId.trim().length > 0 &&
    typeof obj.moduleUri === 'string' &&
    obj.moduleUri.startsWith('https://')
  ) {
    out.push({
      path: basePath || '/recordId',
      recordId: obj.recordId.trim(),
      moduleUri: obj.moduleUri.trim(),
      ...(typeof obj.modulePath === 'string' && obj.modulePath.trim() ? { modulePath: obj.modulePath.trim() } : {}),
      ...(typeof obj.tenantDid === 'string' && obj.tenantDid.trim() ? { tenantDid: obj.tenantDid.trim() } : {}),
    });
    return out;
  }
  for (const [key, child] of Object.entries(obj)) {
    extractRecordReferences(child, `${basePath}/${key}`, depth + 1, out);
  }
  return out;
}

/**
 * Verifies owner-local horizontal RecordReference links in O(1) via `dwn.records.read`
 * (works uniformly for JSON collections and binary `files/v1` records; skips cross-tenant
 * references and unauthorized target modules).
 */
export async function validateRecordReferences(
  host: Pick<CaptureService, 'options'>,
  owner: string,
  data: Record<string, unknown>,
  authorizedModules: readonly string[],
  context: JobExecutionContext,
): Promise<Array<{ path: string; message: string }>> {
  const refs = extractRecordReferences(data);
  if (!refs.length) return [];
  const allowed = new Set(authorizedModules);
  const seen = new Map<string, boolean>();
  const issues: Array<{ path: string; message: string }> = [];
  for (const ref of refs) {
    if (ref.tenantDid && ref.tenantDid !== owner) continue;
    if (!allowed.has(ref.moduleUri)) continue;
    const cacheKey = `${ref.moduleUri}\0${ref.modulePath ?? ''}\0${ref.recordId}`;
    let exists = seen.get(cacheKey);
    if (exists === undefined) {
      try {
        const res = await host.options.data(
          owner,
          {
            operation: 'exists',
            module: ref.moduleUri,
            recordId: ref.recordId,
            ...(ref.modulePath ? { path: ref.modulePath } : {}),
          },
          context,
        );
        exists = res.exists === true;
      } catch (error) {
        const code = (error as { code?: string } | undefined)?.code;
        if (code === 'BACKGROUND_PERMISSION_REQUIRED' || code === 'BACKGROUND_MODULE_MISSING') {
          exists = true;
        } else {
          throw error;
        }
      }
      seen.set(cacheKey, exists);
    }
    if (!exists) {
      issues.push({
        path: ref.path,
        message: `Referenced record "${ref.recordId}" does not exist in ${ref.moduleUri}. Look up existing records with module_records instead of guessing an ID.`,
      });
    }
  }
  return issues;
}

async function loadParentChainRows(
  host: CaptureService,
  owner: string,
  chain: Array<{ module: string; path: string }>,
  context: JobExecutionContext,
): Promise<ParentChainLoadResult | undefined> {
  try {
    const rootRows = await host.records(owner, chain[0].module, chain[0].path, context);
    let truncated = false;
    let level: Array<{ record: BackgroundDataRecord; trail: string[] }> = rootRows.map(record => ({
      record,
      trail: [parentLabelOf(record.data) || record.id],
    }));
    for (let i = 1; i < chain.length; i++) {
      const step = chain[i];
      const nextLevel: Array<{ record: BackgroundDataRecord; trail: string[] }> = [];
      if (level.length > MAX_PARENT_TRAVERSAL_PER_LEVEL) truncated = true;
      for (const entry of level.slice(0, MAX_PARENT_TRAVERSAL_PER_LEVEL)) {
        if (!entry.record.contextId) continue;
        const children = await host.records(owner, step.module, step.path, context, undefined, entry.record.contextId);
        for (const child of children) {
          const label =
            parentLabelOf(child.data) ||
            (typeof child.data.kind === 'string' && child.data.kind.trim() ? child.data.kind.trim() : '') ||
            child.id;
          nextLevel.push({ record: child, trail: [...entry.trail, label] });
        }
      }
      level = nextLevel;
    }
    return { rows: level, truncated };
  } catch (error) {
    if (error instanceof JobWaitError) return undefined;
    throw error;
  }
}

export function checkAncestorPermissions(
  host: Pick<CaptureService, 'options'>,
  bundle: ProtocolBundle,
  childPath: string,
  directory: DirectoryModule[],
  accessModules: readonly string[] | undefined,
  context: JobExecutionContext,
): { chain: Array<{ module: string; path: string }>; missingModules: string[]; connectorName?: string } {
  const chain = ancestorChain(bundle, childPath, directory);
  if (!chain.length) return { chain, missingModules: [] };
  const uniqueMods = [...new Set(chain.map(step => step.module))];
  const missingWorkerModules = uniqueMods.filter(mod => !accessModules?.includes(mod));
  const missingConnectorModules: string[] = [];
  let connectorName: string | undefined;
  if (host.options.checkRequester) {
    for (const mod of uniqueMods) {
      try {
        const name = host.options.checkRequester(context, mod, mod === bundle.definition.module ? 'write' : 'read');
        if (name) connectorName = name;
      } catch (error) {
        if (!(error instanceof JobWaitError && error.status === 'waiting_permission')) throw error;
        missingConnectorModules.push(mod);
        const req = extractPermissionRequest(error);
        if (typeof req?.connectorName === 'string') connectorName = req.connectorName;
      }
    }
  }
  return {
    chain,
    missingModules: [...new Set([...missingWorkerModules, ...missingConnectorModules])],
    connectorName,
  };
}

/**
 * Resolves all live parent records for a nested path (including multi-level ancestor chains
 * such as `belongings/item` -> `devices/item/device` -> `devices/item/device/configuration`).
 * Enforces BOTH worker module access and connector requester scope on every ancestor module,
 * and reports `truncated: true` if traversal was capped so callers never infer uniqueness from a partial list.
 */
export async function resolveParentChain(
  host: CaptureService,
  owner: string,
  bundle: ProtocolBundle,
  childPath: string,
  directory: DirectoryModule[],
  accessModules: readonly string[] | undefined,
  context: JobExecutionContext,
  cache?: ParentChainCache,
): Promise<{
  missingModules: string[];
  connectorName?: string;
  rows: Array<{ record: BackgroundDataRecord; trail: string[] }> | undefined;
  truncated: boolean;
}> {
  const { chain, missingModules, connectorName } = checkAncestorPermissions(
    host,
    bundle,
    childPath,
    directory,
    accessModules,
    context,
  );
  if (!chain.length) return { missingModules: [], rows: [], truncated: false };
  if (missingModules.length) {
    return { missingModules, connectorName, rows: undefined, truncated: false };
  }
  const cacheKey = chain.map(step => `${step.module} ${step.path}`).join(' -> ');
  const promise = cache?.get(cacheKey) ?? loadParentChainRows(host, owner, chain, context);
  if (cache && !cache.has(cacheKey)) cache.set(cacheKey, promise);
  const loaded = await promise;
  return {
    missingModules: [],
    connectorName,
    rows: loaded?.rows,
    truncated: loaded?.truncated ?? false,
  };
}
