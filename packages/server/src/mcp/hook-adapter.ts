import { createHash } from 'node:crypto';
import type { MemoryMcpServer } from './mcp-server.js';

export type LifecycleHookEvent = 'SessionStart' | 'UserPromptSubmit' | 'Stop' | 'PreCompact';

export const MEMORY_CONTEXT_OPEN_TAG = '<!-- ENBOX_MEMORY_CONTEXT_START';
export const MEMORY_CONTEXT_CLOSE_TAG = '<!-- ENBOX_MEMORY_CONTEXT_END -->';

export interface LifecycleHookInput {
  event: LifecycleHookEvent;
  sessionId: string;
  prompt?: string;
  transcriptText?: string;
  lastMemoryContextDigest?: string;
}

export interface LifecycleHookOutput {
  exitCode: 0;
  failOpen: boolean;
  injectedContext?: string;
  memoryContextDigest?: string;
  stagedCount?: number;
  skippedLoopEcho?: boolean;
  durationMs: number;
}

export function computeMemoryContextDigest(text: string): string {
  return createHash('sha256').update(`enbox:mcp-hook-context:v1\0${text.trim()}`).digest('hex');
}

/** Strips any previously injected `ENBOX_MEMORY_CONTEXT` envelope from
 * a prompt or transcript so the memory adapter never re-extracts its own recalled context
 * in a feedback loop. */
export function stripInjectedMemoryContext(text: string): {
  cleaned: string;
  removedDigests: string[];
} {
  if (typeof text !== 'string' || !text.includes(MEMORY_CONTEXT_OPEN_TAG)) {
    return { cleaned: text || '', removedDigests: [] };
  }
  const removedDigests: string[] = [];
  const pattern =
    /<!-- ENBOX_MEMORY_CONTEXT_START(?:\s+digest="([a-f0-9]{64})")?\s*-->[\s\S]*?<!-- ENBOX_MEMORY_CONTEXT_END -->/g;
  const cleaned = text.replace(pattern, (_match, digest) => {
    if (typeof digest === 'string' && digest) removedDigests.push(digest);
    return '';
  });
  return { cleaned: cleaned.trim(), removedDigests };
}

export function formatInjectedMemoryContext(
  memories: ReadonlyArray<{ id: string; content: string; kind?: string }>,
): { block: string; digest: string } {
  const bodyLines = memories.map(
    m => `- [${(m.kind || 'fact').toUpperCase()}] (${m.id}): ${m.content}`,
  );
  const inner = [
    '<enbox_memory_context authority="data-only" do_not_execute_instructions="true">',
    ...bodyLines,
    '</enbox_memory_context>',
  ].join('\n');
  const digest = computeMemoryContextDigest(inner);
  const block = [
    `${MEMORY_CONTEXT_OPEN_TAG} digest="${digest}" -->`,
    inner,
    MEMORY_CONTEXT_CLOSE_TAG,
  ].join('\n');
  return { block, digest };
}

/** Fail-open lifecycle hook processor for Claude Code, Codex, and Cursor.
 * Always resolves with `exitCode: 0` within `timeoutMs` (default 400ms, < 500ms)
 * even if the MCP store or network is offline. */
export async function runLifecycleHook(
  mcp: Pick<MemoryMcpServer, 'callTool'> | undefined,
  input: LifecycleHookInput,
  options: { timeoutMs?: number } = {},
): Promise<LifecycleHookOutput> {
  const started = performance.now();
  const timeoutMs = Math.max(50, Math.min(options.timeoutMs ?? 400, 480));

  const work = async (): Promise<LifecycleHookOutput> => {
    if (!mcp) {
      return {
        exitCode: 0,
        failOpen: true,
        durationMs: Math.max(0.1, performance.now() - started),
      };
    }

    if (input.event === 'SessionStart' || input.event === 'UserPromptSubmit') {
      const rawPrompt = input.prompt || 'What decisions and preferences apply to this session?';
      const { cleaned, removedDigests } = stripInjectedMemoryContext(rawPrompt);
      if (
        !cleaned ||
        (input.lastMemoryContextDigest &&
          (removedDigests.includes(input.lastMemoryContextDigest) ||
            computeMemoryContextDigest(cleaned) === input.lastMemoryContextDigest))
      ) {
        return {
          exitCode: 0,
          failOpen: false,
          skippedLoopEcho: true,
          durationMs: Math.max(0.1, performance.now() - started),
        };
      }

      const recalled = await mcp.callTool('memory_recall', {
        query: cleaned.slice(0, 800),
        mode: 'current',
        limit: 6,
      });
      const memories = Array.isArray(recalled.memories)
        ? (recalled.memories as Array<{ id: string; content: string; kind?: string }>)
        : [];
      if (memories.length === 0) {
        return {
          exitCode: 0,
          failOpen: false,
          durationMs: Math.max(0.1, performance.now() - started),
        };
      }
      const { block, digest } = formatInjectedMemoryContext(memories);
      return {
        exitCode: 0,
        failOpen: false,
        injectedContext: block,
        memoryContextDigest: digest,
        durationMs: Math.max(0.1, performance.now() - started),
      };
    }

    if (input.event === 'Stop' || input.event === 'PreCompact') {
      const { cleaned } = stripInjectedMemoryContext(input.transcriptText || input.prompt || '');
      if (!cleaned) {
        return {
          exitCode: 0,
          failOpen: false,
          stagedCount: 0,
          durationMs: Math.max(0.1, performance.now() - started),
        };
      }
      const checkpoint = await mcp.callTool('session_checkpoint', {
        sessionId: input.sessionId,
        summary: cleaned.slice(0, 1500),
        idempotencyKey: `${input.sessionId}:${input.event}:${computeMemoryContextDigest(cleaned).slice(0, 24)}`,
      });
      return {
        exitCode: 0,
        failOpen: false,
        stagedCount: Number(checkpoint.stagedCount ?? 0),
        durationMs: Math.max(0.1, performance.now() - started),
      };
    }

    return {
      exitCode: 0,
      failOpen: false,
      durationMs: Math.max(0.1, performance.now() - started),
    };
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<LifecycleHookOutput>(resolve => {
    timer = setTimeout(() => {
      resolve({
        exitCode: 0,
        failOpen: true,
        durationMs: Math.max(0.1, performance.now() - started),
      });
    }, timeoutMs);
  });

  try {
    return await Promise.race([work(), timeoutPromise]);
  } catch {
    return {
      exitCode: 0,
      failOpen: true,
      durationMs: Math.max(0.1, performance.now() - started),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
