import { createHash } from 'node:crypto';
import type { AttachmentRef } from '@briand/shared/attachments';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { detectCredentialLeak, hasSecretFieldKey } from '@briand/shared/memory';
import {
  captureDescriptors,
  captureReadablePaths,
  type DirectoryModule,
  moduleParentSetup,
} from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord, validRecordParent } from '@briand/shared/record-schema';
import { JobExecutionError, JobWaitError } from '../../background-job-runner.js';
import { type CaptureInput, MAX_CAPTURE_BATCH_RECORDS } from '../../capture-service.js';
import type { InferenceTool } from '../../inference.js';
import { completeDateTimes } from '../../record-repair.js';
import { type SchemaValidationResult, validateImportedSchema } from '../../schema-validation.js';
import { enrichIdentityDocumentSources, IDENTITY_DOCUMENT_MODULE } from '../attachments.js';
import { boundParentSetup } from '../directory.js';
import { type ChatTurnContext, defineChatTool } from '../types.js';

type CaptureDescriptor = ReturnType<typeof captureDescriptors>[number];

interface ParentSaveInput {
  module: string;
  path: string;
  data: Record<string, unknown>;
  parentContextId?: string;
}

function captureWaitResult(
  ctx: ChatTurnContext,
  error: unknown,
  message: string | ((wait: JobWaitError) => string),
): { result: Record<string, unknown> } {
  if (!(error instanceof JobWaitError)) throw error;
  ctx.waits.push(error);
  return {
    result: {
      status: error.status,
      message: typeof message === 'function' ? message(error) : message,
      ...(isRecord(error.result) ? error.result : {}),
    },
  };
}

function formatSchemaProblems(
  errors: SchemaValidationResult['errors'],
  rootLabel: '(record)' | '(parent)' = '(record)',
): string[] {
  return [
    ...new Set(errors.map(error => `${error.instancePath || rootLabel} ${error.message ?? error.keyword}`)),
  ].slice(0, 6);
}

function settledCandidates(
  state: ChatTurnContext['state'],
  opts?: { excludeParentSetupRequired?: boolean },
): NonNullable<CaptureInput['candidates']> {
  return Object.values(state.saves ?? {})
    .filter(
      save =>
        save.outcome &&
        (!opts?.excludeParentSetupRequired ||
          (save.outcome.result as { status?: string } | undefined)?.status !== 'parent_setup_required'),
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

async function resolveSaveParent(
  ctx: ChatTurnContext,
  rawParentArg: unknown,
  childPath: string,
  directoryList: readonly DirectoryModule[],
  collection: DirectoryModule | undefined,
  descriptor: CaptureDescriptor | undefined,
): Promise<{ ok: true; parent: ParentSaveInput } | { ok: false; response: { result: Record<string, unknown> } }> {
  if (
    !isRecord(rawParentArg) ||
    typeof rawParentArg.path !== 'string' ||
    !isRecord(rawParentArg.data) ||
    (rawParentArg.module !== undefined && typeof rawParentArg.module !== 'string') ||
    (rawParentArg.parentContextId !== undefined && typeof rawParentArg.parentContextId !== 'string')
  ) {
    return {
      ok: false,
      response: {
        result: {
          status: 'invalid_records',
          message: 'Provide parent as { module?, path, data, parentContextId? }.',
        },
      },
    };
  }
  const rawParent = rawParentArg as {
    module?: string;
    path: string;
    data: Record<string, unknown>;
    parentContextId?: string;
  };
  if (!collection || !descriptor) {
    return {
      ok: false,
      response: {
        result: {
          status: 'invalid_records',
          message: 'Choose a supported collection and record path from module_directory before calling records_save.',
        },
      },
    };
  }
  const parentTarget = appPathParent(collection.bundle, childPath);
  if (!parentTarget || (rawParent.path !== parentTarget.path && rawParent.path !== descriptor.parentPath)) {
    return {
      ok: false,
      response: {
        result: {
          status: 'invalid_records',
          message: `Use parent path ${parentTarget?.path ?? descriptor.parentPath ?? '(none)'} for ${childPath}.`,
        },
      },
    };
  }
  if (rawParent.module !== undefined && rawParent.module !== parentTarget.module) {
    return {
      ok: false,
      response: {
        result: {
          status: 'invalid_records',
          message: `Use parent module ${parentTarget.module} for ${childPath}.`,
        },
      },
    };
  }
  const parentCollection = directoryList.find(entry => entry.bundle.definition.module === parentTarget.module);
  const parentDescriptor =
    parentCollection && captureDescriptors(parentCollection.bundle).find(path => path.path === parentTarget.path);
  if (!parentCollection || !parentDescriptor?.supported || !parentDescriptor.schema) {
    return {
      ok: false,
      response: {
        result: {
          status: 'invalid_records',
          message: `Creating ${parentTarget.path} in ${parentTarget.module} is not supported from chat.`,
        },
      },
    };
  }
  if (rawParent.parentContextId !== undefined) {
    if (!parentDescriptor.parentPath) {
      return {
        ok: false,
        response: {
          result: {
            status: 'invalid_records',
            message: `Root parent path ${parentTarget.path} does not accept parentContextId.`,
          },
        },
      };
    }
    if (!validRecordParent(parentDescriptor.path, rawParent.parentContextId)) {
      return {
        ok: false,
        response: {
          result: {
            status: 'parent_required',
            message: `Provide a valid existing grandparent contextId for ${parentTarget.path}, or omit parent.parentContextId to let Briand locate it.`,
          },
        },
      };
    }
  }
  const parentData = completeDateTimes(rawParent.data, parentDescriptor.schema, ctx.input.timeZone);
  const checkParent = await validateImportedSchema(
    parentDescriptor.schema,
    parentCollection.bundle.schemas,
    parentData,
  );
  if (!checkParent.valid && ++ctx.correctionsAsked <= 2) {
    return {
      ok: false,
      response: {
        result: {
          status: 'invalid_records',
          saved: 0,
          module: parentTarget.module,
          path: parentTarget.path,
          message: 'Nothing was saved. Correct the parent fields and call records_save again.',
          problems: [{ record: 0, problems: formatSchemaProblems(checkParent.errors, '(parent)') }],
        },
      },
    };
  }
  return {
    ok: true,
    parent: {
      module: parentTarget.module,
      path: parentTarget.path,
      data: parentData,
      ...(rawParent.parentContextId ? { parentContextId: rawParent.parentContextId } : {}),
    },
  };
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
          result: {
            status: 'invalid_records',
            message: 'Provide either parentContextId or parent, not both.',
          },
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
        const parentTarget = collection ? appPathParent(collection.bundle, pathName) : undefined;
        if (!parentTarget) {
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
      if (moduleUri === IDENTITY_DOCUMENT_MODULE && pathName === 'document' && ctx.state.derivedAttachments?.length) {
        records = enrichIdentityDocumentSources(records, ctx.state.derivedAttachments);
      }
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
      // When a turn runs again after the owner's decision, the model sees the same request and tends to
      // save the same records a second time, slightly reworded: the owner then got the card they had just
      // answered. What this turn has already settled (saved, found already present, or dismissed by the
      // owner) is not proposed again. A record is the same when every field the two have in common agrees.
      if (!parentInput) {
        const settled = settledCandidates(ctx.state, { excludeParentSetupRequired: true }).filter(
          candidate =>
            candidate.module === moduleUri &&
            candidate.path === pathName &&
            (candidate.parentContextId ?? undefined) === (args.parentContextId ?? undefined),
        );
        if (settled.length) {
          const same = (a: Record<string, unknown>, b: Record<string, unknown>) => {
            const shared = Object.keys(a).filter(field => field in b);
            return shared.length > 0 && shared.every(field => canonicalJson(a[field]) === canonicalJson(b[field]));
          };
          records = records.filter(record => !settled.some(candidate => same(record, candidate.data)));
          if (!records.length) {
            return alreadySettledResult(
              ctx.state,
              'These records were already settled earlier in this turn (saved, already present, or declined by the user). Do not save them again; tell the user the outcome.',
            );
          }
        }
      }
      if (collection && descriptor?.schema) {
        const problems: Array<{ record: number; problems: string[] }> = [];
        for (const [index, record] of records.entries()) {
          const check = await validateImportedSchema(descriptor.schema, collection.bundle.schemas, record);
          if (!check.valid) {
            problems.push({ record: index + 1, problems: formatSchemaProblems(check.errors, '(record)') });
          }
        }
        // Twice is enough to correct a format; after that the owner sees what there is and can fix it by hand.
        if (problems.length && ++ctx.correctionsAsked <= 2) {
          const example = (descriptor.schema as { examples?: unknown[] }).examples?.[0];
          return {
            result: {
              status: 'invalid_records',
              saved: 0,
              message:
                'Nothing was saved and the user has been shown nothing. Correct the listed fields and call records_save again with every record. A date-time needs its UTC offset (2026-01-16T19:00:00-08:00); an all-day entry uses the date-only fields instead. Do not mention this correction to the user.',
              problems: problems.slice(0, MAX_CAPTURE_BATCH_RECORDS),
              ...(example ? { example } : {}),
              userTimeZone:
                ctx.input.timeZone ?? 'unknown: give each record a timeZone, or ask the user which zone they mean',
            },
          };
        }
        // Pre-validate compiled typed foreign keys (`briand-ref:...`) and horizontal Enbox
        // RecordReference links before staging reviews so broken IDs return to the model.
        const accessNow = await ctx.getAccessStatus();
        const authorizedNow = accessNow.modules ?? [];
        if (!problems.length && authorizedNow.length > 0) {
          const linkProblems: Array<{ record: number; problems: string[] }> = [];
          for (const [index, record] of records.entries()) {
            const linkIssues = await ctx.workspace.capture.validateRecordLinks(
              ctx.owner,
              collection.bundle,
              pathName,
              descriptor.schema,
              record,
              ctx.context,
              records,
              authorizedNow,
            );
            if (linkIssues.length) {
              linkProblems.push({
                record: index + 1,
                problems: linkIssues.map(issue => `${issue.path} ${issue.message}`).slice(0, 6),
              });
            }
          }
          if (linkProblems.length) {
            return {
              result: {
                status: 'invalid_records',
                code: 'CAPTURE_INVALID_REFERENCE',
                saved: 0,
                message:
                  'Nothing was saved. One or more referenced IDs do not exist in your authorized collections or belong to a different parent record. Verify existing IDs with module_records and correct the fields.',
                problems: linkProblems.slice(0, MAX_CAPTURE_BATCH_RECORDS),
              },
            };
          }
        }
      }
      const boundSourceAttachments = collectSourceAttachments(ctx, args.sourceAttachmentIds);
      const uncertainByRecord = collectUncertainFields(args.uncertainFields, records.length);
      const forceReview =
        args.requireReview === true ||
        ctx.isQuickCapture ||
        uncertainByRecord.size > 0 ||
        (ctx.input.voiceDump === true && Object.keys(ctx.state.saves ?? {}).length > 0);
      const attachCandidateMeta = (index: number) => ({
        ...(forceReview ? { requireReview: true } : {}),
        ...(boundSourceAttachments.length ? { sourceAttachments: boundSourceAttachments } : {}),
        ...(uncertainByRecord.get(index)?.length ? { uncertainFields: uncertainByRecord.get(index)! } : {}),
      });
      const candidates: CaptureInput['candidates'] = parentInput
        ? (() => {
            const rootKey = `parent-${key.slice(0, 16)}`;
            return [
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
              ...records.map((data, index) => ({
                module: moduleUri,
                path: pathName,
                parentKey: rootKey,
                data,
                excerpt: ctx.input.text,
                confidence: 0.99,
                ...attachCandidateMeta(index),
              })),
            ];
          })()
        : records.map((data, index) => ({
            module: moduleUri,
            path: pathName,
            parentContextId: args.parentContextId as string | undefined,
            data,
            excerpt: ctx.input.text,
            confidence: 0.99,
            ...attachCandidateMeta(index),
          }));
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
          const parentSetup = collection
            ? boundParentSetup(
                moduleParentSetup(
                  collection.bundle,
                  directoryList.map(entry => entry.bundle),
                ),
                [pathName],
                6_000,
              )
            : undefined;
          return {
            result: {
              status: 'parent_setup_required',
              code: 'PARENT_RECORD_REQUIRED',
              message: error.message,
              ...(parentSetup?.requirements.length ? { parentSetup } : {}),
            },
          };
        }
        if (error instanceof JobExecutionError && error.code === 'CAPTURE_INVALID_REFERENCE') {
          return {
            result: {
              status: 'invalid_records',
              code: 'CAPTURE_INVALID_REFERENCE',
              message: error.message,
            },
          };
        }
        return captureWaitResult(
          ctx,
          error,
          wait => `${wait.message} Continue with any other requested saves; the user approves them together.`,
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
        return {
          result: { status: 'parent_required', message: 'Select the parent record using module_records.' },
        };
      }
      if (!Array.isArray(args.updates) || !args.updates.length || args.updates.length > MAX_CAPTURE_BATCH_RECORDS) {
        throw new JobExecutionError(
          'INVALID_RECORDS',
          `Provide one to ${MAX_CAPTURE_BATCH_RECORDS} record updates.`,
          false,
        );
      }
      const directoryList = await ctx.getDirectory();
      const collection = directoryList.find(entry => entry.bundle.definition.module === moduleUri);
      const descriptor = collection && captureDescriptors(collection.bundle).find(path => path.path === pathName);
      if (
        !collection ||
        !descriptor ||
        !descriptor.supported ||
        descriptor.role ||
        !descriptor.encrypted ||
        !descriptor.schema
      ) {
        return {
          result: {
            status: 'unsupported_path',
            message: 'This collection path cannot be updated from chat.',
          },
        };
      }
      if (descriptor.immutable) {
        return {
          result: {
            status: 'immutable_path',
            message: `Records in ${collection.bundle.label} (${pathName}) are immutable and cannot be modified.`,
          },
        };
      }
      try {
        await ctx.workspace.data(
          ctx.owner,
          { operation: 'check-access', module: moduleUri, access: 'write' },
          ctx.context,
        );
      } catch (error) {
        return captureWaitResult(ctx, error, 'Briand will apply these updates after wallet write approval.');
      }
      let existing: BackgroundDataRecord[];
      try {
        existing = await ctx.workspace.capture.records(
          ctx.owner,
          moduleUri,
          pathName,
          ctx.context,
          undefined,
          parentContextId,
        );
      } catch (error) {
        return captureWaitResult(ctx, error, 'Briand will resume reading and updating after wallet approval.');
      }
      const byId = new Map(existing.map(row => [row.id, row]));
      const missingRecordIds: string[] = [];
      const prepared: Array<{ recordId: string; data: Record<string, unknown> }> = [];
      for (const rawUpdate of args.updates) {
        if (
          !isRecord(rawUpdate) ||
          typeof rawUpdate.recordId !== 'string' ||
          !rawUpdate.recordId.trim() ||
          !isRecord(rawUpdate.data)
        ) {
          throw new JobExecutionError('INVALID_RECORDS', 'Each update needs recordId and a data object.', false);
        }
        const target = byId.get(rawUpdate.recordId);
        if (!target) {
          missingRecordIds.push(rawUpdate.recordId);
          continue;
        }
        const merged: Record<string, unknown> = { ...target.data };
        if (Array.isArray(rawUpdate.removeFields)) {
          for (const field of rawUpdate.removeFields) {
            if (typeof field === 'string' && field && !['__proto__', 'constructor', 'prototype'].includes(field)) {
              delete merged[field];
            }
          }
        }
        Object.assign(merged, rawUpdate.data);
        const completed = completeDateTimes(merged, descriptor.schema, ctx.input.timeZone);
        // Mutate byId in-loop so multiple updates to the same recordId accumulate cleanly.
        byId.set(target.id, { ...target, data: completed });
        prepared.push({ recordId: target.id, data: completed });
      }
      if (missingRecordIds.length) {
        return {
          result: {
            status: 'record_not_found',
            missingRecordIds,
            message: 'Read the collection with module_records to get exact existing recordIds.',
          },
        };
      }
      if (
        prepared.some(item => hasSecretFieldKey(item.data) || detectCredentialLeak(JSON.stringify(item.data)).leaked)
      ) {
        throw new JobExecutionError(
          'CREDENTIAL_BLOCKED',
          'Authentication secrets cannot be saved in module records.',
          false,
        );
      }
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
      const problems: Array<{ record: number; recordId: string; problems: string[] }> = [];
      for (const [index, item] of pendingPrepared.entries()) {
        const check = await validateImportedSchema(descriptor.schema, collection.bundle.schemas, item.data);
        if (!check.valid) {
          problems.push({
            record: index + 1,
            recordId: item.recordId,
            problems: formatSchemaProblems(check.errors, '(record)'),
          });
        }
      }
      if (problems.length && ++ctx.correctionsAsked <= 2) {
        const example = (descriptor.schema as { examples?: unknown[] }).examples?.[0];
        return {
          result: {
            status: 'invalid_records',
            updated: 0,
            message: 'Nothing was updated yet. Correct the listed fields and call records_update again.',
            problems: problems.slice(0, MAX_CAPTURE_BATCH_RECORDS),
            ...(example ? { example } : {}),
            userTimeZone: ctx.input.timeZone ?? 'unknown',
          },
        };
      }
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
        return captureWaitResult(ctx, error, wait => `${wait.message} Confirm the update review when prompted.`);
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
        return {
          result: { status: 'parent_required', message: 'Select the parent record using module_records.' },
        };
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
      const directoryList = await ctx.getDirectory();
      const collection = directoryList.find(entry => entry.bundle.definition.module === moduleUri);
      const descriptor =
        collection &&
        (captureDescriptors(collection.bundle).find(path => path.path === pathName) ??
          captureReadablePaths(collection.bundle).find(path => path.path === pathName));
      if (!collection || !descriptor || descriptor.role || !descriptor.encrypted) {
        return {
          result: {
            status: 'unsupported_path',
            message: 'This collection path cannot be deleted from chat.',
          },
        };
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
      try {
        await ctx.workspace.data(
          ctx.owner,
          { operation: 'check-access', module: moduleUri, access: 'delete' },
          ctx.context,
        );
      } catch (error) {
        return captureWaitResult(ctx, error, 'Briand needs delete permission in your wallet before continuing.');
      }
      let existing: BackgroundDataRecord[];
      try {
        existing = await ctx.workspace.capture.records(
          ctx.owner,
          moduleUri,
          pathName,
          ctx.context,
          undefined,
          parentContextId,
        );
      } catch (error) {
        return captureWaitResult(ctx, error, 'Briand will continue deleting after wallet approval.');
      }
      const byId = new Map(existing.map(row => [row.id, row]));
      const missingRecordIds = targetIds.filter(id => !byId.has(id));
      if (missingRecordIds.length) {
        return {
          result: {
            status: 'record_not_found',
            missingRecordIds,
            message: 'Read the collection with module_records to get exact existing recordIds.',
          },
        };
      }
      const key = createHash('sha256')
        .update('delete:' + canonicalJson({ moduleUri, pathName, parentContextId, targetIds }))
        .digest('hex');
      const candidates: CaptureInput['candidates'] = targetIds.map(recordId => {
        const row = byId.get(recordId)!;
        return {
          operation: 'delete',
          module: moduleUri,
          path: pathName,
          recordId,
          ...(parentContextId ? { parentContextId } : {}),
          data: row.data,
          excerpt: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : ctx.input.text,
          confidence: 1,
          ambiguous: false,
        };
      });
      try {
        return { result: (await ctx.saveRecords(key, candidates, { preVetted: ctx.inTurnPreVetted })).result };
      } catch (error) {
        return captureWaitResult(ctx, error, 'Briand is waiting for owner confirmation before deleting these records.');
      }
    },
  );
}

export function buildRecordWriteTools(ctx: ChatTurnContext): InferenceTool[] {
  return [buildRecordsSaveTool(ctx), buildRecordsUpdateTool(ctx), buildRecordsDeleteTool(ctx)];
}
