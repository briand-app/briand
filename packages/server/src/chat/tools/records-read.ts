import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { scrubSecretFields } from '@briand/shared/memory';
import { captureReadablePaths } from '@briand/shared/module-directory';
import { recordTitle } from '@briand/shared/record-display';
import { validRecordParent } from '@briand/shared/record-schema';
import { summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import { parseTemporalBound, type RecordSortOrder } from '@briand/shared/record-temporal';
import { JobWaitError } from '../../background-job-runner.js';
import type { InferenceTool } from '../../inference.js';
import { hybridSearchRecords } from '../../memory-embeddings.js';
import { chatModuleDirectory, MAX_BATCH_DESCRIBE_PATHS, MAX_DIRECTORY_PAGE_SIZE } from '../directory.js';
import { type ChatTurnContext, defineChatTool } from '../types.js';

function captureReadWait(ctx: ChatTurnContext, error: unknown, message: string) {
  if (!(error instanceof JobWaitError)) throw error;
  ctx.waits.push(error);
  return { result: { status: error.status, message } };
}

function buildModuleDirectoryTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'module_directory',
    'Find where data belongs. Search with the kind of thing being saved (for example "bill", "budget", "workout"), or omit the query to list collections by category (paginated via limit/cursor for large directories). Results include notes on what each collection is not for. Supply an exact module URI to see its paths, parent requirements, and (for collections with 1–2 writable paths) inline record schemas; pass path or paths[] (up to 8 paths) together with module to inspect multi-path schemas in one call. A live record operation verifies current access.',
    {
      query: { type: 'string' },
      module: { type: 'string' },
      path: { type: 'string' },
      paths: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_BATCH_DESCRIBE_PATHS,
        items: { type: 'string', maxLength: 256 },
      },
      limit: { type: 'integer', minimum: 1, maximum: MAX_DIRECTORY_PAGE_SIZE },
      cursor: { type: 'string', maxLength: 32 },
    },
    [],
    async args => {
      const [dir, access] = await Promise.all([ctx.getDirectory(), ctx.getAccessStatus()]);
      const moduleArg = typeof args.module === 'string' ? args.module.trim() : '';
      const matched = moduleArg ? dir.find(entry => entry.bundle.definition.module === moduleArg) : undefined;
      const trustedResult = moduleArg
        ? !matched || matched.bundle.source === 'catalog'
        : !dir.some(entry => entry.bundle.source !== 'catalog');
      return { result: chatModuleDirectory(dir, access.modules ?? [], args), trustedResult };
    },
  );
}

function buildModuleRecordsTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'module_records',
    'Read or search an existing collection in the user’s DWN using hybrid keyword + semantic matching and optional date bounds. For a nested path, use the contextId of its parent record. Never call this on an unauthorized collection just to check for duplicates before saving—call records_save directly instead. Only call this on an unauthorized collection when the user explicitly asked to view, search, update, or remove their existing records.',
    {
      module: { type: 'string' },
      path: { type: 'string' },
      parentContextId: { type: 'string' },
      query: {
        type: 'string',
        maxLength: 300,
        description: 'Optional keyword or natural-language semantic search query over records.',
      },
      since: {
        type: 'string',
        maxLength: 64,
        description: 'Optional inclusive lower date bound (YYYY-MM-DD or ISO-8601).',
      },
      until: {
        type: 'string',
        maxLength: 64,
        description: 'Optional inclusive upper date bound (YYYY-MM-DD or ISO-8601).',
      },
      sort: {
        type: 'string',
        enum: ['recent', 'oldest'],
        description: 'Optional chronological sort order (undated records last).',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Maximum matching records to return (default 25).',
      },
    },
    ['module', 'path'],
    async args => {
      const module = String(args.module);
      const pathName = String(args.path);
      const item = (await ctx.getDirectory()).find(entry => entry.bundle.definition.module === module);
      if (!item || !captureReadablePaths(item.bundle).some(path => path.path === pathName)) {
        return {
          result: { status: 'unknown_collection', message: 'Choose a collection from module_directory.' },
        };
      }
      if (!validRecordParent(pathName, args.parentContextId)) {
        return {
          result: { status: 'parent_required', message: 'Select the parent record using module_records.' },
        };
      }
      const sinceBound = parseTemporalBound(args.since, 'start');
      if (!sinceBound.ok) return { result: { status: 'invalid_arguments', message: sinceBound.message } };
      const untilBound = parseTemporalBound(args.until, 'end');
      if (!untilBound.ok) return { result: { status: 'invalid_arguments', message: untilBound.message } };
      if (sinceBound.ms !== undefined && untilBound.ms !== undefined && sinceBound.ms > untilBound.ms) {
        return {
          result: { status: 'invalid_arguments', message: 'since must be earlier than or equal to until.' },
        };
      }
      const sort: RecordSortOrder | undefined =
        args.sort === 'recent' || args.sort === 'oldest' ? args.sort : undefined;
      const queryText = typeof args.query === 'string' ? args.query.trim() : '';
      const limit =
        typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 25;
      try {
        const records = await ctx.workspace.capture.records(
          ctx.owner,
          module,
          pathName,
          ctx.context,
          undefined,
          args.parentContextId as string | undefined,
        );
        const scrubbed = records.map(row => ({ ...row, data: scrubSecretFields(row.data) }));
        const matched = await hybridSearchRecords({
          ownerDid: ctx.owner,
          rows: scrubbed,
          protocol: module,
          path: pathName,
          bundleLabel: item.bundle.label,
          query: queryText,
          sinceMs: sinceBound.ms,
          untilMs: untilBound.ms,
          sort,
          limit,
          semanticIndex: ctx.options.semanticIndex,
          signal: ctx.context.signal,
        });
        for (const row of matched.slice(0, 12)) {
          ctx.recordReferenced({
            module,
            moduleLabel: item.bundle.label,
            path: pathName,
            recordId: row.id,
            ...(recordTitle(row.data) ? { title: String(recordTitle(row.data)).slice(0, 120) } : {}),
            action: 'read',
          });
        }
        return {
          result: {
            records: matched.slice(0, limit),
            total: matched.length,
            collectionTotal: records.length,
            incomplete: matched.length > limit,
          },
        };
      } catch (error) {
        return captureReadWait(
          ctx,
          error,
          `${item.bundle.label} is not authorized in the user’s wallet yet. If you only wanted to check for duplicates before saving new records, proceed with records_save directly—Briand will show your results and proposed records first, ask for wallet access only if the user approves, and deduplicate automatically before writing. Otherwise, briefly explain inline in your reply why you need access to ${item.bundle.label} so the user understands before clicking Allow access.`,
        );
      }
    },
  );
}

function buildFilesSearchTool(ctx: ChatTurnContext): InferenceTool {
  return defineChatTool(
    'files_search',
    'Search metadata (name, mediaType, description, notes, tags) for files saved in the user’s Enbox Files collection using keyword and semantic matching. Never reads raw file bytes.',
    {
      query: {
        type: 'string',
        maxLength: 300,
        description: 'Optional keyword or natural-language search query over file metadata.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: 'Maximum files to return (default 15).',
      },
    },
    [],
    async args => {
      const queryText = typeof args.query === 'string' ? args.query.trim() : '';
      const limit =
        typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 15;
      try {
        const rows = await ctx.workspace.capture.records(ctx.owner, FILES_PROTOCOL_URI, 'file', ctx.context);
        const scrubbed = rows.map(row => ({ ...row, data: scrubSecretFields(row.data) }));
        const matched = await hybridSearchRecords({
          ownerDid: ctx.owner,
          rows: scrubbed,
          protocol: FILES_PROTOCOL_URI,
          path: 'file',
          bundleLabel: 'Files',
          query: queryText,
          lexicalFields: row => [
            summarizeRecordForEmbedding({ protocol: FILES_PROTOCOL_URI, path: 'file', data: row.data }, 'Files'),
            JSON.stringify(row.data),
          ],
          limit,
          semanticIndex: ctx.options.semanticIndex,
          signal: ctx.context.signal,
        });
        const slicedFiles = matched.slice(0, limit);
        for (const row of slicedFiles.slice(0, 8)) {
          ctx.recordReferenced({
            module: FILES_PROTOCOL_URI,
            moduleLabel: 'Files',
            path: 'file',
            recordId: row.id,
            ...(typeof row.data.name === 'string' && row.data.name.trim()
              ? { title: row.data.name.trim().slice(0, 120) }
              : {}),
            action: 'read',
          });
        }
        return {
          result: {
            files: slicedFiles.map(row => ({
              recordId: row.id,
              name: typeof row.data.name === 'string' ? row.data.name : undefined,
              mediaType: typeof row.data.mediaType === 'string' ? row.data.mediaType : undefined,
              byteLength: typeof row.data.byteLength === 'number' ? row.data.byteLength : undefined,
              description: typeof row.data.description === 'string' ? row.data.description : undefined,
              notes: typeof row.data.notes === 'string' ? row.data.notes : undefined,
              tags: Array.isArray(row.data.tags) ? row.data.tags : undefined,
              updatedAt: row.updatedAt,
            })),
            total: matched.length,
            collectionTotal: rows.length,
          },
        };
      } catch (error) {
        return captureReadWait(
          ctx,
          error,
          'Files is not authorized in the user’s wallet yet. Briefly explain inline why you need access to Files before the user approves.',
        );
      }
    },
  );
}

export function buildRecordReadTools(ctx: ChatTurnContext): InferenceTool[] {
  return [buildModuleDirectoryTool(ctx), buildModuleRecordsTool(ctx), buildFilesSearchTool(ctx)];
}
