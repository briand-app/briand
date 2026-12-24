import { createHash } from 'node:crypto';
import type { AttachmentRef } from '@briand/shared/attachments';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { captureDescriptors, type DirectoryModule } from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord, validRecordParent } from '@briand/shared/record-schema';
import { JobExecutionError, type JobWaitError } from '../../background-job-runner.js';
import {
  assertNoSecretData,
  type CaptureInput,
  findDeletableDescriptor,
  findWritableDescriptor,
  MAX_CAPTURE_BATCH_RECORDS,
  validateRecordReferences,
} from '../../capture/index.js';
import type { InferenceTool } from '../../inference.js';
import { completeDateTimes } from '../../record-repair.js';
import { validateImportedSchema } from '../../schema-validation.js';
import { parentRecordRequiredResult } from '../directory.js';
import { captureToolWait, type ChatTurnContext, defineChatTool } from '../types.js';

type CaptureDescriptor = ReturnType<typeof captureDescriptors>[number];
type ParentSaveInput = { module: string; path: string; data: Record<string, unknown>; parentContextId?: string };
type ToolResponse = { result: Record<string, unknown> };

const TARGET_PROPS = {
  module: { type: 'string' },
  path: { type: 'string' },
  parentContextId: { type: 'string', description: 'For nested records, the selected direct parent’s contextId.' },
} as const;

const fail = (status: string, message: string, extra?: Record<string, unknown>) => ({
  ok: false as const,
  response: { result: { status, message, ...extra } } as ToolResponse,
});

const hashSaveKey = (prefix: string, payload: unknown) =>
  createHash('sha256')
    .update(prefix ? `${prefix}:${canonicalJson(payload)}` : canonicalJson(payload))
    .digest('hex');

const assertBatchArray = (value: unknown, itemLabel: string, valid: (item: unknown) => boolean): unknown[] => {
  if (!Array.isArray(value) || !value.length || value.length > MAX_CAPTURE_BATCH_RECORDS || !value.every(valid)) {
    throw new JobExecutionError('INVALID_RECORDS', `Provide one to ${MAX_CAPTURE_BATCH_RECORDS} ${itemLabel}.`, false);
  }
  return value;
};

const settledCandidates = (state: ChatTurnContext['state'], moduleUri: string, pathName: string) =>
  Object.values(state.saves ?? {})
    .filter(
      save =>
        save.outcome && (save.outcome.result as { status?: string } | undefined)?.status !== 'parent_setup_required',
    )
    .flatMap(save => save.input.candidates ?? [])
    .filter(c => c.module === moduleUri && c.path === pathName);

const alreadySettledResult = (state: ChatTurnContext['state'], what: string): ToolResponse => ({
  result: {
    status: 'already_settled',
    message: `These ${what} were already settled earlier in this turn. Tell the user the outcome.`,
    records: Object.values(state.saves ?? {})
      .flatMap(save => (save.outcome?.result as { records?: unknown[] } | undefined)?.records ?? [])
      .slice(0, 100),
  },
});

async function resolveWritableTarget(
  ctx: ChatTurnContext,
  args: Record<string, unknown>,
  mode: 'save' | 'update' | 'delete',
) {
  const moduleUri = String(args.module);
  const pathName = String(args.path);
  const parentContextId =
    typeof args.parentContextId === 'string' && args.parentContextId ? args.parentContextId : undefined;
  if (mode === 'save') {
    if (args.parent !== undefined && args.parentContextId !== undefined)
      return fail('invalid_records', 'Provide either parentContextId or parent, not both.');
    if (args.parentContextId !== undefined && !validRecordParent(pathName, args.parentContextId))
      return fail(
        'parent_required',
        'Choose a valid existing parent record or supply parent: { path, data } to create one.',
      );
  } else if (!validRecordParent(pathName, parentContextId)) {
    return fail('parent_required', 'Select the parent record using module_records.');
  }
  const directoryList = await ctx.getDirectory();
  const collection = directoryList.find(entry => entry.bundle.definition.module === moduleUri);
  if (mode === 'save') {
    const descriptor = collection && captureDescriptors(collection.bundle).find(p => p.path === pathName);
    if (args.parent === undefined && args.parentContextId === undefined && pathName.includes('/')) {
      if (!collection || !appPathParent(collection.bundle, pathName))
        return fail(
          'parent_required',
          'Choose an existing parent record or supply parent: { path, data } to create one.',
        );
    }
    return {
      ok: true as const,
      moduleUri,
      pathName,
      parentContextId: args.parentContextId as string | undefined,
      directoryList,
      collection,
      descriptor,
    };
  }
  const descriptor =
    collection && (mode === 'update' ? findWritableDescriptor : findDeletableDescriptor)(collection.bundle, pathName);
  if (!collection || !descriptor) {
    return fail(
      'unsupported_path',
      `This collection path cannot be ${mode === 'update' ? 'updated' : 'deleted'} from chat.`,
    );
  }
  if (mode === 'update' && 'immutable' in descriptor && descriptor.immutable) {
    return fail(
      'immutable_path',
      `Records in ${collection.bundle.label} (${pathName}) are immutable and cannot be modified.`,
    );
  }
  return { ok: true as const, moduleUri, pathName, parentContextId, directoryList, collection, descriptor };
}

async function loadExistingRecordsById(
  ctx: ChatTurnContext,
  moduleUri: string,
  pathName: string,
  parentContextId: string | undefined,
  access: 'write' | 'delete',
  requiredIds: readonly string[],
) {
  const isWrite = access === 'write';
  try {
    await ctx.workspace.data(ctx.owner, { operation: 'check-access', module: moduleUri, access }, ctx.context);
  } catch (error) {
    const msg = isWrite
      ? 'Briand will apply these updates after wallet write approval.'
      : 'Briand needs delete permission in your wallet before continuing.';
    return { ok: false as const, response: captureToolWait(ctx, error, msg, { mutation: true }) };
  }
  const uniqueIds = [...new Set(requiredIds)];
  let fetched: Array<BackgroundDataRecord | undefined>;
  try {
    fetched = await Promise.all(
      uniqueIds.map(id =>
        ctx.workspace.capture.readRecordById(ctx.owner, moduleUri, pathName, id, ctx.context, parentContextId),
      ),
    );
  } catch (error) {
    const msg = isWrite
      ? 'Briand will resume reading and updating after wallet approval.'
      : 'Briand will continue deleting after wallet approval.';
    return { ok: false as const, response: captureToolWait(ctx, error, msg, { mutation: true }) };
  }
  const byId = new Map<string, BackgroundDataRecord>();
  const missingRecordIds: string[] = [];
  uniqueIds.forEach((id, i) => (fetched[i] ? byId.set(fetched[i]!.id, fetched[i]!) : missingRecordIds.push(id)));
  if (missingRecordIds.length) {
    return fail('record_not_found', 'Read the collection with module_records to get exact existing recordIds.', {
      missingRecordIds,
    });
  }
  return { ok: true as const, byId };
}

async function validateSchemaCorrection(
  ctx: ChatTurnContext,
  items: readonly { data: Record<string, unknown>; recordId?: string }[],
  schema: NonNullable<CaptureDescriptor['schema']>,
  schemas: DirectoryModule['bundle']['schemas'],
  mode: 'save' | 'update' | 'parent',
  extra?: Record<string, unknown>,
) {
  const isParent = mode === 'parent';
  const problems: Array<{ record: number; recordId?: string; problems: string[] }> = [];
  for (const [index, item] of items.entries()) {
    const check = await validateImportedSchema(schema, schemas, item.data);
    if (!check.valid) {
      problems.push({
        record: isParent ? 0 : index + 1,
        ...(item.recordId !== undefined ? { recordId: item.recordId } : {}),
        problems: [
          ...new Set(
            check.errors.map(
              err => `${err.instancePath || (isParent ? '(parent)' : '(record)')} ${err.message ?? err.keyword}`,
            ),
          ),
        ].slice(0, 6),
      });
    }
  }
  // Twice is enough to correct a format; after that the owner sees what there is and can fix it by hand.
  if (problems.length && ++ctx.correctionsAsked <= 2) {
    const example = !isParent ? (schema as { examples?: unknown[] }).examples?.[0] : undefined;
    const isSave = mode === 'save';
    return {
      hasProblems: true,
      response: {
        result: {
          status: 'invalid_records',
          [mode === 'update' ? 'updated' : 'saved']: 0,
          ...extra,
          message: isParent
            ? 'Nothing was saved. Correct the parent fields and call records_save again.'
            : isSave
              ? 'Nothing was saved and the user has been shown nothing. Correct the listed fields and call records_save again with every record. A date-time needs its UTC offset (2026-01-16T19:00:00-08:00); an all-day entry uses the date-only fields instead. Do not mention this correction to the user.'
              : 'Nothing was updated yet. Correct the listed fields and call records_update again.',
          problems: problems.slice(0, MAX_CAPTURE_BATCH_RECORDS),
          ...(example ? { example } : {}),
          ...(!isParent
            ? {
                userTimeZone:
                  ctx.input.timeZone ??
                  (isSave ? 'unknown: give each record a timeZone, or ask the user which zone they mean' : 'unknown'),
              }
            : {}),
        },
      } as ToolResponse,
    };
  }
  return { hasProblems: problems.length > 0, response: undefined };
}

async function preValidateBatch(
  ctx: ChatTurnContext,
  items: readonly { data: Record<string, unknown>; recordId?: string }[],
  schema: NonNullable<CaptureDescriptor['schema']>,
  schemas: DirectoryModule['bundle']['schemas'],
  mode: 'save' | 'update',
): Promise<ToolResponse | undefined> {
  const validation = await validateSchemaCorrection(ctx, items, schema, schemas, mode);
  if (validation.response) return validation.response;
  const authorizedNow = (await ctx.getAccessStatus()).modules ?? [];
  if (validation.hasProblems || !authorizedNow.length) return undefined;
  const linkProblems: Array<{ record: number; problems: string[] }> = [];
  for (const [index, item] of items.entries()) {
    const issues = await validateRecordReferences(
      ctx.workspace.capture,
      ctx.owner,
      item.data,
      authorizedNow,
      ctx.context,
    );
    if (issues.length) {
      linkProblems.push({ record: index + 1, problems: issues.map(i => `${i.path} ${i.message}`).slice(0, 6) });
    }
  }
  if (!linkProblems.length) return undefined;
  const verb = mode === 'save' ? 'saved' : 'updated';
  return {
    result: {
      status: 'invalid_records',
      code: 'CAPTURE_INVALID_REFERENCE',
      [verb]: 0,
      message: `Nothing was ${verb}. One or more referenced IDs do not exist in your authorized collections or belong to a different parent record. Verify existing IDs with module_records and correct the fields.`,
      problems: linkProblems.slice(0, MAX_CAPTURE_BATCH_RECORDS),
    },
  };
}

async function submitCandidates(
  ctx: ChatTurnContext,
  key: string,
  candidates: CaptureInput['candidates'],
  options: {
    requireReview?: boolean;
    waitMessage: string | ((wait: JobWaitError) => string);
    directoryList?: readonly DirectoryModule[];
    moduleUri?: string;
    pathName?: string;
  },
): Promise<{ result: unknown }> {
  try {
    return {
      result: (
        await ctx.saveRecords(key, candidates, {
          preVetted: ctx.inTurnPreVetted,
          ...(options.requireReview ? { requireReview: true } : {}),
        })
      ).result,
    };
  } catch (error) {
    if (
      error instanceof JobExecutionError &&
      error.code === 'PARENT_RECORD_REQUIRED' &&
      options.directoryList &&
      options.moduleUri &&
      options.pathName
    ) {
      return {
        result: parentRecordRequiredResult(options.directoryList, options.moduleUri, [options.pathName], error.message),
      };
    }
    if (error instanceof JobExecutionError && error.code === 'CAPTURE_INVALID_REFERENCE') {
      return { result: { status: 'invalid_records', code: 'CAPTURE_INVALID_REFERENCE', message: error.message } };
    }
    return captureToolWait(ctx, error, options.waitMessage, { fromSave: true });
  }
}

async function resolveSaveParent(
  ctx: ChatTurnContext,
  rawArg: unknown,
  childPath: string,
  directoryList: readonly DirectoryModule[],
  collection: DirectoryModule | undefined,
  descriptor: CaptureDescriptor | undefined,
) {
  if (
    !isRecord(rawArg) ||
    typeof rawArg.path !== 'string' ||
    !isRecord(rawArg.data) ||
    (rawArg.module !== undefined && typeof rawArg.module !== 'string') ||
    (rawArg.parentContextId !== undefined && typeof rawArg.parentContextId !== 'string')
  )
    return fail('invalid_records', 'Provide parent as { module?, path, data, parentContextId? }.');
  const raw = rawArg as ParentSaveInput;
  if (!collection || !descriptor)
    return fail(
      'invalid_records',
      'Choose a supported collection and record path from module_directory before calling records_save.',
    );
  const parentTarget = appPathParent(collection.bundle, childPath);
  if (!parentTarget || (raw.path !== parentTarget.path && raw.path !== descriptor.parentPath))
    return fail(
      'invalid_records',
      `Use parent path ${parentTarget?.path ?? descriptor.parentPath ?? '(none)'} for ${childPath}.`,
    );
  if (raw.module !== undefined && raw.module !== parentTarget.module)
    return fail('invalid_records', `Use parent module ${parentTarget.module} for ${childPath}.`);
  const parentCollection = directoryList.find(entry => entry.bundle.definition.module === parentTarget.module);
  const parentDescriptor = parentCollection && findWritableDescriptor(parentCollection.bundle, parentTarget.path);
  if (!parentCollection || !parentDescriptor)
    return fail(
      'invalid_records',
      `Creating ${parentTarget.path} in ${parentTarget.module} is not supported from chat.`,
    );
  if (raw.parentContextId !== undefined) {
    if (!parentDescriptor.parentPath)
      return fail('invalid_records', `Root parent path ${parentTarget.path} does not accept parentContextId.`);
    if (!validRecordParent(parentDescriptor.path, raw.parentContextId))
      return fail(
        'parent_required',
        `Provide a valid existing grandparent contextId for ${parentTarget.path}, or omit parent.parentContextId to let Briand locate it.`,
      );
  }
  const data = completeDateTimes(raw.data, parentDescriptor.schema, ctx.input.timeZone);
  const check = await validateSchemaCorrection(
    ctx,
    [{ data }],
    parentDescriptor.schema,
    parentCollection.bundle.schemas,
    'parent',
    { module: parentTarget.module, path: parentTarget.path },
  );
  if (check.response) return { ok: false as const, response: check.response };
  return {
    ok: true as const,
    parent: {
      module: parentTarget.module,
      path: parentTarget.path,
      data,
      ...(raw.parentContextId ? { parentContextId: raw.parentContextId } : {}),
    } as ParentSaveInput,
  };
}

function buildSaveCandidates(
  ctx: ChatTurnContext,
  key: string,
  moduleUri: string,
  pathName: string,
  parentContextId: string | undefined,
  parentInput: ParentSaveInput | undefined,
  records: Record<string, unknown>[],
  args: Record<string, unknown>,
  rawUncertainFields: unknown,
) {
  const attIds = Array.isArray(args.sourceAttachmentIds)
    ? args.sourceAttachmentIds
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map(id => id.trim())
    : ctx.isQuickCapture && ctx.state.attachments?.length
      ? ctx.state.attachments.map(att => att.recordId)
      : [];
  const boundAttachments = [...new Set(attIds)]
    .map(id => ctx.knownAttachments.get(id))
    .filter((ref): ref is AttachmentRef => Boolean(ref))
    .slice(0, 4)
    .map(ref => ({ recordId: ref.recordId, filename: ref.filename, mimeType: ref.mimeType }));
  const uncertainByRecord = new Map<number, Array<{ field: string; reason?: string }>>();
  if (Array.isArray(rawUncertainFields)) {
    for (const entry of rawUncertainFields) {
      if (!isRecord(entry) || typeof entry.field !== 'string' || !entry.field.trim()) continue;
      const idx =
        typeof entry.recordIndex === 'number' &&
        Number.isInteger(entry.recordIndex) &&
        entry.recordIndex >= 0 &&
        entry.recordIndex < records.length
          ? entry.recordIndex
          : 0;
      const list = uncertainByRecord.get(idx) ?? [];
      if (list.length < 12) {
        list.push({
          field: entry.field.trim().slice(0, 100),
          ...(typeof entry.reason === 'string' && entry.reason.trim()
            ? { reason: entry.reason.trim().slice(0, 160) }
            : {}),
        });
      }
      uncertainByRecord.set(idx, list);
    }
  }
  const forceReview =
    args.requireReview === true ||
    ctx.isQuickCapture ||
    uncertainByRecord.size > 0 ||
    (ctx.input.voiceDump === true && Object.keys(ctx.state.saves ?? {}).length > 0);
  const rootKey = parentInput ? `parent-${key.slice(0, 16)}` : undefined;
  const shared = { excerpt: ctx.input.text, confidence: 0.99, ...(forceReview ? { requireReview: true } : {}) };
  const children: CaptureInput['candidates'] = records.map((data, index) => {
    const uncertain = uncertainByRecord.get(index);
    return {
      module: moduleUri,
      path: pathName,
      ...(rootKey ? { parentKey: rootKey } : { parentContextId }),
      data,
      ...shared,
      ...(boundAttachments.length ? { sourceAttachments: boundAttachments } : {}),
      ...(uncertain?.length ? { uncertainFields: uncertain } : {}),
    };
  });
  const candidates: CaptureInput['candidates'] = parentInput
    ? [
        {
          key: rootKey,
          module: parentInput.module,
          path: parentInput.path,
          ...(parentInput.parentContextId ? { parentContextId: parentInput.parentContextId } : {}),
          data: parentInput.data,
          ...shared,
        },
        ...children,
      ]
    : children;
  return { candidates, forceReview };
}

function buildRecordsSaveTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'records_save',
    `Save explicitly requested module records (up to ${MAX_CAPTURE_BATCH_RECORDS} per call; split larger lists across multiple calls) with schema validation, deduplication and confirmed DWN receipts. For nested paths, pass parentContextId when known, parent: { module?, path, data, parentContextId? } to create a new parent together (including a nested parent under an existing grandparent), or omit both to let Briand attach to the matching existing parent or ask the owner to choose. Permission or sensitive-data review is handled by Briand. Use practical defaults and do not ask optional follow-up questions.`,
    {
      ...TARGET_PROPS,
      parent: {
        type: 'object',
        description:
          'Optional new parent record to create before saving these nested records together. If the parent path is itself nested, pass parent.parentContextId or omit it to let Briand attach to the matching existing grandparent.',
        properties: {
          module: { type: 'string' },
          path: { type: 'string' },
          data: { type: 'object' },
          parentContextId: { type: 'string' },
        },
        required: ['path', 'data'],
        additionalProperties: false,
      },
      records: { type: 'array', minItems: 1, maxItems: MAX_CAPTURE_BATCH_RECORDS, items: { type: 'object' } },
      sourceAttachmentIds: {
        type: 'array',
        maxItems: 4,
        items: { type: 'string', maxLength: 256 },
        description:
          'Optional attachment recordIds from conversation_attachments to link or offer saving alongside these records.',
      },
      requireReview: {
        type: 'boolean',
        description: 'Set true when extracted fields should always be reviewed by the user before saving.',
      },
      uncertainFields: {
        type: 'array',
        maxItems: 24,
        items: {
          type: 'object',
          properties: {
            recordIndex: { type: 'integer', minimum: 0, maximum: MAX_CAPTURE_BATCH_RECORDS - 1 },
            field: { type: 'string', maxLength: 100 },
            reason: { type: 'string', maxLength: 160 },
          },
          required: ['field'],
          additionalProperties: false,
        },
        description:
          'Optional list of fields that were blurry, partially obscured, missing, or inferred and should be highlighted for verification.',
      },
    },
    ['module', 'path', 'records'],
    async args => {
      let records = assertBatchArray(args.records, 'record objects', isRecord) as Record<string, unknown>[];
      const target = await resolveWritableTarget(ctx, args, 'save');
      if (!target.ok) return target.response;
      const { moduleUri, pathName, parentContextId, directoryList, collection, descriptor } = target;
      const key = hashSaveKey('', args);
      if (collection && descriptor?.schema) {
        records = records.map(record => completeDateTimes(record, descriptor.schema, ctx.input.timeZone));
      }
      let parentInput: ParentSaveInput | undefined;
      if (args.parent !== undefined) {
        const resolved = await resolveSaveParent(ctx, args.parent, pathName, directoryList, collection, descriptor);
        if (!resolved.ok) return resolved.response;
        parentInput = resolved.parent;
      }
      let remappedUncertain: unknown = args.uncertainFields;
      if (!parentInput) {
        const settled = new Set(
          settledCandidates(ctx.state, moduleUri, pathName)
            .filter(
              c => c.operation !== 'delete' && (c.parentContextId ?? undefined) === (parentContextId ?? undefined),
            )
            .map(c => canonicalJson(c.data)),
        );
        if (settled.size) {
          const kept = records
            .map((data, origIdx) => ({ data, origIdx }))
            .filter(item => !settled.has(canonicalJson(item.data)));
          if (!kept.length) return alreadySettledResult(ctx.state, 'records');
          const indexMap = new Map(kept.map((item, newIdx) => [item.origIdx, newIdx]));
          records = kept.map(item => item.data);
          if (Array.isArray(args.uncertainFields)) {
            remappedUncertain = args.uncertainFields.flatMap(entry => {
              if (!isRecord(entry)) return [];
              const origIdx =
                typeof entry.recordIndex === 'number' && Number.isInteger(entry.recordIndex) ? entry.recordIndex : 0;
              const mapped = indexMap.get(origIdx);
              return mapped === undefined ? [] : [{ ...entry, recordIndex: mapped }];
            });
          }
        }
      }
      if (collection && descriptor?.schema) {
        const invalid = await preValidateBatch(
          ctx,
          records.map(data => ({ data })),
          descriptor.schema,
          collection.bundle.schemas,
          'save',
        );
        if (invalid) return invalid;
      }
      const { candidates, forceReview } = buildSaveCandidates(
        ctx,
        key,
        moduleUri,
        pathName,
        parentContextId,
        parentInput,
        records,
        args,
        remappedUncertain,
      );
      return submitCandidates(ctx, key, candidates, {
        requireReview: forceReview,
        waitMessage: wait =>
          `${wait.message} Continue with any other requested saves; the user approves them together.`,
        directoryList,
        moduleUri,
        pathName,
      });
    },
  );
}

function buildRecordsUpdateTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'records_update',
    'Update one or more existing records in a collection by recordId (read them first with module_records). Pass changed fields in data and optional removeFields to clear optional fields. Validates against the module schema before staging changes.',
    {
      ...TARGET_PROPS,
      updates: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_CAPTURE_BATCH_RECORDS,
        items: {
          type: 'object',
          properties: {
            recordId: { type: 'string', minLength: 1, maxLength: 256 },
            data: { type: 'object' },
            removeFields: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 100 } },
          },
          required: ['recordId', 'data'],
          additionalProperties: false,
        },
      },
    },
    ['module', 'path', 'updates'],
    async args => {
      assertBatchArray(args.updates, 'record updates', () => true);
      const target = await resolveWritableTarget(ctx, args, 'update');
      if (!target.ok) return target.response;
      const { moduleUri, pathName, parentContextId, collection, descriptor } = target;
      const parsed = (args.updates as unknown[]).map(raw => {
        if (!isRecord(raw) || typeof raw.recordId !== 'string' || !raw.recordId.trim() || !isRecord(raw.data)) {
          throw new JobExecutionError('INVALID_RECORDS', 'Each update needs recordId and a data object.', false);
        }
        return raw as { recordId: string; data: Record<string, unknown>; removeFields?: unknown };
      });
      const loaded = await loadExistingRecordsById(
        ctx,
        moduleUri,
        pathName,
        parentContextId,
        'write',
        parsed.map(u => u.recordId),
      );
      if (!loaded.ok) return loaded.response;
      const prepared = parsed.map(u => {
        const existing = loaded.byId.get(u.recordId)!;
        const merged: Record<string, unknown> = { ...existing.data };
        if (Array.isArray(u.removeFields)) {
          for (const f of u.removeFields) {
            if (typeof f === 'string' && f && !['__proto__', 'constructor', 'prototype'].includes(f)) delete merged[f];
          }
        }
        const completed = completeDateTimes(Object.assign(merged, u.data), descriptor!.schema, ctx.input.timeZone);
        assertNoSecretData(completed);
        loaded.byId.set(existing.id, { ...existing, data: completed });
        return { recordId: existing.id, data: completed };
      });
      const settled = settledCandidates(ctx.state, moduleUri, pathName).filter(c => c.operation === 'update');
      const pending = prepared.filter(
        item =>
          !settled.some(
            prev => prev.recordId === item.recordId && canonicalJson(prev.data) === canonicalJson(item.data),
          ),
      );
      if (!pending.length) return alreadySettledResult(ctx.state, 'updates');
      const invalid = await preValidateBatch(ctx, pending, descriptor!.schema!, collection!.bundle.schemas, 'update');
      if (invalid) return invalid;
      const key = hashSaveKey('update', { moduleUri, pathName, parentContextId, updates: pending });
      return submitCandidates(
        ctx,
        key,
        pending.map(item => ({
          operation: 'update',
          replaceData: true,
          module: moduleUri,
          path: pathName,
          recordId: item.recordId,
          ...(parentContextId ? { parentContextId } : {}),
          data: item.data,
          excerpt: ctx.input.text,
          confidence: 1,
          ambiguous: false,
        })),
        { waitMessage: wait => `${wait.message} Confirm the update review when prompted.` },
      );
    },
  );
}

function buildRecordsDeleteTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'records_delete',
    'Delete one or more existing records by recordId (read them first with module_records). Always prompts the owner to confirm before deleting anything and requests delete permission if needed.',
    {
      ...TARGET_PROPS,
      recordIds: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_CAPTURE_BATCH_RECORDS,
        items: { type: 'string', minLength: 1, maxLength: 256 },
      },
      reason: { type: 'string', maxLength: 400 },
    },
    ['module', 'path', 'recordIds'],
    async args => {
      const rawIds = assertBatchArray(
        args.recordIds,
        'recordIds to delete',
        id => typeof id === 'string' && Boolean(id.trim()) && id.length <= 256,
      ) as string[];
      const target = await resolveWritableTarget(ctx, args, 'delete');
      if (!target.ok) return target.response;
      const { moduleUri, pathName, parentContextId } = target;
      const settled = new Set(
        settledCandidates(ctx.state, moduleUri, pathName)
          .filter(c => c.operation === 'delete' && c.recordId)
          .map(c => c.recordId!),
      );
      const targetIds = [...new Set(rawIds.map(id => id.trim()))].filter(id => !settled.has(id));
      if (!targetIds.length) return alreadySettledResult(ctx.state, 'deletions');
      const loaded = await loadExistingRecordsById(ctx, moduleUri, pathName, parentContextId, 'delete', targetIds);
      if (!loaded.ok) return loaded.response;
      const key = hashSaveKey('delete', { moduleUri, pathName, parentContextId, targetIds });
      const excerpt = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : ctx.input.text;
      return submitCandidates(
        ctx,
        key,
        targetIds.map(recordId => ({
          operation: 'delete',
          module: moduleUri,
          path: pathName,
          recordId,
          ...(parentContextId ? { parentContextId } : {}),
          data: loaded.byId.get(recordId)!.data,
          excerpt,
          confidence: 1,
          ambiguous: false,
        })),
        { waitMessage: 'Briand is waiting for owner confirmation before deleting these records.' },
      );
    },
  );
}

export function buildRecordWriteTools(ctx: ChatTurnContext): InferenceTool[] {
  return [buildRecordsSaveTool(ctx), buildRecordsUpdateTool(ctx), buildRecordsDeleteTool(ctx)];
}
