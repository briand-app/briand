import {
  type AttachmentRef,
  attachmentFilename,
  isTextAttachment,
  MAX_CODE_TEXT_ATTACHMENT_BYTES,
} from '@briand/shared/attachments';
import { scrubSecretFields } from '@briand/shared/memory';
import { captureReadablePaths } from '@briand/shared/module-directory';
import { isRecord, validRecordParent } from '@briand/shared/record-schema';
import { JobExecutionError } from '../../background-job-runner.js';
import { isRetryableSandboxStartupError, isSandboxAbortError } from '../../code-sandbox.js';
import type { InferenceTool } from '../../inference.js';
import { captureToolWait, type ChatTurnContext, defineChatTool } from '../types.js';

const MAX_CODE_RUNS_PER_TURN = 4;
const DEFAULT_SANDBOX_STARTUP_RETRY_DELAYS_MS: readonly number[] = [100, 250];
const BLOCKED_COLLECTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function abortReasonOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReasonOf(signal));
  const delayMs = Math.max(0, Math.floor(ms));
  if (delayMs === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReasonOf(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface SandboxCollectionRecord {
  id: string;
  contextId?: string;
  parentContextId?: string;
  createdAt: string;
  updatedAt: string;
  data: Record<string, unknown>;
}

async function loadSandboxCollections(
  ctx: ChatTurnContext,
  rawCollections: unknown,
): Promise<{ ok: true; collections: Record<string, SandboxCollectionRecord[]> } | { ok: false; result: unknown }> {
  const loadedCollections: Record<string, SandboxCollectionRecord[]> = {};
  if (!Array.isArray(rawCollections) || !rawCollections.length) {
    return { ok: true, collections: loadedCollections };
  }
  const dir = await ctx.getDirectory();
  for (const item of rawCollections) {
    if (
      !isRecord(item) ||
      typeof item.key !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(item.key) ||
      BLOCKED_COLLECTION_KEYS.has(item.key) ||
      typeof item.module !== 'string' ||
      typeof item.path !== 'string'
    ) {
      return {
        ok: false,
        result: {
          status: 'invalid_input',
          message: 'Each collection needs a valid key, module URI, and path.',
        },
      };
    }
    const entry = dir.find(d => d.bundle.definition.module === item.module);
    if (!entry || !captureReadablePaths(entry.bundle).some(p => p.path === item.path)) {
      return {
        ok: false,
        result: {
          status: 'unknown_collection',
          message: `Choose a readable collection from module_directory for ${item.key}.`,
        },
      };
    }
    if (!validRecordParent(item.path, item.parentContextId)) {
      return {
        ok: false,
        result: {
          status: 'parent_required',
          message: `Provide parentContextId for ${item.key} (${item.path}).`,
        },
      };
    }
    try {
      const rows = await ctx.workspace.capture.records(
        ctx.owner,
        item.module,
        item.path,
        ctx.context,
        undefined,
        typeof item.parentContextId === 'string' ? item.parentContextId : undefined,
        { maxRecords: 500, truncate: true },
      );
      loadedCollections[item.key] = rows.map(row => ({
        id: row.id,
        ...(row.contextId ? { contextId: row.contextId } : {}),
        ...(row.parentContextId ? { parentContextId: row.parentContextId } : {}),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        data: scrubSecretFields(row.data),
      }));
    } catch (error) {
      return {
        ok: false,
        result: captureToolWait(ctx, error, 'Briand will run this calculation once wallet read approval is granted.', {
          includeResult: false,
        }).result,
      };
    }
  }
  return { ok: true, collections: loadedCollections };
}

async function loadSandboxAttachments(
  ctx: ChatTurnContext,
  rawAttachmentIds: unknown,
): Promise<
  { ok: true; files: Array<{ name: string; content: string; recordId: string }> } | { ok: false; result: unknown }
> {
  const loadedFiles: Array<{ name: string; content: string; recordId: string }> = [];
  if (!Array.isArray(rawAttachmentIds) || !rawAttachmentIds.length) {
    return { ok: true, files: loadedFiles };
  }
  const usedNames = new Set<string>();
  for (const [idx, rawId] of rawAttachmentIds.entries()) {
    const id = String(rawId ?? '').trim();
    const ref = ctx.knownAttachments.get(id);
    if (!ref) {
      return {
        ok: false,
        result: {
          status: 'attachment_not_found',
          message: `Attachment ${id} was not found in this conversation.`,
        },
      };
    }
    if (!isTextAttachment(ref.mimeType, ref.filename)) {
      return {
        ok: false,
        result: {
          status: 'unsupported_attachment',
          message: `${ref.filename} is ${ref.mimeType}; run_code reads UTF-8 CSV, JSON, Markdown, ICS, or plain text files.`,
        },
      };
    }
    let loaded;
    try {
      loaded = await ctx.workspace.data(
        ctx.owner,
        {
          operation: 'attachment',
          recordId: ref.recordId,
          rawTextMaxBytes: MAX_CODE_TEXT_ATTACHMENT_BYTES,
        },
        ctx.context,
      );
    } catch (error) {
      return {
        ok: false,
        result: captureToolWait(ctx, error, 'Briand needs wallet access to read the attached file.').result,
      };
    }
    if (loaded.attachment?.text === undefined) {
      return {
        ok: false,
        result: {
          status: 'unsupported_attachment',
          message: `Could not read UTF-8 text from ${ref.filename}.`,
        },
      };
    }
    const base =
      attachmentFilename(ref.filename)
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/^[._]+/, '') || `file-${idx + 1}.txt`;
    let safeName = base.slice(0, 100);
    let suffix = 2;
    while (usedNames.has(safeName)) {
      const dot = base.lastIndexOf('.');
      safeName = (dot > 0 ? `${base.slice(0, dot)}-${suffix}${base.slice(dot)}` : `${base}-${suffix}`).slice(0, 100);
      suffix++;
    }
    usedNames.add(safeName);
    loadedFiles.push({ name: safeName, content: loaded.attachment.text, recordId: ref.recordId });
  }
  return { ok: true, files: loadedFiles };
}

async function saveSandboxOutputFiles(
  ctx: ChatTurnContext,
  files: ReadonlyArray<{ filename: string; mimeType: string; data: string }>,
  runIdx: number,
): Promise<
  | { ok: true; files: Array<{ recordId: string; filename: string; mimeType: string; size: number }> }
  | { ok: false; result: Record<string, unknown> }
> {
  const savedFiles: Array<{ recordId: string; filename: string; mimeType: string; size: number }> = [];
  const generatedList = (ctx.state.generatedAttachments ??= []);
  for (const [fileIdx, file] of files.entries()) {
    let written;
    try {
      written = await ctx.workspace.data(
        ctx.owner,
        {
          operation: 'write-attachment',
          operationId: `code-output:${ctx.context.lease.job.id}:${runIdx}:${fileIdx}`,
          filename: file.filename,
          mimeType: file.mimeType,
          data: file.data,
        },
        ctx.context,
      );
    } catch (error) {
      if (savedFiles.length) ctx.persist('answering');
      ctx.noteStep(`code-${runIdx}`, 'Waiting for wallet access', 'failed', 'answering');
      return {
        ok: false,
        result: captureToolWait(ctx, error, 'Briand needs wallet access to save the generated file.', {
          mutation: true,
        }).result,
      };
    }
    if (!written.attachmentRef) {
      ctx.noteStep(`code-${runIdx}`, 'Calculation output save failed', 'failed', 'answering');
      throw new JobExecutionError(
        'ATTACHMENT_WRITE_UNCONFIRMED',
        'A generated file could not be saved to your wallet.',
      );
    }
    const ref: AttachmentRef = {
      recordId: written.attachmentRef.recordId,
      filename: written.attachmentRef.filename,
      mimeType: written.attachmentRef.mimeType,
      size: written.attachmentRef.size,
      sha256: written.attachmentRef.sha256,
      analysis: {
        status: 'ready',
        text: `Generated file ${written.attachmentRef.filename}`,
        coverage: 'Generated file saved encrypted in your Enbox wallet.',
      },
    };
    generatedList.push(ref);
    ctx.knownAttachments.set(ref.recordId, ref);
    savedFiles.push({
      recordId: ref.recordId,
      filename: ref.filename,
      mimeType: ref.mimeType,
      size: ref.size,
    });
  }
  ctx.persist('answering');
  return { ok: true, files: savedFiles };
}

/** Builds the isolated code-sandbox tool (`run_code`) when `ctx.options.codeSandbox` is configured. */
export function buildCodeSandboxTools(ctx: ChatTurnContext): InferenceTool[] {
  const sandbox = ctx.options.codeSandbox;
  if (!sandbox) return [];
  return [
    defineChatTool(
      'run_code',
      'Execute isolated JavaScript (no network access) for exact calculations, statistics, full parsing of uploaded CSV/JSON/Markdown/ICS/text attachments (pass recordIds in attachmentIds), multi-record collection analysis (pass collections to load up to 500 records per key as input.collections[key]), and exporting CSV/JSON/Markdown/ICS files via writeFile(filename, content). Output files save encrypted to the user’s wallet and attach directly to your reply.',
      {
        code: {
          type: 'string',
          minLength: 1,
          maxLength: 24_000,
          description:
            'JavaScript body returning a summary value (use input.collections, input.params, readCsv/readJson/readTextFile, csv.parse/stringify, stats, writeFile).',
        },
        purpose: { type: 'string', maxLength: 120, description: 'Short label shown while running.' },
        collections: {
          type: 'array',
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', minLength: 1, maxLength: 64 },
              module: { type: 'string' },
              path: { type: 'string' },
              parentContextId: { type: 'string' },
            },
            required: ['key', 'module', 'path'],
            additionalProperties: false,
          },
        },
        attachmentIds: {
          type: 'array',
          maxItems: 4,
          items: { type: 'string', minLength: 1, maxLength: 200 },
        },
        params: { type: 'object', description: 'Optional JSON parameters exposed as input.params.' },
      },
      ['code'],
      async (args, toolContext) => {
        const runCount = ctx.state.codeRunCount ?? 0;
        if (runCount >= MAX_CODE_RUNS_PER_TURN) {
          return {
            result: {
              status: 'limit_reached',
              message: `At most ${MAX_CODE_RUNS_PER_TURN} code calculations can run in one reply.`,
            },
          };
        }
        const code = typeof args.code === 'string' ? args.code : '';
        if (!code.trim()) {
          return { result: { status: 'invalid_input', message: 'Provide non-empty JavaScript code.' } };
        }

        const collectionsRes = await loadSandboxCollections(ctx, args.collections);
        if (!collectionsRes.ok) return { result: collectionsRes.result };

        const attachmentsRes = await loadSandboxAttachments(ctx, args.attachmentIds);
        if (!attachmentsRes.ok) return { result: attachmentsRes.result };

        const runIdx = runCount + 1;
        const stepLabel =
          typeof args.purpose === 'string' && args.purpose.trim()
            ? args.purpose.trim().slice(0, 80)
            : 'Running calculation';
        const signal = toolContext?.signal;
        if (signal?.aborted) {
          throw abortReasonOf(signal);
        }
        ctx.noteStep(`code-${runIdx}`, stepLabel, 'running', 'answering');

        const sandboxInput = {
          code,
          data: {
            collections: collectionsRes.collections,
            params: isRecord(args.params) ? args.params : {},
          },
          files: attachmentsRes.files.map(file => ({ name: file.name, content: file.content })),
        };
        const retryDelaysMs = ctx.options.codeSandboxRetryDelaysMs ?? DEFAULT_SANDBOX_STARTUP_RETRY_DELAYS_MS;
        const maxAttempts = retryDelaysMs.length + 1;
        let sandboxOutput;
        for (let attempt = 1; ; attempt++) {
          if (signal?.aborted) {
            throw abortReasonOf(signal);
          }
          try {
            sandboxOutput = await sandbox.run(sandboxInput, signal);
            break;
          } catch (error) {
            if (signal?.aborted || isSandboxAbortError(error)) {
              if (!signal?.aborted) {
                ctx.noteStep(`code-${runIdx}`, 'Calculation cancelled', 'failed', 'answering');
              }
              throw signal?.aborted ? abortReasonOf(signal) : error;
            }
            if (isRetryableSandboxStartupError(error)) {
              if (attempt < maxAttempts) {
                await waitWithAbort(retryDelaysMs[attempt - 1] ?? 0, signal);
                continue;
              }
              ctx.noteStep(`code-${runIdx}`, 'Calculation temporarily unavailable', 'failed', 'answering');
              throw error;
            }
            ctx.state.codeRunCount = runIdx;
            ctx.noteStep(`code-${runIdx}`, 'Calculation failed', 'failed', 'answering');
            throw error;
          }
        }
        ctx.state.codeRunCount = runIdx;

        let savedFiles: Array<{ recordId: string; filename: string; mimeType: string; size: number }> = [];
        if (sandboxOutput.ok && sandboxOutput.files.length) {
          const savedRes = await saveSandboxOutputFiles(ctx, sandboxOutput.files, runIdx);
          if (!savedRes.ok) return { result: savedRes.result };
          savedFiles = savedRes.files;
        }

        ctx.noteStep(
          `code-${runIdx}`,
          sandboxOutput.ok ? stepLabel : 'Calculation error',
          sandboxOutput.ok ? 'completed' : 'failed',
          'answering',
        );
        return {
          result: {
            status: sandboxOutput.ok ? 'ok' : 'error',
            stdout: sandboxOutput.stdout.slice(0, 8_000),
            stderr: sandboxOutput.stderr.slice(0, 4_000),
            ...(sandboxOutput.result !== undefined ? { result: sandboxOutput.result } : {}),
            ...(sandboxOutput.error ? { error: sandboxOutput.error } : {}),
            ...(attachmentsRes.files.length
              ? { inputFiles: attachmentsRes.files.map(f => ({ name: f.name, recordId: f.recordId })) }
              : {}),
            ...(savedFiles.length
              ? {
                  files: savedFiles,
                  note: 'Files are saved encrypted in the user’s wallet and attached directly to your reply. Do not emit Markdown image syntax or synthetic URLs.',
                }
              : {}),
            durationMs: sandboxOutput.durationMs,
          },
        };
      },
    ),
  ];
}
