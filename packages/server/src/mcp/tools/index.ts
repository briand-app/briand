import { type McpToolDispatcher, type McpToolHandler, MemoryMcpError } from '../server/types.js';
import { handleAppBuild, handleAppList, handleAppPublish } from './apps.js';
import { handleFetch } from './fetch.js';
import { handleJobRespond, handleJobStatus } from './jobs.js';
import { handleMemoryPropose, handleMemoryRecall } from './memory.js';
import { handleProtocolList } from './protocols.js';
import { handleRecordSearch } from './records-read.js';
import { handleModuleInstall, handleRecordPrepare } from './records-write.js';
import { handleSearch } from './search.js';
import { handleConversationSync, handleSessionSearch } from './sessions.js';

const TOOL_HANDLERS: Readonly<Record<string, McpToolHandler>> = {
  job_status: handleJobStatus,
  job_respond: handleJobRespond,
  app_list: handleAppList,
  app_build: handleAppBuild,
  app_publish: handleAppPublish,
  memory_recall: handleMemoryRecall,
  memory_propose: handleMemoryPropose,
  conversation_sync: handleConversationSync,
  session_search: handleSessionSearch,
  protocol_list: handleProtocolList,
  record_search: handleRecordSearch,
  record_prepare: handleRecordPrepare,
  module_install: handleModuleInstall,
  search: handleSearch,
  fetch: handleFetch,
};

export const dispatchMcpTool: McpToolDispatcher = async (ctx, name, call, args) => {
  if (!Object.hasOwn(TOOL_HANDLERS, name)) {
    throw new MemoryMcpError(`Unsupported MCP tool "${name}".`, 400, 'UNKNOWN_TOOL');
  }
  return TOOL_HANDLERS[name](ctx, call, args);
};
