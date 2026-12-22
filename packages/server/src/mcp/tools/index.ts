import { type McpToolDispatcher, MemoryMcpError } from '../server/types.js';

/** Stage 1 placeholder router; Stage 2 `mcp-server-tools` replaces this with the full tool dispatch table. */
export const dispatchMcpTool: McpToolDispatcher = async (_ctx, name) => {
  throw new MemoryMcpError(`Unsupported MCP tool "${name}".`, 400, 'UNKNOWN_TOOL');
};
