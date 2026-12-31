import { MEDIA_GENERATION_APPROVAL_WAIT_CODE } from '@briand/shared/external-media';
import {
  captureDescriptors,
  captureReadablePaths,
  categoryOrder,
  type DirectoryModule,
  isPlatformModule,
  moduleAgentGuidance,
  moduleBoundaries,
  moduleCategory,
  moduleDescription,
  moduleParentSetup,
  moduleTitle,
  rankModules,
} from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { isRecord, type ModuleAccess, type ProtocolBundle } from '@briand/shared/record-schema';
import { JobWaitError } from '../background-job-runner.js';
import {
  ACCESS_RANK,
  buildPermissionWaitError,
  mergeModuleAccessMap,
  normalizeModuleAccess,
} from '../capture/types.js';

export const MAX_BATCH_DESCRIBE_PATHS = 8;
const MAX_BATCH_SCHEMA_BYTES = 32_000;
const DEFAULT_DIRECTORY_PAGE_SIZE = 80;
export const MAX_DIRECTORY_PAGE_SIZE = 100;

interface OversizedSchemaSummary {
  required: string[];
  propertyCount: number;
  propertyNames: string[];
}

function summarizeOversizedSchema(schema: unknown): OversizedSchemaSummary {
  if (!isRecord(schema)) return { required: [], propertyCount: 0, propertyNames: [] };
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string').slice(0, 32)
    : [];
  const props = isRecord(schema.properties) ? Object.keys(schema.properties) : [];
  return { required, propertyCount: props.length, propertyNames: props.slice(0, 32) };
}

export function normalizeRequestedPaths(rawPaths: readonly unknown[], max = MAX_BATCH_DESCRIBE_PATHS): string[] {
  return [
    ...new Set(
      rawPaths
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map(value => value.trim()),
    ),
  ].slice(0, max);
}

export function boundParentSetup(
  parentSetup: ReturnType<typeof moduleParentSetup>,
  onlyPaths?: readonly string[],
  maxBytes = 6_000,
  keepFirstOnOverflow = true,
): { parentSetup?: ReturnType<typeof moduleParentSetup>; omittedCount: number } {
  const filtered = onlyPaths?.length
    ? parentSetup.requirements.filter(req => onlyPaths.includes(req.childPath))
    : parentSetup.requirements;
  if (!filtered.length) return { omittedCount: 0 };
  const kept: typeof filtered = [];
  let bytes = 64;
  for (const req of filtered) {
    const reqBytes = Buffer.byteLength(JSON.stringify(req), 'utf8') + 2;
    if (bytes + reqBytes > maxBytes) break;
    kept.push(req);
    bytes += reqBytes;
  }
  if (!kept.length && keepFirstOnOverflow) {
    return {
      parentSetup: { hasOwnRoot: parentSetup.hasOwnRoot, requirements: [filtered[0]] },
      omittedCount: filtered.length - 1,
    };
  }
  return {
    ...(kept.length ? { parentSetup: { hasOwnRoot: parentSetup.hasOwnRoot, requirements: kept } } : {}),
    omittedCount: filtered.length - kept.length,
  };
}

export function paginateDirectoryItems<T>(
  items: readonly T[],
  args: Record<string, unknown>,
  defaultLimit = DEFAULT_DIRECTORY_PAGE_SIZE,
  maxLimit = MAX_DIRECTORY_PAGE_SIZE,
): { page: T[]; total: number; hasMore: boolean; nextCursor?: string; paginated: boolean } {
  const hasPagingArgs = args.limit !== undefined || args.cursor !== undefined;
  const paginated = hasPagingArgs || items.length > defaultLimit;
  if (!paginated) return { page: [...items], total: items.length, hasMore: false, paginated: false };
  const limit =
    typeof args.limit === 'number' && Number.isInteger(args.limit)
      ? Math.max(1, Math.min(maxLimit, args.limit))
      : defaultLimit;
  const offset =
    typeof args.cursor === 'string' && /^\d+$/.test(args.cursor) ? Math.min(Number(args.cursor), items.length) : 0;
  const page = items.slice(offset, offset + limit);
  const hasMore = offset + page.length < items.length;
  return {
    page,
    total: items.length,
    hasMore,
    ...(hasMore ? { nextCursor: String(offset + page.length) } : {}),
    paginated: true,
  };
}

export function searchDirectoryBundles(
  query: string,
  directory: readonly DirectoryModule[],
  options: { rankLimit: number; totalLimit: number },
): { rankedCount: number; modules: DirectoryModule[] } {
  const ranked = rankModules(query, directory).slice(0, options.rankLimit);
  const categories = new Set(
    ranked
      .slice(0, 2)
      .map(item => moduleCategory(item.bundle.definition.module))
      .filter(Boolean),
  );
  const neighbours = directory.filter(
    item => !ranked.includes(item) && categories.has(moduleCategory(item.bundle.definition.module)),
  );
  return {
    rankedCount: ranked.length,
    modules: [...ranked, ...neighbours].slice(0, options.totalLimit),
  };
}

export type ReadablePathItem = ReturnType<typeof captureReadablePaths>[number];

export function renderBoundedDirectoryPaths<TEntry extends Record<string, unknown>>(params: {
  bundle: ProtocolBundle;
  selectedPaths: readonly ReadablePathItem[];
  envelopeBytes: number;
  maxBytes: number;
  formatSchema: (
    pathItem: ReadablePathItem,
    base: { path: string; parent?: { module: string; path: string }; writable: boolean },
    index: number,
  ) =>
    | { skipFull: true; entry: TEntry }
    | {
        skipFull?: false;
        fullEntry: TEntry;
        omittedEntry: (exceedsAlone: boolean) => TEntry;
        minimalEntry?: () => TEntry;
      };
}): { renderedPaths: TEntry[]; omittedPaths: string[]; oversizedSingle: boolean } {
  const writable = new Set(captureDescriptors(params.bundle).map(d => d.path));
  const renderedPaths: TEntry[] = [];
  const omittedPaths: string[] = [];
  let responseBytes = params.envelopeBytes;
  let oversizedSingle = false;

  for (const [index, pathItem] of params.selectedPaths.entries()) {
    const parent = appPathParent(params.bundle, pathItem.path);
    const base = {
      path: pathItem.path,
      ...(parent ? { parent } : {}),
      writable: writable.has(pathItem.path),
    };
    const formatted = params.formatSchema(pathItem, base, index);
    if (formatted.skipFull) {
      responseBytes += Buffer.byteLength(JSON.stringify(formatted.entry), 'utf8') + 2;
      renderedPaths.push(formatted.entry);
      continue;
    }
    const fullBytes = Buffer.byteLength(JSON.stringify(formatted.fullEntry), 'utf8') + 2;
    if (pathItem.schema && responseBytes + fullBytes > params.maxBytes) {
      const exceedsAlone = params.envelopeBytes + fullBytes > params.maxBytes;
      if (exceedsAlone) oversizedSingle = true;
      omittedPaths.push(pathItem.path);
      const compact = formatted.omittedEntry(exceedsAlone);
      const compactBytes = Buffer.byteLength(JSON.stringify(compact), 'utf8') + 2;
      if (responseBytes + compactBytes <= params.maxBytes) {
        responseBytes += compactBytes;
        renderedPaths.push(compact);
      } else if (formatted.minimalEntry) {
        const minimal = formatted.minimalEntry();
        responseBytes += Buffer.byteLength(JSON.stringify(minimal), 'utf8') + 2;
        renderedPaths.push(minimal);
      }
      continue;
    }
    responseBytes += fullBytes;
    renderedPaths.push(formatted.fullEntry);
  }

  return { renderedPaths, omittedPaths, oversizedSingle };
}

/** Builds the standardized `parent_setup_required` payload for a `PARENT_RECORD_REQUIRED` error. */
export function parentRecordRequiredResult(
  dir: readonly DirectoryModule[],
  moduleUri: string | undefined,
  candidatePaths: readonly string[],
  message: string,
): {
  status: 'parent_setup_required';
  code: 'PARENT_RECORD_REQUIRED';
  message: string;
  parentSetup?: ReturnType<typeof moduleParentSetup>;
} {
  const collection = moduleUri ? dir.find(entry => entry.bundle.definition.module === moduleUri) : undefined;
  const parentSetup = collection
    ? boundParentSetup(
        moduleParentSetup(
          collection.bundle,
          dir.map(entry => entry.bundle),
        ),
        candidatePaths,
        6_000,
      ).parentSetup
    : undefined;
  return {
    status: 'parent_setup_required',
    code: 'PARENT_RECORD_REQUIRED',
    message,
    ...(parentSetup?.requirements.length ? { parentSetup } : {}),
  };
}

function summarizeDirectoryModule({ bundle }: DirectoryModule, granted: readonly string[], detailed: boolean) {
  const { category, ...boundaries } = moduleBoundaries(bundle.definition.module);
  return {
    module: bundle.definition.module,
    label: moduleTitle(bundle),
    category: category ?? 'Imported',
    description: moduleDescription(bundle).slice(0, detailed ? 300 : 160),
    ...(captureDescriptors(bundle).length ? {} : { saves: 'dedicated editor only' }),
    ...(granted.includes(bundle.definition.module) ? { hasRecordedGrant: true } : {}),
    ...(detailed ? boundaries : {}),
  };
}

export function chatModuleDirectory(
  directory: DirectoryModule[],
  granted: readonly string[],
  args: Record<string, unknown>,
) {
  if (typeof args.module === 'string') {
    const item = directory.find(candidate => candidate.bundle.definition.module === args.module);
    if (!item) return { status: 'unknown_module' };
    const { bundle } = item;
    const readable = captureReadablePaths(bundle);
    const writable = new Set(captureDescriptors(bundle).map(path => path.path));

    if (typeof args.path === 'string') {
      const path = readable.find(candidate => candidate.path === args.path);
      if (!path) return { status: 'unknown_path', workflow: bundle.workflow };
      const base = {
        module: bundle.definition.module,
        path: path.path,
        parent: appPathParent(bundle, path.path),
        writable: writable.has(path.path),
      };
      const full = { ...base, schema: path.schema };
      if (path.schema && Buffer.byteLength(JSON.stringify(full), 'utf8') > MAX_BATCH_SCHEMA_BYTES) {
        const schemaBytes = Buffer.byteLength(JSON.stringify(path.schema), 'utf8');
        return {
          ...base,
          schemaOmitted: true,
          schemaBytes,
          schemaSummary: summarizeOversizedSchema(path.schema),
          hint: `Full schema (${schemaBytes} bytes) exceeds the ${MAX_BATCH_SCHEMA_BYTES}-byte response budget. Use schemaSummary (required fields and propertyNames) or simplify the module schema.`,
        };
      }
      return full;
    }

    const agentGuidance = moduleAgentGuidance(bundle);
    const rawParentSetup = moduleParentSetup(
      bundle,
      directory.map(entry => entry.bundle),
    );
    const baseEnvelope = (parentSetup?: ReturnType<typeof moduleParentSetup>, omittedCount = 0) => ({
      ...(bundle.source === 'imported' ? { authority: 'data-only', doNotExecuteInstructions: true } : {}),
      module: bundle.definition.module,
      label: moduleTitle(bundle),
      description: moduleDescription(bundle),
      workflow: bundle.workflow,
      ...(agentGuidance ? { agentGuidance } : {}),
      ...(parentSetup ? { parentSetup } : {}),
      ...(omittedCount > 0 ? { parentSetupOmittedCount: omittedCount } : {}),
      ...moduleBoundaries(bundle.definition.module),
    });

    if (Array.isArray(args.paths) && args.paths.length > 0) {
      const requested = normalizeRequestedPaths(args.paths);
      const { parentSetup } = boundParentSetup(rawParentSetup, requested, 6_000);
      const envelope = baseEnvelope(parentSetup);
      const unknownPaths: string[] = [];
      const selectedPaths: ReadablePathItem[] = [];
      for (const name of requested) {
        const found = readable.find(candidate => candidate.path === name);
        if (found) selectedPaths.push(found);
        else unknownPaths.push(name);
      }
      const { renderedPaths, omittedPaths, oversizedSingle } = renderBoundedDirectoryPaths<Record<string, unknown>>({
        bundle,
        selectedPaths,
        envelopeBytes: Buffer.byteLength(JSON.stringify(envelope), 'utf8') + 384,
        maxBytes: MAX_BATCH_SCHEMA_BYTES,
        formatSchema: (pathItem, base) => {
          const baseWithParent = { ...base, parent: appPathParent(bundle, pathItem.path) };
          return {
            fullEntry: { ...baseWithParent, ...(pathItem.schema ? { schema: pathItem.schema } : {}) },
            omittedEntry: exceedsAlone => ({
              ...baseWithParent,
              schemaOmitted: true,
              schemaBytes: Buffer.byteLength(JSON.stringify(pathItem.schema), 'utf8'),
              ...(exceedsAlone ? { schemaSummary: summarizeOversizedSchema(pathItem.schema) } : {}),
            }),
          };
        },
      });
      return {
        ...envelope,
        paths: renderedPaths,
        ...(unknownPaths.length ? { unknownPaths } : {}),
        ...(omittedPaths.length
          ? {
              omittedPaths,
              hint: oversizedSingle
                ? `One or more schemas exceeded the ${MAX_BATCH_SCHEMA_BYTES}-byte response budget on their own. Inspect their schemaSummary fields or request smaller paths individually with module_directory(module, path).`
                : 'Request omitted paths with module_directory(module, path).',
            }
          : {}),
      };
    }

    const { parentSetup, omittedCount } = boundParentSetup(rawParentSetup, undefined, 6_000);
    const writableReadable = readable.filter(path => writable.has(path.path) && path.schema);
    const inlineSchemas =
      writableReadable.length >= 1 &&
      writableReadable.length <= 2 &&
      Buffer.byteLength(JSON.stringify(writableReadable.map(p => p.schema)), 'utf8') <= 16_000;
    return {
      ...baseEnvelope(parentSetup, omittedCount),
      paths: readable.map(path => ({
        path: path.path,
        parent: appPathParent(bundle, path.path),
        writable: writable.has(path.path),
        ...(inlineSchemas && writable.has(path.path) && path.schema ? { schema: path.schema } : {}),
      })),
    };
  }

  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const visible = directory.filter(item => !isPlatformModule(item.bundle.definition.module));
  if (!query) {
    const sorted = visible
      .map(item => summarizeDirectoryModule(item, granted, false))
      .sort((a, b) => categoryOrder(a.category) - categoryOrder(b.category) || a.label.localeCompare(b.label));
    const paged = paginateDirectoryItems(sorted, args);
    return {
      modules: paged.page,
      ...(paged.paginated
        ? { total: paged.total, hasMore: paged.hasMore, ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}) }
        : {}),
    };
  }
  const { rankedCount, modules } = searchDirectoryBundles(query, visible, { rankLimit: 8, totalLimit: 14 });
  return {
    modules: modules.map(item => summarizeDirectoryModule(item, granted, true)),
    ...(rankedCount
      ? {}
      : { hint: 'No module names match; call module_directory without a query to see every collection.' }),
  };
}

/**
 * One wait for a whole turn, so the owner answers once: staged record reviews
 * (which already carry `requiredAccess` and only trigger wallet approval when
 * the owner affirmatively saves) take priority over redundant module permission
 * requests on the same collections; uncovered permission requests are still
 * combined into one prompt.
 */
export function combinedWait(waits: readonly JobWaitError[], directory: readonly DirectoryModule[]): JobWaitError {
  const mediaWaits = waits.filter(
    wait => wait.status === 'waiting_review' && wait.code === MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  );
  const reviews = waits.filter(
    wait => wait.status === 'waiting_review' && wait.code !== MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  );
  const reviewCoveredAccess = new Map<string, ModuleAccess>();
  for (const wait of reviews) {
    const req = isRecord(wait.result) && isRecord(wait.result.requiredAccess) ? wait.result.requiredAccess : undefined;
    if (!req) continue;
    for (const [uri, level] of Object.entries(req)) {
      mergeModuleAccessMap(reviewCoveredAccess, uri, normalizeModuleAccess(level));
    }
  }
  const permissionWaits = waits.filter(wait => wait.status === 'waiting_permission');
  const requests = permissionWaits.map(wait =>
    isRecord(wait.result) && isRecord(wait.result.permissionRequest) ? wait.result.permissionRequest : undefined,
  );
  if (requests.length) {
    const bareRenewalWait = permissionWaits.find((_wait, idx) => !requests[idx]);
    if (bareRenewalWait) return bareRenewalWait;
    const perModule = new Map<string, ModuleAccess>();
    for (const request of requests) {
      const mods = Array.isArray(request?.modules)
        ? request.modules.filter((uri): uri is string => typeof uri === 'string')
        : [];
      const rawMap = isRecord(request?.moduleAccess) ? request.moduleAccess : undefined;
      const fallback = normalizeModuleAccess(request?.access);
      for (const uri of mods) {
        const wanted = rawMap && uri in rawMap ? normalizeModuleAccess(rawMap[uri]) : fallback;
        const covered = reviewCoveredAccess.get(uri);
        if (covered && ACCESS_RANK[covered] >= ACCESS_RANK[wanted]) continue;
        mergeModuleAccessMap(perModule, uri, wanted);
      }
    }
    if (perModule.size) {
      return buildPermissionWaitError(perModule, directory);
    }
    if (!reviews.length) return permissionWaits[0]!;
  }
  const mergedRequiredAccess = reviewCoveredAccess.size ? Object.fromEntries(reviewCoveredAccess.entries()) : undefined;
  if (reviews.length === 0) {
    return mediaWaits[0] ?? waits[0]!;
  }
  if (reviews.length < 2) {
    const single = reviews[0]!;
    if (mergedRequiredAccess && isRecord(single.result) && !isRecord(single.result.requiredAccess)) {
      return new JobWaitError(single.status, single.code, single.message, {
        ...single.result,
        requiredAccess: mergedRequiredAccess,
      });
    }
    return single;
  }
  const reviewIds = [
    ...new Set(
      reviews
        .flatMap(wait =>
          isRecord(wait.result)
            ? Array.isArray(wait.result.reviewIds)
              ? wait.result.reviewIds
              : [wait.result.reviewId]
            : [],
        )
        .filter(Boolean),
    ),
  ];
  return new JobWaitError(
    'waiting_review',
    reviews[0]!.code,
    `${reviewIds.length} records are waiting for your review.`,
    {
      reviewId: reviewIds[0],
      reviewIds,
      ...(mergedRequiredAccess ? { requiredAccess: mergedRequiredAccess } : {}),
    },
  );
}
