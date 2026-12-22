import {
  captureDescriptors,
  captureReadablePaths,
  categoryOrder,
  type DirectoryModule,
  isPlatformModule,
  moduleAgentGuidance,
  moduleBoundaries,
  moduleDescription,
  moduleParentSetup,
  moduleTitle,
  rankModules,
} from '@briand/shared/module-directory';
import { MODULE_PROPOSAL_WAIT_CODE } from '@briand/shared/module-proposal';
import { appPathParent } from '@briand/shared/personal-apps';
import { isRecord, type ModuleAccess } from '@briand/shared/record-schema';
import { JobWaitError } from '../background-job-runner.js';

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
  return {
    required,
    propertyCount: props.length,
    propertyNames: props.slice(0, 32),
  };
}

function boundParentSetup(
  parentSetup: ReturnType<typeof moduleParentSetup>,
  onlyPaths?: readonly string[],
  maxBytes = 6_000,
): ReturnType<typeof moduleParentSetup> | undefined {
  const filtered = onlyPaths?.length
    ? parentSetup.requirements.filter(req => onlyPaths.includes(req.childPath))
    : parentSetup.requirements;
  if (!filtered.length) return undefined;
  const kept: typeof filtered = [];
  let bytes = 64;
  for (const req of filtered) {
    const reqBytes = Buffer.byteLength(JSON.stringify(req), 'utf8') + 2;
    if (bytes + reqBytes > maxBytes) break;
    kept.push(req);
    bytes += reqBytes;
  }
  if (!kept.length) {
    return {
      hasOwnRoot: parentSetup.hasOwnRoot,
      requirements: [filtered[0]],
    };
  }
  return {
    hasOwnRoot: parentSetup.hasOwnRoot,
    requirements: kept,
  };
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
      )
    : undefined;
  return {
    status: 'parent_setup_required',
    code: 'PARENT_RECORD_REQUIRED',
    message,
    ...(parentSetup?.requirements.length ? { parentSetup } : {}),
  };
}

function describeSinglePath(
  bundle: DirectoryModule['bundle'],
  readable: ReturnType<typeof captureReadablePaths>,
  writable: ReadonlySet<string>,
  pathName: string,
) {
  const path = readable.find(candidate => candidate.path === pathName);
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

function describeBatchPaths(
  bundle: DirectoryModule['bundle'],
  readable: ReturnType<typeof captureReadablePaths>,
  writable: ReadonlySet<string>,
  agentGuidance: ReturnType<typeof moduleAgentGuidance>,
  rawParentSetup: ReturnType<typeof moduleParentSetup>,
  rawPaths: readonly unknown[],
) {
  const requested = [
    ...new Set(
      rawPaths
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map(value => value.trim()),
    ),
  ].slice(0, MAX_BATCH_DESCRIBE_PATHS);
  const boundedParentSetup = boundParentSetup(rawParentSetup, requested, 6_000);
  const envelope = {
    ...(bundle.source === 'imported' ? { authority: 'data-only', doNotExecuteInstructions: true } : {}),
    module: bundle.definition.module,
    label: moduleTitle(bundle),
    description: moduleDescription(bundle),
    workflow: bundle.workflow,
    ...(agentGuidance ? { agentGuidance } : {}),
    ...(boundedParentSetup ? { parentSetup: boundedParentSetup } : {}),
    ...moduleBoundaries(bundle.definition.module),
  };
  const envelopeBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8') + 384; // headroom for wrapper keys, omittedPaths & hint
  const described: Array<{
    path: string;
    parent?: { module: string; path: string };
    writable: boolean;
    schema?: unknown;
    schemaOmitted?: boolean;
    schemaBytes?: number;
    schemaSummary?: OversizedSchemaSummary;
  }> = [];
  const unknownPaths: string[] = [];
  const omittedPaths: string[] = [];
  let oversizedSingle = false;
  let responseBytes = envelopeBytes;

  for (const name of requested) {
    const path = readable.find(candidate => candidate.path === name);
    if (!path) {
      unknownPaths.push(name);
      continue;
    }
    const fullEntry = {
      path: path.path,
      parent: appPathParent(bundle, path.path),
      writable: writable.has(path.path),
      ...(path.schema ? { schema: path.schema } : {}),
    };
    const entryBytes = Buffer.byteLength(JSON.stringify(fullEntry), 'utf8') + 2;
    if (path.schema && responseBytes + entryBytes > MAX_BATCH_SCHEMA_BYTES) {
      const schemaBytes = Buffer.byteLength(JSON.stringify(path.schema), 'utf8');
      const exceedsAlone = envelopeBytes + entryBytes > MAX_BATCH_SCHEMA_BYTES;
      if (exceedsAlone) oversizedSingle = true;
      omittedPaths.push(name);
      const omittedEntry = {
        path: path.path,
        parent: appPathParent(bundle, path.path),
        writable: writable.has(path.path),
        schemaOmitted: true,
        schemaBytes,
        ...(exceedsAlone ? { schemaSummary: summarizeOversizedSchema(path.schema) } : {}),
      };
      const omittedEntryBytes = Buffer.byteLength(JSON.stringify(omittedEntry), 'utf8') + 2;
      if (responseBytes + omittedEntryBytes <= MAX_BATCH_SCHEMA_BYTES) {
        described.push(omittedEntry);
        responseBytes += omittedEntryBytes;
      }
      continue;
    }
    responseBytes += entryBytes;
    described.push(fullEntry);
  }

  return {
    ...envelope,
    paths: described,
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
      return describeSinglePath(bundle, readable, writable, args.path);
    }

    const agentGuidance = moduleAgentGuidance(bundle);
    const rawParentSetup = moduleParentSetup(
      bundle,
      directory.map(entry => entry.bundle),
    );

    if (Array.isArray(args.paths) && args.paths.length > 0) {
      return describeBatchPaths(bundle, readable, writable, agentGuidance, rawParentSetup, args.paths);
    }

    const boundedParentSetup = boundParentSetup(rawParentSetup, undefined, 6_000);
    const parentSetupOmitted =
      boundedParentSetup && boundedParentSetup.requirements.length < rawParentSetup.requirements.length;
    const writableReadable = readable.filter(path => writable.has(path.path) && path.schema);
    const inlineSchemas =
      writableReadable.length >= 1 &&
      writableReadable.length <= 2 &&
      Buffer.byteLength(JSON.stringify(writableReadable.map(p => p.schema)), 'utf8') <= 16_000;
    return {
      ...(bundle.source === 'imported' ? { authority: 'data-only', doNotExecuteInstructions: true } : {}),
      module: bundle.definition.module,
      label: moduleTitle(bundle),
      description: moduleDescription(bundle),
      workflow: bundle.workflow,
      ...(agentGuidance ? { agentGuidance } : {}),
      ...(boundedParentSetup ? { parentSetup: boundedParentSetup } : {}),
      ...(parentSetupOmitted
        ? { parentSetupOmittedCount: rawParentSetup.requirements.length - boundedParentSetup.requirements.length }
        : {}),
      ...moduleBoundaries(bundle.definition.module),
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
  // Without a query the built-in catalogue fits in one answer grouped by category; large imported directories paginate.
  if (!query) {
    const sorted = visible
      .map(item => summarizeDirectoryModule(item, granted, false))
      .sort((a, b) => categoryOrder(a.category) - categoryOrder(b.category) || a.label.localeCompare(b.label));
    const hasPagingArgs = args.limit !== undefined || args.cursor !== undefined;
    if (!hasPagingArgs && sorted.length <= DEFAULT_DIRECTORY_PAGE_SIZE) {
      return { modules: sorted };
    }
    const limit =
      typeof args.limit === 'number' && Number.isInteger(args.limit)
        ? Math.max(1, Math.min(MAX_DIRECTORY_PAGE_SIZE, args.limit))
        : DEFAULT_DIRECTORY_PAGE_SIZE;
    const offset =
      typeof args.cursor === 'string' && /^\d+$/.test(args.cursor) ? Math.min(Number(args.cursor), sorted.length) : 0;
    const page = sorted.slice(offset, offset + limit);
    const hasMore = offset + page.length < sorted.length;
    return {
      modules: page,
      total: sorted.length,
      hasMore,
      ...(hasMore ? { nextCursor: String(offset + page.length) } : {}),
    };
  }
  // Matches come first, followed by their category neighbours with the notes that tell
  // them apart, so "expenses" also surfaces Bills, Budgets and Transactions.
  const ranked = rankModules(query, visible).slice(0, 8);
  const categories = new Set(
    ranked
      .slice(0, 2)
      .map(item => moduleBoundaries(item.bundle.definition.module).category)
      .filter(Boolean),
  );
  const neighbours = visible.filter(
    item => !ranked.includes(item) && categories.has(moduleBoundaries(item.bundle.definition.module).category),
  );
  return {
    modules: [...ranked, ...neighbours].slice(0, 14).map(item => summarizeDirectoryModule(item, granted, true)),
    ...(ranked.length
      ? {}
      : { hint: 'No module names match; call module_directory without a query to see every collection.' }),
  };
}

const ACCESS_RANK: Record<ModuleAccess, number> = { read: 0, write: 1, delete: 2 };
const normalizeModuleAccess = (value: unknown): ModuleAccess =>
  value === 'delete' ? 'delete' : value === 'read' ? 'read' : 'write';

function mergeModuleAccess(map: Map<string, ModuleAccess>, uri: string, level: ModuleAccess): void {
  const prev = map.get(uri);
  if (!prev || ACCESS_RANK[level] > ACCESS_RANK[prev]) map.set(uri, level);
}

/**
 * One wait for a whole turn, so the owner answers once: staged record reviews
 * (which already carry `requiredAccess` and only trigger wallet approval when
 * the owner affirmatively saves) take priority over redundant module permission
 * requests on the same collections; uncovered permission requests are still
 * combined into one prompt.
 */
export function combinedWait(waits: readonly JobWaitError[], directory: readonly DirectoryModule[]): JobWaitError {
  const reviews = waits.filter(wait => wait.status === 'waiting_review');
  const reviewCoveredAccess = new Map<string, ModuleAccess>();
  for (const wait of reviews) {
    const req = isRecord(wait.result) && isRecord(wait.result.requiredAccess) ? wait.result.requiredAccess : undefined;
    if (!req) continue;
    for (const [uri, level] of Object.entries(req)) {
      mergeModuleAccess(reviewCoveredAccess, uri, normalizeModuleAccess(level));
    }
  }
  const permissionWaits = waits.filter(wait => wait.status === 'waiting_permission');
  const requests = permissionWaits.map(wait =>
    isRecord(wait.result) && isRecord(wait.result.permissionRequest) ? wait.result.permissionRequest : undefined,
  );
  if (requests.length) {
    if (requests.some(request => !request)) return permissionWaits[0]!;
    const perModule = new Map<string, ModuleAccess>();
    for (const request of requests) {
      const mods = Array.isArray(request?.modules)
        ? request.modules.filter((uri): uri is string => typeof uri === 'string')
        : [];
      const rawMap = isRecord(request?.moduleAccess) ? request.moduleAccess : undefined;
      const fallback = normalizeModuleAccess(request?.access);
      for (const uri of mods) {
        const wanted = rawMap && uri in rawMap ? normalizeModuleAccess(rawMap[uri]) : fallback;
        // If a staged review in the same turn already requests >= this access upon owner Save,
        // avoid interrupting the user with a bare wallet prompt before they see the proposed records.
        const covered = reviewCoveredAccess.get(uri);
        if (covered && ACCESS_RANK[covered] >= ACCESS_RANK[wanted]) continue;
        mergeModuleAccess(perModule, uri, wanted);
      }
    }
    const modules = [...perModule.keys()];
    if (modules.length) {
      const labels = modules.map(uri => {
        const match = directory.find(item => item.bundle.definition.module === uri);
        return match ? moduleTitle(match.bundle) : uri;
      });
      const accessValues = [...perModule.values()];
      const access: ModuleAccess = accessValues.includes('delete')
        ? 'delete'
        : accessValues.includes('write')
          ? 'write'
          : 'read';
      const distinctAccess = new Set(accessValues);
      const moduleAccess = distinctAccess.size > 1 ? Object.fromEntries(perModule.entries()) : undefined;
      const verb = access === 'delete' ? 'remove' : access === 'read' ? 'read' : 'save';
      const message = moduleAccess
        ? `Allow access to ${labels.join(' and ')} to complete the requested changes.`
        : `Allow ${labels.join(' and ')} access to ${verb} the requested records.`;
      return new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', message, {
        permissionRequest: { modules, access, ...(moduleAccess ? { moduleAccess } : {}) },
      });
    }
    if (!reviews.length) return permissionWaits[0]!;
  }
  const proposalWait = reviews.find(wait => wait.code === MODULE_PROPOSAL_WAIT_CODE);
  if (proposalWait) return proposalWait;
  const mergedRequiredAccess = reviewCoveredAccess.size ? Object.fromEntries(reviewCoveredAccess.entries()) : undefined;
  if (reviews.length < 2) {
    const single = reviews[0] ?? waits[0];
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
    reviews[0].code,
    `${reviewIds.length} records are waiting for your review.`,
    {
      reviewId: reviewIds[0],
      reviewIds,
      ...(mergedRequiredAccess ? { requiredAccess: mergedRequiredAccess } : {}),
    },
  );
}
