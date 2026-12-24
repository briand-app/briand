import { createHash } from 'node:crypto';
import type { AttachmentRef } from '@briand/shared/attachments';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { captureDescriptors, type DirectoryModule } from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord, validRecordParent } from '@briand/shared/record-schema';
import { JobExecutionError } from '../../background-job-runner.js';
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
import { type SchemaValidationResult, validateImportedSchema } from '../../schema-validation.js';
import { parentRecordRequiredResult } from '../directory.js';
import { captureToolWait, type ChatTurnContext, defineChatTool } from '../types.js';

type CaptureDescriptor = ReturnType<typeof captureDescriptors>[number];
type ParentSaveInput = { module: string; path: string; data: Record<string, unknown>; parentContextId?: string };

function settledCandidates(state: ChatTurnContext['state']): NonNullable<CaptureInput['candidates']> {
  return Object.values(state.saves ?? {})
    .filter(
      save =>
        save.outcome && (save.outcome.result as { status?: string } | undefined)?.status !== 'parent_setup_required',
    )
    .flatMap(save => save.input.candidates ?? []);
}

function alreadySettledResult(state: ChatTurnContext['state'], message: string) {
  return {
    result: {
      status: 'already_settled',
      message,
      records: Object.values(state.saves ?? {})
        .flatMap(save => (save.outcome?.result as { records?: unknown[] } | undefined)?.records ?? [])
        .slice(0, 100),
    },
  };
}

function dedupeExactSettledRecords(
  state: ChatTurnContext['state'],
  moduleUri: string,
  pathName: string,
  parentContextId: string | undefined,
  records: Record<string, unknown>[],
  rawUncertainFields: unknown,
) {
  const settled = new Set(
    settledCandidates(state)
      .filter(
        c =>
          c.operation !== 'delete' &&
          c.module === moduleUri &&
          c.path === pathName &&
          (c.parentContextId ?? undefined) === (parentContextId ?? undefined),
      )
      .map(c => canonicalJson(c.data)),
  );
  if (!settled.size) return { records, rawUncertainFields };
  const kept: Array<{ data: Record<string, unknown>; origIdx: number }> = [];
  records.forEach((data, origIdx) => {
    if (!settled.has(canonicalJson(data))) kept.push({ data, origIdx });
  });
  const indexMap = new Map(kept.map((item, newIdx) => [item.origIdx, newIdx]));
  const remappedUncertain = Array.isArray(rawUncertainFields)
    ? rawUncertainFields.flatMap(entry => {
        if (!isRecord(entry)) return [];
        const origIdx =
          typeof entry.recordIndex === 'number' && Number.isInteger(entry.recordIndex) ? entry.recordIndex : 0;
        const mapped = indexMap.get(origIdx);
        return mapped === undefined ? [] : [{ ...entry, recordIndex: mapped }];
      })
    : rawUncertainFields;
  return { records: kept.map(item => item.data), rawUncertainFields: remappedUncertain };
}

function formatSchemaProblems(
  errors: SchemaValidationResult['errors'],
  rootLabel: '(record)' | '(parent)' = '(record)',
): string[] {
  return [
    ...new Set(errors.map(error => `${error.instancePath || rootLabel} ${error.message ?? error.keyword}`)),
  ].slice(0, 6);
}

function recordNotFoundResult(missingRecordIds: string[]) {
  return {
    result: {
      status: 'record_not_found',
      missingRecordIds,
      message: 'Read the collection with module_records to get exact existing recordIds.',
    },
  };
}

async function loadExistingRecordsById(
  ctx: ChatTurnContext,
  moduleUri: string,
  pathName: string,
  parentContextId: string | undefined,
  access: 'write' | 'delete',
  requiredIds: readonly string[],
) {
  const accessMsg =
    access === 'write'
      ? 'Briand will apply these updates after wallet write approval.'
      : 'Briand needs delete permission in your wallet before continuing.';
  const readMsg =
    access === 'write'
      ? 'Briand will resume reading and updating after wallet approval.'
      : 'Briand will continue deleting after wallet approval.';
  try {
    await ctx.workspace.data(ctx.owner, { operation: 'check-access', module: moduleUri, access }, ctx.context);
  } catch (error) {
    return { ok: false as const, response: captureToolWait(ctx, error, accessMsg, { mutation: true }) };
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
    return { ok: false as const, response: captureToolWait(ctx, error, readMsg, { mutation: true }) };
  }
  const byId = new Map<string, BackgroundDataRecord>();
  const missingRecordIds: string[] = [];
  uniqueIds.forEach((id, i) => {
    const row = fetched[i];
    if (row) byId.set(row.id, row);
    else missingRecordIds.push(id);
  });
  if (missingRecordIds.length) return { ok: false as const, response: recordNotFoundResult(missingRecordIds) };
  return { ok: true as const, byId };
}

async function validateRecordsForCorrection(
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
        problems: formatSchemaProblems(check.errors, isParent ? '(parent)' : '(record)'),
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
      },
    };
  }
  return { hasProblems: problems.length > 0, response: undefined };
}

async function resolveSaveParent(
  ctx: ChatTurnContext,
  rawParentArg: unknown,
  childPath: string,
  directoryList: readonly DirectoryModule[],
  collection: DirectoryModule | undefined,
  descriptor: CaptureDescriptor | undefined,
) {
  const fail = (status: string, message: string, extra?: Record<string, unknown>) => ({
    ok: false as const,
    response: { result: { status, message, ...extra } },
  });
  if (
    !isRecord(rawParentArg) ||
    typeof rawParentArg.path !== 'string' ||
    !isRecord(rawParentArg.data) ||
    (rawParentArg.module !== undefined && typeof rawParentArg.module !== 'string') ||
    (rawParentArg.parentContextId !== undefined && typeof rawParentArg.parentContextId !== 'string')
  ) {
    return fail('invalid_records', 'Provide parent as { module?, path, data, parentContextId? }.');
  }
  const rawParent = rawParentArg as {
    module?: string;
    path: string;
    data: Record<string, unknown>;
    parentContextId?: string;
  };
  if (!collection || !descriptor) {
    return fail(
      'invalid_records',
      'Choose a supported collection and record path from module_directory before calling records_save.',
    );
  }
  const parentTarget = appPathParent(collection.bundle, childPath);
  if (!parentTarget || (rawParent.path !== parentTarget.path && rawParent.path !== descriptor.parentPath)) {
    return fail(
      'invalid_records',
      `Use parent path ${parentTarget?.path ?? descriptor.parentPath ?? '(none)'} for ${childPath}.`,
    );
  }
  if (rawParent.module !== undefined && rawParent.module !== parentTarget.module) {
    return fail('invalid_records', `Use parent module ${parentTarget.module} for ${childPath}.`);
  }
  const parentCollection = directoryList.find(entry => entry.bundle.definition.module === parentTarget.module);
  const parentDescriptor = parentCollection && findWritableDescriptor(parentCollection.bundle, parentTarget.path);
  if (!parentCollection || !parentDescriptor) {
    return fail(
      'invalid_records',
      `Creating ${parentTarget.path} in ${parentTarget.module} is not supported from chat.`,
    );
  }
  if (rawParent.parentContextId !== undefined) {
    if (!parentDescriptor.parentPath) {
      return fail('invalid_records', `Root parent path ${parentTarget.path} does not accept parentContextId.`);
    }
    if (!validRecordParent(parentDescriptor.path, rawParent.parentContextId)) {
      return fail(
        'parent_required',
        `Provide a valid existing grandparent contextId for ${parentTarget.path}, or omit parent.parentContextId to let Briand locate it.`,
      );
    }
  }
  const parentData = completeDateTimes(rawParent.data, parentDescriptor.schema, ctx.input.timeZone);
  const parentCheck = await validateRecordsForCorrection(
    ctx,
    [{ data: parentData }],
    parentDescriptor.schema,
    parentCollection.bundle.schemas,
    'parent',
    { module: parentTarget.module, path: parentTarget.path },
  );
  if (parentCheck.response) return { ok: false as const, response: parentCheck.response };
  const parent: ParentSaveInput = {
    module: parentTarget.module,
    path: parentTarget.path,
    data: parentData,
    ...(rawParent.parentContextId ? { parentContextId: rawParent.parentContextId } : {}),
  };
  return { ok: true as const, parent };
}

function collectSourceAttachments(ctx: ChatTurnContext, rawIds: unknown) {
  const requestedAttIds = Array.isArray(rawIds)
    ? rawIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
    : ctx.isQuickCapture && ctx.state.attachments?.length
      ? ctx.state.attachments.map(att => att.recordId)
      : [];
  return [...new Set(requestedAttIds)]
    .map(id => ctx.knownAttachments.get(id))
    .filter((ref): ref is AttachmentRef => Boolean(ref))
    .slice(0, 4)
    .map(ref => ({ recordId: ref.recordId, filename: ref.filename, mimeType: ref.mimeType }));
}

function collectUncertainFields(rawEntries: unknown, recordCount: number) {
  const uncertainByRecord = new Map<number, Array<{ field: string; reason?: string }>>();
  if (!Array.isArray(rawEntries)) return uncertainByRecord;
  for (const entry of rawEntries) {
    if (!isRecord(entry) || typeof entry.field !== 'string' || !entry.field.trim()) continue;
    const targetIdx =
      typeof entry.recordIndex === 'number' &&
      Number.isInteger(entry.recordIndex) &&
      entry.recordIndex >= 0 &&
      entry.recordIndex < recordCount
        ? entry.recordIndex
        : 0;
    const list = uncertainByRecord.get(targetIdx) ?? [];
    if (list.length < 12) {
      list.push({
        field: entry.field.trim().slice(0, 100),
        ...(typeof entry.reason === 'string' && entry.reason.trim()
          ? { reason: entry.reason.trim().slice(0, 160) }
          : {}),
      });
    }
    uncertainByRecord.set(targetIdx, list);
  }
  return uncertainByRecord;
}

async function validateSaveRecordLinks(
  ctx: ChatTurnContext,
  records: Record<string, unknown>[],
  hasSchemaProblems: boolean,
  mode: 'save' | 'update' = 'save',
) {
  // Pre-validate owner-local horizontal Enbox RecordReference links before staging reviews.
  const authorizedNow = (await ctx.getAccessStatus()).modules ?? [];
  if (hasSchemaProblems || authorizedNow.length === 0) return undefined;
  const linkProblems: Array<{ record: number; problems: string[] }> = [];
  for (const [index, record] of records.entries()) {
    const linkIssues = await validateRecordReferences(
      ctx.workspace.capture,
      ctx.owner,
      record,
      authorizedNow,
      ctx.context,
    );
    if (linkIssues.length) {
      linkProblems.push({
        record: index + 1,
        problems: linkIssues.map(issue => `${issue.path} ${issue.message}`).slice(0, 6),
      });
    }
  }
  if (!linkProblems.length) return undefined;
  const isSave = mode === 'save';
  return {
    result: {
      status: 'invalid_records',
      code: 'CAPTURE_INVALID_REFERENCE',
      [isSave ? 'saved' : 'updated']: 0,
      message: isSave
        ? 'Nothing was saved. One or more referenced IDs do not exist in your authorized collections or belong to a different parent record. Verify existing IDs with module_records and correct the fields.'
        : 'Nothing was updated. One or more referenced IDs do not exist in your authorized collections or belong to a different parent record. Verify existing IDs with module_records and correct the fields.',
      problems: linkProblems.slice(0, MAX_CAPTURE_BATCH_RECORDS),
    },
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
  rawUncertainFields: unknown = args.uncertainFields,
) {
  const boundSourceAttachments = collectSourceAttachments(ctx, args.sourceAttachmentIds);
  const uncertainByRecord = collectUncertainFields(rawUncertainFields, records.length);
  const forceReview =
    args.requireReview === true ||
    ctx.isQuickCapture ||
    uncertainByRecord.size > 0 ||
    (ctx.input.voiceDump === true && Object.keys(ctx.state.saves ?? {}).length > 0);
  const rootKey = parentInput ? `parent-${key.slice(0, 16)}` : undefined;
  const childCandidates: CaptureInput['candidates'] = records.map((data, index) => {
    const uncertain = uncertainByRecord.get(index);
    return {
      module: moduleUri,
      path: pathName,
      ...(rootKey ? { parentKey: rootKey } : { parentContextId }),
      data,
      excerpt: ctx.input.text,
      confidence: 0.99,
      ...(forceReview ? { requireReview: true } : {}),
      ...(boundSourceAttachments.length ? { sourceAttachments: boundSourceAttachments } : {}),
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
          excerpt: ctx.input.text,
          confidence: 0.99,
          ...(forceReview ? { requireReview: true } : {}),
        },
        ...childCandidates,
      ]
    : childCandidates;
  return { candidates, forceReview };
}

function parseRecordUpdates(rawUpdates: readonly unknown[]) {
  return rawUpdates.map(rawUpdate => {
    if (
      !isRecord(rawUpdate) ||
      typeof rawUpdate.recordId !== 'string' ||
      !rawUpdate.recordId.trim() ||
      !isRecord(rawUpdate.data)
    ) {
      throw new JobExecutionError('INVALID_RECORDS', 'Each update needs recordId and a data object.', false);
    }
    return rawUpdate as { recordId: string; data: Record<string, unknown>; removeFields?: unknown };
  });
}

function prepareRecordUpdates(
  updates: ReturnType<typeof parseRecordUpdates>,
  byId: Map<string, BackgroundDataRecord>,
  schema: NonNullable<CaptureDescriptor['schema']>,
  timeZone: string | undefined,
) {
  return updates.map(rawUpdate => {
    const target = byId.get(rawUpdate.recordId)!;
    const merged: Record<string, unknown> = { ...target.data };
    if (Array.isArray(rawUpdate.removeFields)) {
      for (const field of rawUpdate.removeFields) {
        if (typeof field === 'string' && field && !['__proto__', 'constructor', 'prototype'].includes(field)) {
          delete merged[field];
        }
      }
    }
    Object.assign(merged, rawUpdate.data);
    const completed = completeDateTimes(merged, schema, timeZone);
    // Mutate byId in-loop so multiple updates to the same recordId accumulate cleanly.
    byId.set(target.id, { ...target, data: completed });
    return { recordId: target.id, data: completed };
  });
}

function buildRecordsSaveTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'records_save',
    `Save explicitly requested module records (up to ${MAX_CAPTURE_BATCH_RECORDS} per call; split larger lists across multiple calls) with schema validation, deduplication and confirmed DWN receipts. For nested paths, pass parentContextId when known, parent: { module?, path, data, parentContextId? } to create a new parent together (including a nested parent under an existing grandparent), or omit both to let Briand attach to the matching existing parent or ask the owner to choose. Permission or sensitive-data review is handled by Briand. Use practical defaults and do not ask optional follow-up questions.`,
    {
      module: { type: 'string' },
      path: { type: 'string' },
      parentContextId: {
        type: 'string',
        description: 'For nested records, the selected direct parent’s contextId.',
      },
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
      if (
        !Array.isArray(args.records) ||
        !args.records.length ||
        args.records.length > MAX_CAPTURE_BATCH_RECORDS ||
        args.records.some(value => !isRecord(value))
      ) {
        throw new JobExecutionError(
          'INVALID_RECORDS',
          `Provide one to ${MAX_CAPTURE_BATCH_RECORDS} record objects.`,
          false,
        );
      }
      if (args.parent !== undefined && args.parentContextId !== undefined) {
        return {
          result: { status: 'invalid_records', message: 'Provide either parentContextId or parent, not both.' },
        };
      }
      const moduleUri = String(args.module);
      const pathName = String(args.path);
      const directoryList = await ctx.getDirectory();
      const collection = directoryList.find(entry => entry.bundle.definition.module === moduleUri);
      const descriptor = collection && captureDescriptors(collection.bundle).find(path => path.path === pathName);
      if (args.parentContextId !== undefined && !validRecordParent(pathName, args.parentContextId)) {
        return {
          result: {
            status: 'parent_required',
            message: 'Choose a valid existing parent record or supply parent: { path, data } to create one.',
          },
        };
      }
      if (args.parent === undefined && args.parentContextId === undefined && pathName.includes('/')) {
        if (!collection || !appPathParent(collection.bundle, pathName)) {
          return {
            result: {
              status: 'parent_required',
              message: 'Choose an existing parent record or supply parent: { path, data } to create one.',
            },
          };
        }
      }
      // Compute the stable save key from raw tool arguments BEFORE enrichment or date-time completion.
      const key = createHash('sha256').update(canonicalJson(args)).digest('hex');
      // A record that does not fit its collection can never be saved, so it must not reach the owner as
      // something to approve: pressing Save on it only brought the same card back. Times given as a clock
      // time are completed with their zone; whatever still does not fit goes back to the model, with the
      // collection's own complaints, to be corrected before anything is shown.
      let records = args.records as Record<string, unknown>[];
      if (collection && descriptor?.schema) {
        records = records.map(record => completeDateTimes(record, descriptor.schema, ctx.input.timeZone));
      }
      let parentInput: ParentSaveInput | undefined;
      if (args.parent !== undefined) {
        const resolvedParent = await resolveSaveParent(
          ctx,
          args.parent,
          pathName,
          directoryList,
          collection,
          descriptor,
        );
        if (!resolvedParent.ok) return resolvedParent.response;
        parentInput = resolvedParent.parent;
      }
      const effectiveParentContextId = args.parentContextId as string | undefined;
      let remappedUncertainFields: unknown = args.uncertainFields;
      if (!parentInput) {
        const deduped = dedupeExactSettledRecords(
          ctx.state,
          moduleUri,
          pathName,
          effectiveParentContextId,
          records,
          args.uncertainFields,
        );
        if (!deduped.records.length) {
          return alreadySettledResult(
            ctx.state,
            'These records were already settled earlier in this turn. Tell the user the outcome.',
          );
        }
        records = deduped.records;
        remappedUncertainFields = deduped.rawUncertainFields;
      }
      if (collection && descriptor?.schema) {
        const validation = await validateRecordsForCorrection(
          ctx,
          records.map(data => ({ data })),
          descriptor.schema,
          collection.bundle.schemas,
          'save',
        );
        if (validation.response) return validation.response;
        const linkError = await validateSaveRecordLinks(ctx, records, validation.hasProblems);
        if (linkError) return linkError;
      }
      const { candidates, forceReview } = buildSaveCandidates(
        ctx,
        key,
        moduleUri,
        pathName,
        effectiveParentContextId,
        parentInput,
        records,
        args,
        remappedUncertainFields,
      );
      try {
        return {
          result: (
            await ctx.saveRecords(key, candidates, {
              preVetted: ctx.inTurnPreVetted,
              ...(forceReview ? { requireReview: true } : {}),
            })
          ).result,
        };
      } catch (error) {
        if (error instanceof JobExecutionError && error.code === 'PARENT_RECORD_REQUIRED') {
          return {
            result: parentRecordRequiredResult(directoryList, moduleUri, [pathName], error.message),
          };
        }
        if (error instanceof JobExecutionError && error.code === 'CAPTURE_INVALID_REFERENCE') {
          return {
            result: { status: 'invalid_records', code: 'CAPTURE_INVALID_REFERENCE', message: error.message },
          };
        }
        return captureToolWait(
          ctx,
          error,
          wait => `${wait.message} Continue with any other requested saves; the user approves them together.`,
          { fromSave: true },
        );
      }
    },
  );
}

function buildRecordsUpdateTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'records_update',
    'Update one or more existing records in a collection by recordId (read them first with module_records). Pass changed fields in data and optional removeFields to clear optional fields. Validates against the module schema before staging changes.',
    {
      module: { type: 'string' },
      path: { type: 'string' },
      parentContextId: { type: 'string', description: 'For nested records, the parent record contextId.' },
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
      const moduleUri = String(args.module);
      const pathName = String(args.path);
      const parentContextId =
        typeof args.parentContextId === 'string' && args.parentContextId ? args.parentContextId : undefined;
      if (!validRecordParent(pathName, parentContextId)) {
        return { result: { status: 'parent_required', message: 'Select the parent record using module_records.' } };
      }
      if (!Array.isArray(args.updates) || !args.updates.length || args.updates.length > MAX_CAPTURE_BATCH_RECORDS) {
        throw new JobExecutionError(
          'INVALID_RECORDS',
          `Provide one to ${MAX_CAPTURE_BATCH_RECORDS} record updates.`,
          false,
        );
      }
      const collection = (await ctx.getDirectory()).find(entry => entry.bundle.definition.module === moduleUri);
      const descriptor = collection && findWritableDescriptor(collection.bundle, pathName);
      if (!collection || !descriptor) {
        return { result: { status: 'unsupported_path', message: 'This collection path cannot be updated from chat.' } };
      }
      if (descriptor.immutable) {
        return {
          result: {
            status: 'immutable_path',
            message: `Records in ${collection.bundle.label} (${pathName}) are immutable and cannot be modified.`,
          },
        };
      }
      const parsedUpdates = parseRecordUpdates(args.updates);
      const loaded = await loadExistingRecordsById(
        ctx,
        moduleUri,
        pathName,
        parentContextId,
        'write',
        parsedUpdates.map(item => item.recordId),
      );
      if (!loaded.ok) return loaded.response;
      const prepared = prepareRecordUpdates(parsedUpdates, loaded.byId, descriptor.schema, ctx.input.timeZone);
      for (const item of prepared) assertNoSecretData(item.data);
      const settledUpdates = settledCandidates(ctx.state).filter(
        candidate => candidate.operation === 'update' && candidate.module === moduleUri && candidate.path === pathName,
      );
      const pendingPrepared = prepared.filter(
        item =>
          !settledUpdates.some(
            prev => prev.recordId === item.recordId && canonicalJson(prev.data) === canonicalJson(item.data),
          ),
      );
      if (!pendingPrepared.length) {
        return alreadySettledResult(
          ctx.state,
          'These updates were already settled earlier in this turn. Tell the user the outcome.',
        );
      }
      const validation = await validateRecordsForCorrection(
        ctx,
        pendingPrepared,
        descriptor.schema,
        collection.bundle.schemas,
        'update',
      );
      if (validation.response) return validation.response;
      const linkError = await validateSaveRecordLinks(
        ctx,
        pendingPrepared.map(item => item.data),
        validation.hasProblems,
        'update',
      );
      if (linkError) return linkError;
      const key = createHash('sha256')
        .update('update:' + canonicalJson({ moduleUri, pathName, parentContextId, updates: pendingPrepared }))
        .digest('hex');
      const candidates: CaptureInput['candidates'] = pendingPrepared.map(item => ({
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
      }));
      try {
        return { result: (await ctx.saveRecords(key, candidates, { preVetted: ctx.inTurnPreVetted })).result };
      } catch (error) {
        if (error instanceof JobExecutionError && error.code === 'CAPTURE_INVALID_REFERENCE') {
          return {
            result: { status: 'invalid_records', code: 'CAPTURE_INVALID_REFERENCE', message: error.message },
          };
        }
        return captureToolWait(ctx, error, wait => `${wait.message} Confirm the update review when prompted.`, {
          fromSave: true,
        });
      }
    },
  );
}

function buildRecordsDeleteTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'records_delete',
    'Delete one or more existing records by recordId (read them first with module_records). Always prompts the owner to confirm before deleting anything and requests delete permission if needed.',
    {
      module: { type: 'string' },
      path: { type: 'string' },
      parentContextId: { type: 'string', description: 'For nested records, the parent record contextId.' },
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
      const moduleUri = String(args.module);
      const pathName = String(args.path);
      const parentContextId =
        typeof args.parentContextId === 'string' && args.parentContextId ? args.parentContextId : undefined;
      if (!validRecordParent(pathName, parentContextId)) {
        return { result: { status: 'parent_required', message: 'Select the parent record using module_records.' } };
      }
      if (
        !Array.isArray(args.recordIds) ||
        !args.recordIds.length ||
        args.recordIds.length > MAX_CAPTURE_BATCH_RECORDS ||
        args.recordIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 256)
      ) {
        throw new JobExecutionError(
          'INVALID_RECORDS',
          `Provide one to ${MAX_CAPTURE_BATCH_RECORDS} recordIds to delete.`,
          false,
        );
      }
      const uniqueIds = [...new Set(args.recordIds.map(id => String(id).trim()))];
      const collection = (await ctx.getDirectory()).find(entry => entry.bundle.definition.module === moduleUri);
      if (!collection || !findDeletableDescriptor(collection.bundle, pathName)) {
        return { result: { status: 'unsupported_path', message: 'This collection path cannot be deleted from chat.' } };
      }
      const settledDeletes = new Set(
        settledCandidates(ctx.state)
          .filter(
            candidate =>
              candidate.operation === 'delete' &&
              candidate.module === moduleUri &&
              candidate.path === pathName &&
              candidate.recordId,
          )
          .map(candidate => candidate.recordId!),
      );
      const targetIds = uniqueIds.filter(id => !settledDeletes.has(id));
      if (!targetIds.length) {
        return alreadySettledResult(
          ctx.state,
          'These deletions were already settled earlier in this turn. Tell the user the outcome.',
        );
      }
      const loaded = await loadExistingRecordsById(ctx, moduleUri, pathName, parentContextId, 'delete', targetIds);
      if (!loaded.ok) return loaded.response;
      const key = createHash('sha256')
        .update('delete:' + canonicalJson({ moduleUri, pathName, parentContextId, targetIds }))
        .digest('hex');
      const candidates: CaptureInput['candidates'] = targetIds.map(recordId => ({
        operation: 'delete',
        module: moduleUri,
        path: pathName,
        recordId,
        ...(parentContextId ? { parentContextId } : {}),
        data: loaded.byId.get(recordId)!.data,
        excerpt: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : ctx.input.text,
        confidence: 1,
        ambiguous: false,
      }));
      try {
        return { result: (await ctx.saveRecords(key, candidates, { preVetted: ctx.inTurnPreVetted })).result };
      } catch (error) {
        return captureToolWait(ctx, error, 'Briand is waiting for owner confirmation before deleting these records.', {
          fromSave: true,
        });
      }
    },
  );
}

export function buildRecordWriteTools(ctx: ChatTurnContext): InferenceTool[] {
  return [buildRecordsSaveTool(ctx), buildRecordsUpdateTool(ctx), buildRecordsDeleteTool(ctx)];
}
