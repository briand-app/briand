import { createHash } from 'node:crypto';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { detectCredentialLeak } from '@briand/shared/memory';
import { captureDescriptors } from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord, type ProtocolBundle, validRecordParent } from '@briand/shared/record-schema';
import { BackgroundJobError } from '../../background-jobs.js';
import { type CaptureInput, MAX_CAPTURE_BATCH_RECORDS, MAX_CAPTURE_CANDIDATES } from '../../capture/index.js';
import { completeDateTimes, knownTimeZone } from '../../record-repair.js';
import { watchlistCandidates } from '../../record-requests.js';
import { validateImportedSchema } from '../../schema-validation.js';
import { schemaProblems } from '../presentation.js';
import { presentJobOutcome } from '../server/jobs.js';
import { directoryBundles, directoryModule } from '../server/profile.js';
import { type McpServerContext, type McpToolHandler, MemoryMcpError, parentContext } from '../server/types.js';
import {
  assertNotNotebookCollaborativeEdit,
  type CaptureDescriptor,
  type ParentInput,
  parseRecordRequestRows,
  type RecordRequestRow,
  type ValidatedFileAttachments,
  validateRowFileAttachments,
  verifyExpectedRecordVersion,
} from './record-prepare-validation.js';

type CaptureCandidate = NonNullable<CaptureInput['candidates']>[number];

interface CandidateBuildBase {
  row: RecordRequestRow;
  bundle: ProtocolBundle;
  target: CaptureDescriptor;
  prefix: string;
  attachments: ValidatedFileAttachments;
  sourceText: string;
  timeZone?: string;
  confidence: number;
  ambiguous: boolean;
  problems: string[];
  candidates: CaptureCandidate[];
}

function tryReplayRecordPrepareJob(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  rows: RecordRequestRow[],
  args: Record<string, unknown>,
  mcpRequestDigest: string,
): Record<string, unknown> | undefined {
  // Plan 15: Replay of a settled idempotency key returns its prior job and receipt even after the record changed.
  if (typeof args.idempotencyKey !== 'string' || !args.idempotencyKey.trim()) return undefined;
  const explicitBgKey = `capture.records:${ctx.backgroundKey(entry, args.idempotencyKey.trim())}`;
  const existingJob = ctx.options.background!.coordinator.jobs.findByIdempotencyKey(entry.ownerDid, explicitBgKey);
  if (!existingJob) return undefined;
  if (
    existingJob.kind !== 'capture.records' ||
    existingJob.origin?.channel !== 'mcp' ||
    existingJob.origin.actorId !== entry.spiffeId ||
    (ctx.originLineage(existingJob.origin) !== undefined &&
      ctx.originLineage(existingJob.origin) !== ctx.lineage(entry))
  ) {
    throw new BackgroundJobError('This request key was already used for different work.', 'JOB_KEY_CONFLICT', 409);
  }
  const existingInput = ctx.options.background!.coordinator.jobs.input(entry.ownerDid, existingJob.id);
  if (!isRecord(existingInput) || existingInput.mcpRequestDigest !== mcpRequestDigest) return undefined;
  const singleRow = new Set(rows.map(r => r.protocol)).size === 1;
  const existingCands = Array.isArray(existingInput.candidates) ? existingInput.candidates : [];
  const firstCand = isRecord(existingCands[0]) ? existingCands[0] : undefined;
  return {
    ...presentJobOutcome(ctx, existingJob),
    ...(singleRow && typeof firstCand?.module === 'string' && typeof firstCand?.path === 'string'
      ? { protocol: firstCand.module, path: firstCand.path }
      : {}),
  };
}

async function buildUpdateCandidate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: CandidateBuildBase,
): Promise<void> {
  const {
    row,
    bundle,
    target,
    prefix,
    attachments,
    sourceText,
    timeZone,
    confidence,
    ambiguous,
    problems,
    candidates,
  } = params;
  const recordId = row.recordId!;
  const parentContextId = parentContext(target.path, row.parentContextId);
  const { existingLookup, verifiedExpectedDataCid } = await verifyExpectedRecordVersion(ctx, entry, {
    prefix,
    protocol: row.protocol,
    targetPath: target.path,
    recordId,
    parentContextId,
    expectedVersion: row.expectedVersion,
  });

  if (existingLookup.found && existingLookup.record) {
    const merged: Record<string, unknown> = { ...existingLookup.record.data };
    for (const field of row.removeFields ?? []) delete merged[field];
    Object.assign(merged, row.data);
    const completed = completeDateTimes(merged, target.schema, timeZone);
    const check = await validateImportedSchema(
      target.schema!,
      bundle.schemas,
      attachments.withValidationFileStubs(completed),
    );
    if (!check.valid) {
      problems.push(`${prefix}: ${schemaProblems(check.errors)}`);
      return;
    }
    candidates.push({
      operation: 'update',
      ...(row.removeFields?.length ? { replaceData: true } : {}),
      module: row.protocol,
      path: target.path,
      recordId,
      ...(verifiedExpectedDataCid ? { expectedDataCid: verifiedExpectedDataCid } : { requireReview: true }),
      ...(attachments.cleanFileRequests?.length
        ? { requireReview: true, fileRequests: attachments.cleanFileRequests }
        : {}),
      ...(attachments.verifiedFileLinks?.length ? { fileLinks: attachments.verifiedFileLinks } : {}),
      ...(parentContextId ? { parentContextId } : {}),
      data: row.removeFields?.length ? completed : completeDateTimes(row.data, target.schema, timeZone),
      excerpt: sourceText,
      confidence,
      ambiguous,
    });
    return;
  }
  if (!existingLookup.permissionMissing) {
    problems.push(`${prefix}: record "${recordId}" was not found. Call record_search to get the exact recordId.`);
    return;
  }
  if (row.removeFields?.length) {
    problems.push(`${prefix}: read the collection with record_search before removing fields with removeFields.`);
    return;
  }
  const completedPatch = completeDateTimes(row.data, target.schema, timeZone);
  const relaxedSchema = isRecord(target.schema) ? { ...target.schema, required: [] } : target.schema!;
  const check = await validateImportedSchema(
    relaxedSchema,
    bundle.schemas,
    attachments.withValidationFileStubs(completedPatch),
  );
  if (!check.valid) {
    problems.push(`${prefix}: ${schemaProblems(check.errors)}`);
    return;
  }
  candidates.push({
    operation: 'update',
    module: row.protocol,
    path: target.path,
    recordId,
    requireReview: true,
    ...(attachments.cleanFileRequests?.length ? { fileRequests: attachments.cleanFileRequests } : {}),
    ...(attachments.verifiedFileLinks?.length ? { fileLinks: attachments.verifiedFileLinks } : {}),
    ...(parentContextId ? { parentContextId } : {}),
    data: completedPatch,
    excerpt: sourceText,
    confidence,
    ambiguous,
  });
}

async function buildExplicitParentCandidate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: CandidateBuildBase & {
    parentInput: ParentInput;
    completedData: Record<string, unknown>;
    parentKeys: Map<string, string>;
  },
): Promise<void> {
  const {
    row,
    parentInput,
    bundle,
    target,
    prefix,
    attachments,
    completedData,
    sourceText,
    timeZone,
    confidence,
    ambiguous,
    parentKeys,
    problems,
    candidates,
  } = params;
  const expectedParent = appPathParent(bundle, target.path);
  if (!expectedParent) {
    problems.push(`${prefix}: this path is not nested and does not take a parent.`);
    return;
  }
  const parentModule = parentInput.protocol ?? expectedParent.module;
  if (parentModule !== expectedParent.module || parentInput.path !== expectedParent.path) {
    problems.push(`${prefix}: parent must be ${expectedParent.module} path "${expectedParent.path}".`);
    return;
  }
  const parentBundle =
    parentModule === bundle.definition.module ? bundle : await directoryModule(ctx, entry, parentModule);
  const parentTarget = captureDescriptors(parentBundle).find(item => item.path === expectedParent.path);
  if (!parentTarget?.schema) {
    problems.push(`${prefix}: parent path "${expectedParent.path}" cannot be created directly.`);
    return;
  }
  if (parentInput.parentContextId !== undefined) {
    if (!parentTarget.parentPath) {
      problems.push(`${prefix} parent (${parentTarget.path}): root parent path does not accept parentContextId.`);
      return;
    }
    if (!validRecordParent(parentTarget.path, parentInput.parentContextId)) {
      problems.push(`${prefix} parent (${parentTarget.path}): provide a valid grandparent parentContextId or omit it.`);
      return;
    }
  }
  const completedParent = completeDateTimes(parentInput.data, parentTarget.schema, timeZone);
  const parentCheck = await validateImportedSchema(parentTarget.schema, parentBundle.schemas, completedParent);
  if (!parentCheck.valid) {
    problems.push(
      `${prefix} parent (${parentBundle.label} ${parentTarget.path}): ${schemaProblems(parentCheck.errors)}`,
    );
    return;
  }
  const dedupParent = `${parentModule}\0${expectedParent.path}\0${parentInput.parentContextId ?? ''}\0${canonicalJson(completedParent)}`;
  let rootKey = parentKeys.get(dedupParent);
  if (!rootKey) {
    rootKey = `parent:${parentKeys.size}`;
    parentKeys.set(dedupParent, rootKey);
    candidates.push({
      key: rootKey,
      module: parentModule,
      path: expectedParent.path,
      ...(parentInput.parentContextId ? { parentContextId: parentInput.parentContextId } : {}),
      data: completedParent,
      excerpt: sourceText,
      confidence,
      ambiguous,
    });
  }
  candidates.push({
    module: row.protocol,
    path: target.path,
    parentKey: rootKey,
    ...(attachments.cleanFileRequests?.length
      ? { requireReview: true, fileRequests: attachments.cleanFileRequests }
      : {}),
    ...(attachments.verifiedFileLinks?.length ? { fileLinks: attachments.verifiedFileLinks } : {}),
    data: completedData,
    excerpt: sourceText,
    confidence,
    ambiguous,
  });
}

async function buildCreateCandidate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: CandidateBuildBase & { tickerList: boolean; parentKeys: Map<string, string> },
): Promise<void> {
  const {
    row,
    bundle,
    target,
    prefix,
    attachments,
    sourceText,
    timeZone,
    confidence,
    ambiguous,
    tickerList,
    problems,
    candidates,
  } = params;
  const completedData = completeDateTimes(row.data, target.schema, timeZone);
  const check = await validateImportedSchema(
    target.schema!,
    bundle.schemas,
    attachments.withValidationFileStubs(completedData),
  );
  if (!check.valid) problems.push(`${prefix}: ${schemaProblems(check.errors)}`);

  if (row.parent) {
    await buildExplicitParentCandidate(ctx, entry, { ...params, parentInput: row.parent, completedData });
    return;
  }

  const allowPlacementWithoutParent =
    row.parentContextId === undefined &&
    target.path.includes('/') &&
    target.path !== 'watchlist/stock' &&
    Boolean(appPathParent(bundle, target.path));
  const parentContextId =
    tickerList || allowPlacementWithoutParent ? undefined : parentContext(target.path, row.parentContextId);
  candidates.push({
    module: row.protocol,
    path: target.path,
    ...(parentContextId ? { parentContextId } : {}),
    ...(attachments.cleanFileRequests?.length
      ? { requireReview: true, fileRequests: attachments.cleanFileRequests }
      : {}),
    ...(attachments.verifiedFileLinks?.length ? { fileLinks: attachments.verifiedFileLinks } : {}),
    data: completedData,
    excerpt: sourceText,
    confidence,
    ambiguous,
  });
}

async function planRecordRowCandidate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: {
    row: RecordRequestRow;
    index: number;
    totalRows: number;
    sourceText: string;
    timeZone?: string;
    confidence: number;
    ambiguous: boolean;
    tickerList: boolean;
    parentKeys: Map<string, string>;
    problems: string[];
    candidates: CaptureCandidate[];
  },
): Promise<void> {
  const { row, index, totalRows, problems } = params;
  const bundle = await directoryModule(ctx, entry, row.protocol);
  const paths = captureDescriptors(bundle);
  if (!paths.length) {
    throw new MemoryMcpError(
      bundle.workflow || `${bundle.label} needs its own app; it cannot be saved from here.`,
      400,
      'SPECIALIZED_MODULE_REQUIRED',
    );
  }
  const target = paths.find(item => item.path === (row.path ?? paths[0].path));
  if (!target) {
    problems.push(
      `${bundle.label}: ${row.path} is not a supported save path; use ${paths.map(item => item.path).join(' or ')}.`,
    );
    return;
  }
  const prefix =
    totalRows > 1 ? `Record ${index + 1} (${bundle.label} ${target.path})` : `${bundle.label} ${target.path}`;
  assertNotNotebookCollaborativeEdit(row, target.path);
  const attachments = validateRowFileAttachments(ctx, entry, prefix, target.schema, row);
  if (row.operation === 'update' && row.recordId) {
    await buildUpdateCandidate(ctx, entry, { ...params, bundle, target, prefix, attachments });
  } else {
    await buildCreateCandidate(ctx, entry, { ...params, bundle, target, prefix, attachments });
  }
}

/**
 * Queues one capture job for a whole request. `items` may span collections (two bills and a
 * budget), create or update records, and atomically create nested parents. Each record is
 * checked against its schema first, so the model gets a precise, fixable error immediately.
 */
async function submitRecordRequest(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string | undefined,
  args: Record<string, unknown>,
  install: boolean,
  effectiveScopes?: readonly string[],
): Promise<Record<string, unknown>> {
  const sourceText = typeof args.sourceText === 'string' ? args.sourceText : '';
  const timeZone = knownTimeZone(args.timeZone);
  const rows = parseRecordRequestRows(ctx, entry, protocol, args, install, sourceText);
  const mcpRequestDigest = createHash('sha256')
    .update(canonicalJson({ rows, sourceText, ...(timeZone ? { timeZone } : {}) }))
    .digest('hex');
  const replayed = tryReplayRecordPrepareJob(ctx, entry, rows, args, mcpRequestDigest);
  if (replayed) return replayed;
  if (detectCredentialLeak(JSON.stringify(rows)).leaked || detectCredentialLeak(sourceText).leaked) {
    throw new MemoryMcpError('Authentication secrets cannot be saved in module records.', 400, 'CREDENTIAL_BLOCKED');
  }
  // A plain ticker list keeps chat's interpretation: it picks (or creates) the watchlist itself
  // and its defaults never overwrite a holding, so no parent is required from the model.
  const allCreatesWithoutParent = rows.every(
    row => row.operation === 'create' && !row.parent && row.protocol === rows[0].protocol,
  );
  const tickers = allCreatesWithoutParent
    ? watchlistCandidates(sourceText, typeof args.parentContextId === 'string' ? args.parentContextId : undefined)
    : undefined;
  const tickerList = Boolean(tickers?.length && tickers.every(row => row.module === rows[0].protocol));
  const problems: string[] = [];
  const candidates: CaptureCandidate[] = [];
  const parentKeys = new Map<string, string>();
  const confidence = typeof args.confidence === 'number' ? args.confidence : sourceText ? 0.95 : 0;
  const ambiguous = args.ambiguous === true || !sourceText;

  for (const [index, row] of rows.entries()) {
    await planRecordRowCandidate(ctx, entry, {
      row,
      index,
      totalRows: rows.length,
      sourceText,
      timeZone,
      confidence,
      ambiguous,
      tickerList,
      parentKeys,
      problems,
      candidates,
    });
  }
  if (problems.length) {
    throw new MemoryMcpError(
      `Nothing was saved. Fix these fields and call record_prepare again (protocol_list with module shows each field): ${problems.join(' ')}`,
      400,
      'INVALID_RECORD',
    );
  }
  if (candidates.length > MAX_CAPTURE_CANDIDATES) {
    throw new MemoryMcpError(`Send at most ${MAX_CAPTURE_CANDIDATES} total records (including created parents).`, 400);
  }
  await ctx.screenProposalSafety(JSON.stringify(rows));
  if (sourceText.trim()) await ctx.screenProposalSafety(sourceText);

  const planned = tickerList
    ? tickers!.map(row =>
        args.parentContextId === undefined
          ? row
          : { ...row, parentContextId: parentContext(row.path, args.parentContextId) },
      )
    : candidates;
  const key =
    typeof args.idempotencyKey === 'string' && args.idempotencyKey
      ? args.idempotencyKey
      : createHash('sha256').update(canonicalJson({ rows, sourceText })).digest('hex');
  const job = ctx.options.background!.submit(
    entry.ownerDid,
    'capture.records',
    {
      source: 'mcp',
      sourceId: key,
      actorId: entry.spiffeId,
      text: sourceText,
      mcpRequestDigest,
      ...(timeZone ? { timeZone } : {}),
      candidates: planned,
    },
    ctx.backgroundKey(entry, key),
    ctx.origin(entry, effectiveScopes),
  );
  const single = new Set(planned.map(row => row.module)).size === 1;
  return {
    ...presentJobOutcome(ctx, job),
    ...(single ? { protocol: planned[0].module, path: planned[0].path } : {}),
  };
}

async function stageLocalRecordDraft(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  input: { protocol: string; path: string; data: Record<string, unknown>; idempotencyKey: string },
  requireStore: boolean,
): Promise<{ draftId: string } | undefined> {
  const serialized = JSON.stringify(input.data);
  if (detectCredentialLeak(serialized).leaked) {
    throw new MemoryMcpError('Raw credentials cannot be staged in module records.', 400, 'CREDENTIAL_BLOCKED');
  }
  await ctx.screenProposalSafety(serialized);
  if (!ctx.options.store.stagePreparedRecord) {
    if (requireStore) throw new MemoryMcpError('This connector cannot stage a record.', 503);
    return undefined;
  }
  const payloadDigest = createHash('sha256')
    .update(canonicalJson({ protocol: input.protocol, path: input.path, data: input.data }))
    .digest('hex');
  return ctx.options.store.stagePreparedRecord({
    protocol: input.protocol,
    path: input.path,
    data: input.data,
    actorSpiffeId: entry.spiffeId,
    idempotencyKey: input.idempotencyKey,
    grantGeneration: ctx.lineage(entry),
    payloadDigest,
  });
}

export const handleRecordPrepare: McpToolHandler = async (ctx, call, args) => {
  const { entry, effectiveScopes } = call;
  if (ctx.options.background) {
    return submitRecordRequest(
      ctx,
      entry,
      typeof args.protocol === 'string' && args.protocol
        ? ctx.resolveModuleProtocolUri(args.protocol, entry)
        : undefined,
      args,
      false,
      effectiveScopes,
    );
  }
  const protocol = ctx.resolveModuleProtocolUri(String(args.protocol || ''), entry);
  const path = String(args.path || '').trim();
  const idempotencyKey = String(args.idempotencyKey || '').trim();
  const data =
    args.data && typeof args.data === 'object' && !Array.isArray(args.data)
      ? (args.data as Record<string, unknown>)
      : undefined;
  if (!data || !idempotencyKey) {
    throw new MemoryMcpError('Provide data object and idempotencyKey.', 400);
  }
  const listedBundle = (await directoryBundles(ctx, entry)).find(bundle => bundle.definition.module === protocol);
  if (listedBundle && !captureDescriptors(listedBundle).some(item => item.path === path)) {
    throw new MemoryMcpError(
      listedBundle.workflow || 'Choose an allowed capture path.',
      400,
      'SPECIALIZED_MODULE_REQUIRED',
    );
  }
  if (!listedBundle) ctx.assertProtocolAllowed(entry, protocol);
  const staged = (await stageLocalRecordDraft(ctx, entry, { protocol, path, data, idempotencyKey }, true))!;
  const approvalUrl = `${ctx.options.siteOrigin ?? 'https://briand.app'}/?approveDraft=${encodeURIComponent(staged.draftId)}`;
  return {
    status: 'draft-prepared',
    committed: false,
    draftId: staged.draftId,
    protocol,
    path,
    installState: 'unknown',
    approvalUrl,
    nextStep: 'Open the prepared request to review and save it.',
  };
};

async function installModuleBackground(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
  effectiveScopes?: readonly string[],
): Promise<Record<string, unknown>> {
  const protocol = ctx.resolveModuleProtocolUri(String(args.protocol || ''), entry);
  if (Array.isArray(args.records) && args.records.length) {
    return submitRecordRequest(ctx, entry, protocol, args, true, effectiveScopes);
  }
  const bundle = await directoryModule(ctx, entry, protocol);
  if (!captureDescriptors(bundle).length) {
    return { status: 'specialized_workflow', protocol, workflow: bundle.workflow };
  }
  const access = args.access ?? 'read';
  if (access !== 'read' && access !== 'write') throw new MemoryMcpError('Choose read or write access.', 400);
  const key = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
  if (!key || key.length > 240) {
    throw new MemoryMcpError('Provide a stable idempotencyKey for module_install.', 400);
  }
  const job = ctx.options.background!.submit(
    entry.ownerDid,
    'module.access',
    { module: protocol, access },
    ctx.backgroundKey(entry, key),
    ctx.origin(entry, effectiveScopes),
  );
  return presentJobOutcome(ctx, job);
}

async function installModuleLocal(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const uri = ctx.resolveModuleProtocolUri(String(args.protocol ?? ''), entry);
  const bundle = await directoryModule(ctx, entry, uri);
  const paths = captureDescriptors(bundle).map(path => path.path);
  if (!paths.length) return { status: 'specialized_workflow', protocol: uri, workflow: bundle.workflow };
  const resolvedUri = bundle.definition.module;
  const stagedDraftIds: string[] = [];
  const rawRecords = Array.isArray(args.records) ? args.records.slice(0, MAX_CAPTURE_BATCH_RECORDS) : [];
  const rawKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
  if (!rawRecords.length && (!rawKey || rawKey.length > 240)) {
    throw new MemoryMcpError('Provide a stable idempotencyKey for module_install.', 400);
  }
  const baseKey =
    rawKey || `mod-install-${createHash('sha256').update(`${resolvedUri}:${ctx.now()}`).digest('hex').slice(0, 12)}`;
  const defaultPath = paths[0];

  for (let idx = 0; idx < rawRecords.length; idx++) {
    const item = rawRecords[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const itemObj = item as Record<string, unknown>;
    const recPath = typeof itemObj.path === 'string' && itemObj.path.trim() ? itemObj.path.trim() : defaultPath;
    if (!paths.includes(recPath)) throw new MemoryMcpError('Choose an allowed capture path.', 400);
    const recData =
      itemObj.data && typeof itemObj.data === 'object' && !Array.isArray(itemObj.data)
        ? (itemObj.data as Record<string, unknown>)
        : itemObj;
    const staged = await stageLocalRecordDraft(
      ctx,
      entry,
      { protocol: resolvedUri, path: recPath, data: recData, idempotencyKey: `${baseKey}-${idx}` },
      false,
    );
    if (staged) stagedDraftIds.push(staged.draftId);
  }

  const approvalUrl = stagedDraftIds.length
    ? `${ctx.options.siteOrigin ?? 'https://briand.app'}/?approveDraft=${encodeURIComponent(stagedDraftIds[0])}`
    : `${ctx.options.siteOrigin ?? 'https://briand.app'}/?view=data&module=${encodeURIComponent(resolvedUri)}`;
  return {
    status: 'wallet-approval-required',
    protocol: resolvedUri,
    label: bundle.label,
    paths,
    committed: false,
    stagedDraftCount: stagedDraftIds.length,
    stagedDraftIds,
    approvalUrl,
    nextStep: 'Open the wallet request to approve the module and access.',
  };
}

export const handleModuleInstall: McpToolHandler = async (ctx, call, args) => {
  const hasCompatRecords = args.records !== undefined;
  if (hasCompatRecords && (!Array.isArray(args.records) || args.records.length === 0)) {
    throw new MemoryMcpError('records must be a non-empty list when staging records through module_install.', 400);
  }
  if (hasCompatRecords && args.access !== undefined) {
    throw new MemoryMcpError(
      'Do not combine access with records in module_install; use record_prepare to stage records.',
      400,
    );
  }
  if (ctx.options.background) {
    return installModuleBackground(ctx, call.entry, args, call.effectiveScopes);
  }
  return installModuleLocal(ctx, call.entry, args);
};
