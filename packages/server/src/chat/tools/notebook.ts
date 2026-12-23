import { createHash } from 'node:crypto';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { detectCredentialLeak } from '@briand/shared/memory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { JobExecutionError, JobWaitError } from '../../background-job-runner.js';
import type { InferenceTool } from '../../inference.js';
import { requestedNotebookWrite } from '../intent.js';
import { type ChatTurnContext, defineChatTool } from '../types.js';

function captureNotebookWait(ctx: ChatTurnContext, error: unknown, message: string) {
  if (!(error instanceof JobWaitError)) throw error;
  ctx.waits.push(error);
  return {
    result: {
      status: error.status,
      message,
      ...(isRecord(error.result) ? error.result : {}),
    },
  };
}

function userTurnText(ctx: ChatTurnContext): string {
  return [ctx.input.text, ...(ctx.state.appliedSteerings ?? []).map(item => item.text)].filter(Boolean).join('\n');
}

async function ensureNotebookAccess(
  ctx: ChatTurnContext,
  waitMessage: string,
  toolMessage: string,
): Promise<{ result: { status: 'waiting_permission'; message: string } } | undefined> {
  const accessNow = await ctx.getAccessStatus();
  if (accessNow.modules?.includes(NOTEBOOK_PROTOCOL_URI)) return undefined;
  ctx.waits.push(
    new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', waitMessage, {
      permissionRequest: { modules: [NOTEBOOK_PROTOCOL_URI], access: 'write' },
    }),
  );
  return { result: { status: 'waiting_permission', message: toolMessage } };
}

function summarizeNotebookPage(page: BackgroundDataRecord) {
  return { id: page.id, contextId: page.contextId, title: page.data.title, updatedAt: page.updatedAt };
}

function buildNotebookReadTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'notebook_read',
    'List notebooks and pages in the user’s Enbox Notebook (compatible with notesd), or read the full decrypted Markdown body of a page by pageContextId.',
    {
      notebookContextId: {
        type: 'string',
        maxLength: 300,
        description: 'Optional notebook contextId to list pages inside.',
      },
      pageContextId: {
        type: 'string',
        maxLength: 600,
        description: 'Optional page contextId (<notebookId>/<pageId>) to read its full Markdown body.',
      },
      query: {
        type: 'string',
        maxLength: 200,
        description: 'Optional case-insensitive filter over notebook names or page titles.',
      },
    },
    [],
    async args => {
      try {
        const accessWait = await ensureNotebookAccess(
          ctx,
          'Allow Notebook access so Briand can read your notes.',
          'Briand will read your Notebook after wallet approval.',
        );
        if (accessWait) return accessWait;
        const pageContextId = typeof args.pageContextId === 'string' ? args.pageContextId.trim() : '';
        if (pageContextId) {
          const res = await ctx.workspace.data(ctx.owner, { operation: 'notebook-read', pageContextId }, ctx.context);
          return {
            result: {
              status: 'ok',
              pageContextId,
              text: res.notebookPage?.text ?? '',
              deltaCount: res.notebookPage?.deltaCount ?? 0,
            },
          };
        }
        const queryText = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const nbId = typeof args.notebookContextId === 'string' ? args.notebookContextId.trim() : '';
        if (nbId) {
          const pages = await ctx.workspace.capture.records(
            ctx.owner,
            NOTEBOOK_PROTOCOL_URI,
            'notebook/page',
            ctx.context,
            undefined,
            nbId,
          );
          const activePages = pages
            .filter(p => !p.data.trashedAt)
            .filter(
              p =>
                !queryText ||
                String(p.data.title ?? '')
                  .toLowerCase()
                  .includes(queryText),
            );
          return {
            result: {
              status: 'ok',
              notebookContextId: nbId,
              pages: activePages.slice(0, 50).map(summarizeNotebookPage),
            },
          };
        }
        const notebooks = await ctx.workspace.capture.records(
          ctx.owner,
          NOTEBOOK_PROTOCOL_URI,
          'notebook',
          ctx.context,
        );
        const out: Array<{
          id: string;
          contextId?: string;
          name: unknown;
          pages: Array<{ id: string; contextId?: string; title: unknown; updatedAt: string }>;
        }> = [];
        for (const nb of notebooks.slice(0, 15)) {
          const pages = nb.contextId
            ? await ctx.workspace.capture.records(
                ctx.owner,
                NOTEBOOK_PROTOCOL_URI,
                'notebook/page',
                ctx.context,
                undefined,
                nb.contextId,
              )
            : [];
          const activePages = pages
            .filter(p => !p.data.trashedAt)
            .filter(
              p =>
                !queryText ||
                String(p.data.title ?? '')
                  .toLowerCase()
                  .includes(queryText) ||
                String(nb.data.name ?? '')
                  .toLowerCase()
                  .includes(queryText),
            );
          if (
            !queryText ||
            String(nb.data.name ?? '')
              .toLowerCase()
              .includes(queryText) ||
            activePages.length > 0
          ) {
            out.push({
              id: nb.id,
              contextId: nb.contextId,
              name: nb.data.name,
              pages: activePages.slice(0, 25).map(summarizeNotebookPage),
            });
          }
        }
        return { result: { status: 'ok', notebooks: out } };
      } catch (error) {
        return captureNotebookWait(ctx, error, 'Briand needs wallet access to read your Notebook.');
      }
    },
  );
}

function buildNotebookWriteTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'notebook_write',
    'Create a new page or append/replace Markdown text on an existing page in the user’s Enbox Notebook using native @enbox/crdt/yjs1 deltas (100% interoperable with notesd). For create, pass title and text (and optional notebookContextId); for append or replace, pass pageContextId from notebook_read and text.',
    {
      mode: {
        type: 'string',
        enum: ['create', 'append', 'replace'],
        description: 'create a new page, append text to an existing page, or replace an existing page body.',
      },
      title: { type: 'string', maxLength: 200, description: 'Required when mode is "create".' },
      notebookContextId: {
        type: 'string',
        maxLength: 300,
        description:
          'Optional notebook contextId for mode "create". Defaults to the existing notebook or creates "Notes".',
      },
      pageContextId: {
        type: 'string',
        maxLength: 600,
        description: 'Required when mode is "append" or "replace".',
      },
      text: { type: 'string', maxLength: 500000, description: 'Markdown content to write or append.' },
    },
    ['mode', 'text'],
    async args => {
      const mode = args.mode === 'append' || args.mode === 'replace' ? args.mode : 'create';
      const text = typeof args.text === 'string' ? args.text : '';
      const rawTitle = typeof args.title === 'string' ? args.title.trim() : '';

      if (detectCredentialLeak(text).leaked || (rawTitle && detectCredentialLeak(rawTitle).leaked)) {
        throw new JobExecutionError(
          'CREDENTIAL_BLOCKED',
          'Authentication secrets cannot be saved in notebook pages.',
          false,
        );
      }

      if (ctx.context.lease.job.origin?.channel === 'mcp') {
        return {
          result: {
            status: 'notebook_write_forbidden',
            message: 'Connected tools cannot modify Notebook pages directly.',
          },
        };
      }

      const turnText = userTurnText(ctx);
      if (!requestedNotebookWrite(turnText, mode)) {
        return {
          result: {
            status: mode === 'replace' ? 'confirmation_required' : 'no_notebook_write_requested',
            message:
              mode === 'replace'
                ? 'Replacing an entire notebook page requires an explicit user request to overwrite or rewrite the page. Ask the user to confirm before replacing existing content.'
                : 'Offer to save a note in Notebook if helpful, and wait for an explicit user request before writing.',
          },
        };
      }

      const opHash = createHash('sha256').update(canonicalJson(args)).digest('hex').slice(0, 24);
      const currentPass = (ctx.state.passes?.length ?? 0) + 1;
      const recordedWrites = ctx.state.notebookWrites ?? {};
      const exactPrior = recordedWrites[opHash];
      if (exactPrior) {
        return {
          result: {
            ...exactPrior.result,
            status: 'already_saved',
            message: 'This notebook update was already saved earlier in this turn.',
          },
        };
      }
      if (ctx.state.resumedFromWait) {
        const pageContextIdArg = typeof args.pageContextId === 'string' ? args.pageContextId.trim() : '';
        const normalizedTitle = (rawTitle || 'Untitled note').toLowerCase();
        const priorFromEarlierPass = Object.values(recordedWrites).find(entry => {
          if (entry.pass >= currentPass) return false;
          if (mode === 'append' && entry.mode === 'append' && pageContextIdArg) {
            return entry.pageContextId === pageContextIdArg;
          }
          if (mode === 'create' && entry.mode === 'create') {
            return (entry.title ?? '').toLowerCase() === normalizedTitle;
          }
          if (mode === 'replace' && entry.mode === 'replace' && pageContextIdArg) {
            return entry.pageContextId === pageContextIdArg;
          }
          return false;
        });
        if (priorFromEarlierPass) {
          return {
            result: {
              ...priorFromEarlierPass.result,
              status: 'already_saved',
              message: 'This notebook update was already saved before the turn resumed; do not duplicate it.',
            },
          };
        }
      }

      try {
        const policy = (await ctx.workspace.capture.policies(ctx.owner, ctx.context)).find(
          entry => entry.module === NOTEBOOK_PROTOCOL_URI,
        );
        if (policy?.mode === 'disabled') {
          return {
            result: {
              status: 'disabled',
              message: 'Notebook saving is disabled in the user’s collection settings.',
            },
          };
        }
        if (policy?.mode === 'review') {
          return {
            result: {
              status: 'review_required',
              message:
                'Notebook saving is set to review-only in the user’s settings. Present the drafted note in your reply instead of writing directly.',
            },
          };
        }

        const accessWait = await ensureNotebookAccess(
          ctx,
          'Allow Notebook access so Briand can save notes compatible with notesd.',
          'Briand will save this note after wallet approval for Notebook.',
        );
        if (accessWait) return accessWait;

        if (mode === 'create') {
          const title = rawTitle ? rawTitle.slice(0, 200) : 'Untitled note';
          let nbContextId =
            typeof args.notebookContextId === 'string' && args.notebookContextId.trim()
              ? args.notebookContextId.trim()
              : '';
          if (!nbContextId) {
            const notebooks = await ctx.workspace.capture.records(
              ctx.owner,
              NOTEBOOK_PROTOCOL_URI,
              'notebook',
              ctx.context,
            );
            if (notebooks.length > 0 && notebooks[0].contextId) {
              nbContextId = notebooks[0].contextId;
            } else {
              const createdNb = await ctx.workspace.data(
                ctx.owner,
                {
                  operation: 'commit',
                  module: NOTEBOOK_PROTOCOL_URI,
                  path: 'notebook',
                  operationId: `notebook-default:${ctx.context.lease.job.id}:${opHash}`,
                  data: { name: 'Notes' },
                },
                ctx.context,
              );
              nbContextId = createdNb.recordId!;
            }
          }
          const createdPage = await ctx.workspace.data(
            ctx.owner,
            {
              operation: 'commit',
              module: NOTEBOOK_PROTOCOL_URI,
              path: 'notebook/page',
              parentContextId: nbContextId,
              operationId: `notebook-page:${ctx.context.lease.job.id}:${opHash}`,
              data: { title },
            },
            ctx.context,
          );
          const pageContextId = `${nbContextId}/${createdPage.recordId!}`;
          const deltaRes = await ctx.workspace.data(
            ctx.owner,
            {
              operation: 'notebook-write',
              operationId: `notebook-delta:${ctx.context.lease.job.id}:${opHash}`,
              pageContextId,
              mode: 'create',
              text,
            },
            ctx.context,
          );
          const resultPayload = {
            status: 'saved',
            notebookContextId: nbContextId,
            pageId: createdPage.recordId,
            pageContextId,
            title,
            deltaRecordId: deltaRes.notebookPage?.deltaRecordId,
          };
          (ctx.state.notebookWrites ??= {})[opHash] = {
            mode,
            pageContextId,
            title,
            pass: currentPass,
            result: resultPayload,
          };
          ctx.persist('notebook_written');
          return { result: resultPayload };
        }
        const pageContextId = typeof args.pageContextId === 'string' ? args.pageContextId.trim() : '';
        if (!pageContextId || !/^[a-zA-Z0-9]+\/[a-zA-Z0-9]+$/.test(pageContextId)) {
          return {
            result: {
              status: 'invalid_input',
              message: 'Provide a valid pageContextId from notebook_read for append or replace.',
            },
          };
        }
        const deltaRes = await ctx.workspace.data(
          ctx.owner,
          {
            operation: 'notebook-write',
            operationId: `notebook-delta:${ctx.context.lease.job.id}:${opHash}`,
            pageContextId,
            mode,
            text,
          },
          ctx.context,
        );
        const resultPayload = {
          status: 'saved',
          pageContextId,
          deltaCount: deltaRes.notebookPage?.deltaCount,
          deltaRecordId: deltaRes.notebookPage?.deltaRecordId,
        };
        (ctx.state.notebookWrites ??= {})[opHash] = {
          mode,
          pageContextId,
          pass: currentPass,
          result: resultPayload,
        };
        ctx.persist('notebook_written');
        return { result: resultPayload };
      } catch (error) {
        return captureNotebookWait(ctx, error, 'Briand will save this note after wallet approval for Notebook.');
      }
    },
  );
}

export function buildNotebookTools(ctx: ChatTurnContext): InferenceTool[] {
  return [buildNotebookReadTool(ctx), buildNotebookWriteTool(ctx)];
}
