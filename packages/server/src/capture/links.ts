import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { captureDescriptors, type DirectoryModule } from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { isRecord, type ProtocolBundle } from '@briand/shared/record-schema';
import { JobWaitError, type JobExecutionContext } from '../background-job-runner.js';
import { extractPermissionRequest, type CaptureHost } from './types.js';

const MAX_PARENT_TRAVERSAL_PER_LEVEL = 250;

export interface TypedRef {
  field: string;
  targetType: string;
  targetField: string;
  array: boolean;
}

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

export function extractTypedRefs(schema: unknown): TypedRef[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const refs: TypedRef[] = [];
  for (const [field, prop] of Object.entries(schema.properties)) {
    if (!isRecord(prop) || typeof prop.$comment !== 'string') continue;
    const match = /^briand-ref:([a-z][a-zA-Z0-9]{0,47})\.([a-z][a-zA-Z0-9]{0,63})$/.exec(prop.$comment.trim());
    if (!match) continue;
    refs.push({ field, targetType: match[1], targetField: match[2], array: prop.type === 'array' });
  }
  return refs;
}

export function readTypedRefValues(data: Record<string, unknown>, ref: Pick<TypedRef, 'field' | 'array'>): string[] {
  const raw = data[ref.field];
  if (raw === undefined || raw === null) return [];
  if (ref.array) {
    return Array.isArray(raw)
      ? raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())
      : [];
  }
  return typeof raw === 'string' && raw.trim().length > 0 ? [raw.trim()] : [];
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
  host: Pick<CaptureHost, 'options'>,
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

/**
 * Validates compiled `$comment: "briand-ref:<targetType>.<targetField>"` links on private
 * collections against live DWN records before commit, including same-type self-references
 * and cross-parent consistency (e.g., benchmark.artifactId must belong to benchmark.releaseId).
 */
export async function validateTypedLinks(
  host: CaptureHost,
  owner: string,
  bundle: ProtocolBundle,
  pathName: string,
  schema: unknown,
  data: Record<string, unknown>,
  context: JobExecutionContext,
  batchSiblings?: readonly Record<string, unknown>[],
): Promise<Array<{ path: string; message: string }>> {
  const refs = extractTypedRefs(schema);
  if (!refs.length) return [];
  const issues: Array<{ path: string; message: string }> = [];
  const descriptors = new Map(captureDescriptors(bundle).map(d => [d.path, d]));
  const liveByType = new Map<string, BackgroundDataRecord[]>();
  const loadTarget = async (targetType: string): Promise<BackgroundDataRecord[]> => {
    let rows = liveByType.get(targetType);
    if (!rows) {
      rows = await host.records(owner, bundle.definition.module, targetType, context);
      liveByType.set(targetType, rows);
    }
    return rows;
  };

  const matchedTargetByField = new Map<string, { ref: TypedRef; record: BackgroundDataRecord }>();

  for (const ref of refs) {
    const values = readTypedRefValues(data, ref);
    if (!values.length) continue;

    const liveTargets = await loadTarget(ref.targetType);
    const selfIdValue =
      ref.targetType === pathName && typeof data[ref.targetField] === 'string'
        ? String(data[ref.targetField]).trim()
        : undefined;

    for (const val of values) {
      if (selfIdValue && val === selfIdValue) {
        issues.push({ path: `/${ref.field}`, message: `Field ${ref.field} cannot reference the record itself.` });
        continue;
      }
      const matched = liveTargets.find(
        r => typeof r.data[ref.targetField] === 'string' && String(r.data[ref.targetField]).trim() === val,
      );
      const matchedSibling =
        !matched && ref.targetType === pathName && batchSiblings?.length
          ? batchSiblings.find(
              sib =>
                sib !== data && typeof sib[ref.targetField] === 'string' && String(sib[ref.targetField]).trim() === val,
            )
          : undefined;
      if (!matched && !matchedSibling) {
        issues.push({
          path: `/${ref.field}`,
          message: `Referenced ${ref.targetType}.${ref.targetField} does not exist in your collection.`,
        });
      } else if (!ref.array && matched) {
        matchedTargetByField.set(ref.field, { ref, record: matched });
      }
    }
  }

  // Cross-parent consistency: if record cites both target B (e.g. artifact) and target A (e.g. release),
  // and target B's schema itself links to target A, verify target B belongs to the same target A!
  for (const { ref: refB, record: targetRecB } of matchedTargetByField.values()) {
    const descB = descriptors.get(refB.targetType);
    const bRefs = extractTypedRefs(descB?.schema);
    for (const bRef of bRefs) {
      if (bRef.array) continue;
      const matchingA = [...matchedTargetByField.values()].find(
        entry => entry.ref.targetType === bRef.targetType && entry.ref.targetField === bRef.targetField,
      );
      if (!matchingA) continue;
      const expectedAVal =
        typeof data[matchingA.ref.field] === 'string' ? String(data[matchingA.ref.field]).trim() : '';
      const actualBParentVal =
        typeof targetRecB.data[bRef.field] === 'string' ? String(targetRecB.data[bRef.field]).trim() : '';
      if (expectedAVal && actualBParentVal && actualBParentVal !== expectedAVal) {
        issues.push({
          path: `/${refB.field}`,
          message: `Selected ${refB.targetType} belongs to a different ${bRef.targetType}.`,
        });
      }
    }
  }

  return issues;
}

/**
 * Public pre-check for compiled `$comment: "briand-ref:<targetType>.<targetField>"` links
 * and owner-local horizontal Enbox `RecordReference` links (used by chat `records_save`
 * before staging reviews so broken links return straight to the model instead of reaching the owner).
 */
export async function validateRecordLinks(
  host: CaptureHost,
  owner: string,
  bundle: ProtocolBundle,
  pathName: string,
  schema: unknown,
  data: Record<string, unknown>,
  context: JobExecutionContext,
  batchSiblings?: readonly Record<string, unknown>[],
  authorizedModules?: readonly string[],
): Promise<Array<{ path: string; message: string }>> {
  const issues: Array<{ path: string; message: string }> = [];
  if (!authorizedModules || authorizedModules.includes(bundle.definition.module)) {
    issues.push(...(await validateTypedLinks(host, owner, bundle, pathName, schema, data, context, batchSiblings)));
  }
  if (authorizedModules?.length) {
    issues.push(...(await validateRecordReferences(host, owner, data, authorizedModules, context)));
  }
  return issues;
}

async function loadParentChainRows(
  host: CaptureHost,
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

/**
 * Resolves all live parent records for a nested path (including multi-level ancestor chains
 * such as `belongings/item` -> `devices/item/device` -> `devices/item/device/configuration`).
 * Enforces BOTH worker module access and connector requester scope on every ancestor module,
 * and reports `truncated: true` if traversal was capped so callers never infer uniqueness from a partial list.
 */
export async function resolveParentChain(
  host: CaptureHost,
  owner: string,
  bundle: ProtocolBundle,
  childPath: string,
  directory: DirectoryModule[],
  accessModules: readonly string[] | undefined,
  context: JobExecutionContext,
  cache?: ParentChainCache,
): Promise<{
  chain: Array<{ module: string; path: string }>;
  missingModules: string[];
  missingConnectorModules: string[];
  connectorName?: string;
  rows: Array<{ record: BackgroundDataRecord; trail: string[] }> | undefined;
  truncated: boolean;
}> {
  const chain = ancestorChain(bundle, childPath, directory);
  if (!chain.length) return { chain, missingModules: [], missingConnectorModules: [], rows: [], truncated: false };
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
        const req = extractPermissionRequest(error);
        if (!req) throw error;
        missingConnectorModules.push(mod);
        if (typeof req.connectorName === 'string') connectorName = req.connectorName;
      }
    }
  }
  const missingModules = [...new Set([...missingWorkerModules, ...missingConnectorModules])];
  if (missingModules.length) {
    return { chain, missingModules, missingConnectorModules, connectorName, rows: undefined, truncated: false };
  }
  const cacheKey = chain.map(step => `${step.module} ${step.path}`).join(' -> ');
  const promise = cache?.get(cacheKey) ?? loadParentChainRows(host, owner, chain, context);
  if (cache && !cache.has(cacheKey)) cache.set(cacheKey, promise);
  const loaded = await promise;
  return {
    chain,
    missingModules: [],
    missingConnectorModules: [],
    connectorName,
    rows: loaded?.rows,
    truncated: loaded?.truncated ?? false,
  };
}
