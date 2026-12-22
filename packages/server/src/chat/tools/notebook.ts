import { createHash } from 'node:crypto';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { canonicalJson } from '@briand/shared/record-schema';
import { JobWaitError } from '../../background-job-runner.js';
import type { InferenceTool } from '../../inference.js';
import { type ChatTurnContext, defineChatTool } from '../types.js';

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
      const notebooks = await ctx.workspace.capture.records(ctx.owner, NOTEBOOK_PROTOCOL_URI, 'notebook', ctx.context);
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
      const accessWait = await ensureNotebookAccess(
        ctx,
        'Allow Notebook access so Briand can save notes compatible with notesd.',
        'Briand will save this note after wallet approval for Notebook.',
      );
      if (accessWait) return accessWait;
      const opHash = createHash('sha256').update(canonicalJson(args)).digest('hex').slice(0, 24);
      if (mode === 'create') {
        const title =
          typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 200) : 'Untitled note';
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
        return {
          result: {
            status: 'saved',
            notebookContextId: nbContextId,
            pageId: createdPage.recordId,
            pageContextId,
            title,
            deltaRecordId: deltaRes.notebookPage?.deltaRecordId,
          },
        };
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
      return {
        result: {
          status: 'saved',
          pageContextId,
          deltaCount: deltaRes.notebookPage?.deltaCount,
          deltaRecordId: deltaRes.notebookPage?.deltaRecordId,
        },
      };
    },
  );
}

export function buildNotebookTools(ctx: ChatTurnContext): InferenceTool[] {
  return [buildNotebookReadTool(ctx), buildNotebookWriteTool(ctx)];
}
