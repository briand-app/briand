import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { exampleRows, getCatalogSchemaContext } from './catalog-examples.js';
import { demoCid, shiftIsoCalendarString, SYNTHETIC_CID_PATTERN, utcDateString } from './dates.js';
import {
  extractSchemaRefs,
  inspectRecordRefSchema,
  INTRA_MODULE_REF_ALIASES,
  RECORD_REF_FIELD_TO_MODULE_IDS,
  type FixtureLinkRef,
  type RecordRefSchemaInfo,
} from './refs.js';
import { fixtureValue } from './synth.js';

interface EmittedFixtureRow {
  id: string;
  contextId: string;
  parentContextId?: string;
  data: Record<string, unknown>;
  dataCid: string;
  createdAt: string;
  updatedAt: string;
}

export function generateAppFixtures(
  input: Pick<AppBuildPackage, 'manifest' | 'modules'>,
  anchorMs = Date.now(),
): Record<string, unknown[]> {
  const selected = input.modules.flatMap(module =>
    module.paths
      .filter(path =>
        input.manifest.bindings.some(
          binding => binding.module === module.definition.module && binding.paths.includes(path.path),
        ),
      )
      .map(path => ({ module, path, key: `${module.definition.module}#${path.path}` })),
  );
  const byKey = new Map(selected.map(item => [item.key, item]));
  const refsByKey = new Map(
    selected.map(item => [
      item.key,
      extractSchemaRefs(item.path.schemaUri ? item.module.schemas[item.path.schemaUri] : undefined),
    ]),
  );

  // Sort topologically within each module so referenced target types are generated before referencing types.
  const ordered: typeof selected = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (item: (typeof selected)[number]) => {
    if (visited.has(item.key) || visiting.has(item.key)) return;
    visiting.add(item.key);
    const refs = refsByKey.get(item.key);
    if (refs) {
      for (const ref of refs.values()) {
        if (ref.targetType === item.path.path) continue;
        const dep = byKey.get(`${item.module.definition.module}#${ref.targetType}`);
        if (dep) visit(dep);
      }
    }
    visiting.delete(item.key);
    visited.add(item.key);
    ordered.push(item);
  };
  for (const item of selected) visit(item);

  function lineageKeys(key: string): string[] {
    const keys: string[] = [];
    const seen = new Set<string>();
    let item = byKey.get(key);
    while (item && !seen.has(item.key)) {
      seen.add(item.key);
      keys.unshift(item.key);
      if (!item.path.parentPath) return keys;
      item = byKey.get(`${item.path.parentModule ?? item.module.definition.module}#${item.path.parentPath}`);
    }
    return [];
  }

  const generatedFieldValues = new Map<string, unknown[]>();
  const rowsByKey = new Map<string, EmittedFixtureRow[]>();

  // Pass 1: synthesize all rows with real base32lower CIDv1 IDs, hierarchical contextIds, and dataCids.
  for (const { module, path, key } of ordered) {
    const ancestorKeys = lineageKeys(key);
    if (!ancestorKeys.length) {
      rowsByKey.set(key, []);
      continue;
    }
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    const refs = refsByKey.get(key) ?? new Map<string, FixtureLinkRef>();
    const examples = exampleRows(module, path.path, path.schemaUri, anchorMs);
    const schemaProps = isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined;
    const titleProp = schemaProps && isRecord(schemaProps.title) ? schemaProps.title : undefined;
    const safeTitleOverride = Boolean(
      titleProp && titleProp.type === 'string' && !titleProp.enum && !titleProp.pattern,
    );
    const generatedRows: EmittedFixtureRow[] = [];

    for (let i = 0; i < 3; i++) {
      const parts = ancestorKeys.map(ancestorKey => demoCid(`${ancestorKey}#row-${i + 1}`));
      const synthetic = examples
        ? undefined
        : fixtureValue(
            schema,
            'value',
            0,
            i,
            {
              moduleUri: module.definition.module,
              currentPath: path.path,
              refs,
              generatedValues: generatedFieldValues,
            },
            schema,
            module.schemas,
            anchorMs,
          );
      const data: Record<string, unknown> =
        examples?.[i] ??
        (isRecord(synthetic)
          ? {
              ...synthetic,
              ...('symbol' in synthetic ? { symbol: `DEMO${i + 1}` } : {}),
              ...(safeTitleOverride && 'title' in synthetic ? { title: `Sample item ${i + 1}` } : {}),
            }
          : {});
      for (const [fieldName, fieldVal] of Object.entries(data)) {
        if (typeof fieldVal === 'string' || typeof fieldVal === 'number') {
          const valKey = `${module.definition.module}#${path.path}.${fieldName}`;
          const list = generatedFieldValues.get(valKey) ?? [];
          list.push(fieldVal);
          generatedFieldValues.set(valKey, list);
        }
      }
      const createdBase = `${utcDateString(0, anchorMs)}T10:00:00Z`;
      generatedRows.push({
        id: parts.at(-1)!,
        contextId: parts.join('/'),
        ...(parts.length > 1 ? { parentContextId: parts.slice(0, -1).join('/') } : {}),
        data,
        dataCid: demoCid(`${key}#data-${i + 1}#${canonicalJson(data)}`),
        createdAt: shiftIsoCalendarString(createdBase, i) ?? createdBase,
        updatedAt: shiftIsoCalendarString(createdBase, i) ?? createdBase,
      });
    }
    rowsByKey.set(key, generatedRows);
  }

  // Pass 2: connect intra-module and cross-module RecordReference / record-ref fields across co-selected modules.
  const populatedItems = ordered.filter(item => (rowsByKey.get(item.key)?.length ?? 0) > 0);
  const pickBestPathForModule = (moduleUri: string, preferredPath?: string) => {
    const candidates = populatedItems.filter(item => item.module.definition.module === moduleUri);
    if (!candidates.length) return undefined;
    if (preferredPath) {
      const exact = candidates.find(item => item.path.path === preferredPath);
      if (exact) return exact;
    }
    return candidates.find(item => !item.path.parentPath) ?? candidates[0];
  };
  const pickByModuleId = (moduleId: string) => {
    const candidates = populatedItems.filter(item => item.module.id === moduleId);
    if (!candidates.length) return undefined;
    return candidates.find(item => !item.path.parentPath) ?? candidates[0];
  };
  const resolveRefTarget = (
    sourceItem: (typeof selected)[number],
    fieldName: string,
    refInfo: RecordRefSchemaInfo,
    existingRef?: unknown,
  ): (typeof selected)[number] | undefined => {
    const existingObj = Array.isArray(existingRef) ? existingRef[0] : existingRef;
    const existingUri =
      isRecord(existingObj) && typeof existingObj.moduleUri === 'string' ? existingObj.moduleUri : undefined;
    const existingPath =
      isRecord(existingObj) && typeof existingObj.modulePath === 'string' ? existingObj.modulePath : undefined;

    if (refInfo.targetModuleConst) {
      return pickBestPathForModule(refInfo.targetModuleConst, existingPath);
    }
    if (existingUri) {
      const matched = pickBestPathForModule(existingUri, existingPath);
      if (matched) return matched;
    }

    const sameMod = populatedItems.filter(
      item => item.module.definition.module === sourceItem.module.definition.module,
    );
    const intraNames = [fieldName, fieldName.replace(/s$/, ''), ...(INTRA_MODULE_REF_ALIASES[fieldName] ?? [])];
    for (const candidateName of intraNames) {
      const match = sameMod.find(
        item => item.path.path === candidateName || item.path.path.split('/').at(-1) === candidateName,
      );
      if (match) return match;
    }

    const moduleIds = RECORD_REF_FIELD_TO_MODULE_IDS[fieldName];
    if (moduleIds) {
      for (const candidateModId of moduleIds) {
        if (candidateModId === sourceItem.module.id) continue;
        const found = pickByModuleId(candidateModId);
        if (found) return found;
      }
    }
    return undefined;
  };

  for (const item of populatedItems) {
    const { module, path, key } = item;
    const rows = rowsByKey.get(key);
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    if (!rows?.length || !isRecord(schema) || !isRecord(schema.properties)) continue;
    const requiredSet = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
    const validateCatalog = getCatalogSchemaContext(module, path.schemaUri)?.validate;

    const refFields: Array<{ fieldName: string; info: RecordRefSchemaInfo; required: boolean }> = [];
    for (const [fieldName, propSchema] of Object.entries(schema.properties)) {
      const info = inspectRecordRefSchema(propSchema, schema, module.schemas);
      if (info) refFields.push({ fieldName, info, required: requiredSet.has(fieldName) });
    }
    if (!refFields.length) continue;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      let changed = false;
      for (const { fieldName, info, required } of refFields) {
        const hasField = Object.hasOwn(row.data, fieldName);
        const target = resolveRefTarget(item, fieldName, info, hasField ? row.data[fieldName] : undefined);
        if (target) {
          const isCrossModule = target.module.definition.module !== module.definition.module;
          if (!hasField && !isCrossModule) continue;
          const targetRows = rowsByKey.get(target.key)!;
          const targetRow =
            target.key === key ? targetRows[(i + 1) % targetRows.length]! : targetRows[i % targetRows.length]!;
          const refObj: Record<string, string> = { recordId: targetRow.id };
          if (info.allowModuleUri) refObj.moduleUri = target.module.definition.module;
          if (info.allowModulePath) refObj.modulePath = target.path.path;
          if (info.allowContextId) refObj.contextId = targetRow.contextId;
          const nextVal = info.isArray ? [refObj] : refObj;
          if (!hasField && validateCatalog) {
            const candidate = { ...row.data, [fieldName]: nextVal };
            if (!validateCatalog(candidate)) continue;
          }
          row.data[fieldName] = nextVal;
          changed = true;
        } else if (hasField) {
          if (!required) {
            delete row.data[fieldName];
            changed = true;
          } else {
            const patchCid = (entry: unknown, idx: number): unknown => {
              if (!isRecord(entry) || typeof entry.recordId !== 'string') return entry;
              if (SYNTHETIC_CID_PATTERN.test(entry.recordId)) return entry;
              changed = true;
              return { ...entry, recordId: demoCid(`${key}:${fieldName}:${i + 1}:${idx}`) };
            };
            row.data[fieldName] = Array.isArray(row.data[fieldName])
              ? row.data[fieldName].map((entry: unknown, idx: number) => patchCid(entry, idx))
              : patchCid(row.data[fieldName], 0);
          }
        }
      }
      if (changed) {
        row.dataCid = demoCid(`${key}#data-${i + 1}#${canonicalJson(row.data)}`);
      }
    }
  }

  return Object.fromEntries(selected.map(({ key }) => [key, rowsByKey.get(key) ?? []]));
}
