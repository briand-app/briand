import type { DirectoryModule } from '@briand/shared/module-directory';
import type { InferenceTool } from '../../inference.js';
import type { ChatTurnContext } from '../types.js';
import { buildAppTools } from './apps.js';
import { buildCodeSandboxTools } from './code-sandbox.js';
import { buildMediaTools } from './media.js';
import { buildNotebookTools } from './notebook.js';
import { buildRecordReadTools } from './records-read.js';
import { buildRecordWriteTools } from './records-write.js';
import { buildRoutineTools } from './routines.js';

/** Assembles chat tools for a single inference pass, omitting mutation tools on finishing passes. */
export function buildChatTools(
  ctx: ChatTurnContext,
  options?: { finishing?: boolean; omitAppBuild?: boolean; omitMediaGen?: boolean },
): InferenceTool[] {
  const finishing = options?.finishing === true;
  const omitMediaGen = options?.omitMediaGen === true || finishing;
  return [
    ...buildRecordReadTools(ctx),
    ...(finishing ? [] : buildRecordWriteTools(ctx)),
    ...buildNotebookTools(ctx, { omitWrite: finishing }),
    ...buildRoutineTools(ctx),
    ...buildAppTools(ctx, { omitAppBuild: options?.omitAppBuild }),
    ...buildCodeSandboxTools(ctx),
    ...buildMediaTools(ctx, { omitMediaGen, omitAttachmentInspect: finishing }),
    ...(ctx.options.webFetchTool ? [ctx.options.webFetchTool()] : []),
    ...(ctx.options.searchTools?.() ?? []),
  ];
}

/** Maps a running tool call to a short user-facing activity label without triggering async fetches. */
export function chatToolLabel(
  toolRun: { name: string; arguments: Record<string, unknown> },
  resolvedDirectory?: readonly DirectoryModule[],
): string {
  const uri = toolRun.arguments?.module;
  const collectionLabel =
    typeof uri === 'string'
      ? resolvedDirectory?.find(item => item.bundle.definition.module === uri)?.bundle.label
      : undefined;
  switch (toolRun.name) {
    case 'module_directory':
      return 'Checking your collections';
    case 'module_records':
      return collectionLabel ? `Checking ${collectionLabel}` : 'Reading your records';
    case 'records_save':
      return collectionLabel ? `Saving to ${collectionLabel}` : 'Saving records';
    case 'records_update':
      return collectionLabel ? `Updating ${collectionLabel}` : 'Updating records';
    case 'records_delete':
      return collectionLabel ? `Removing from ${collectionLabel}` : 'Removing records';
    case 'run_code':
      return typeof toolRun.arguments?.purpose === 'string' && toolRun.arguments.purpose.trim()
        ? toolRun.arguments.purpose.trim().slice(0, 60)
        : 'Running calculation';
    case 'app_build':
      return 'Building app';
    case 'generate_image':
      return 'Drafting image request';
    case 'generate_video':
      return 'Drafting video request';
    case 'attachment_inspect':
      return 'Inspecting attached file';
    case 'files_save_attachment':
      return 'Saving file to Enbox Files';
    case 'files_search':
      return 'Searching your files';
    case 'routines_list':
      return 'Checking your routines';
    case 'routine_save':
      return 'Saving routine';
    case 'routine_delete':
      return 'Removing routine';
    case 'notebook_read':
      return 'Reading Notebook';
    case 'notebook_write':
      return 'Updating Notebook';
    case 'geocode_places':
      return 'Locating venues';
    case 'web_fetch':
      return 'Reading web page';
    case 'web_search':
      return 'Searching the web';
    default:
      return 'Running tool';
  }
}
