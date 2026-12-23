/** Helpers for stripping and parsing native DeepSeek DSML tool-call markup. */

const JSON_ESCAPE_MAP: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

const BLOCKED_PARAM_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function unescapeJsonStringFragment(frag: string): string {
  return frag.replace(/\\(["\\/bfnrt])/g, (_match, ch: string) => JSON_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Strips native DeepSeek DSML / XML tool-call markup (`<｜DSML｜ calls>...`, `<|DSML|function_calls>...`,
 * `<invoke name="...">...</invoke>`) so internal model tool-call syntax never leaks into user-facing text.
 */
export function stripDsmlMarkup(raw: string): string {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(
      /<[｜|]\s*DSML\s*[｜|]\s*(?:function_calls|calls)\b[^>]*>[\s\S]*?(?:<\/[｜|]\s*DSML\s*[｜|]\s*(?:function_calls|calls)\s*>|$)/gi,
      '',
    )
    .replace(/<[｜|]\s*DSML\s*[｜|]\s*invoke\b[^>]*>[\s\S]*?(?:<\/[｜|]\s*DSML\s*[｜|]\s*invoke\s*>|$)/gi, '')
    .replace(/<\/?[｜|]\s*DSML\s*[｜|][^>]*>/gi, '')
    .trim();
}

/**
 * The part of a streamed reply that is safe to show while it is still arriving:
 * everything before the first DSML marker, minus a trailing fragment such as
 * `<｜DS` that may be the start of one.
 */
export function visibleBeforeDsml(raw: string): string {
  const marker = raw.search(/<[｜|]\s*DSML\s*[｜|]/i);
  if (marker >= 0) return raw.slice(0, marker);
  const open = raw.lastIndexOf('<');
  const tail = open >= 0 ? raw.slice(open) : '';
  return tail.length <= 12 && /^<[｜|]?\s*(?:D(?:S(?:M(?:L\s*)?)?)?)?$/i.test(tail) ? raw.slice(0, open) : raw;
}

/**
 * Parses DeepSeek DSML / XML tool calls (`<｜DSML｜ calls><｜DSML｜ invoke name="web_search">...`)
 * into structured `{ thought, toolCalls }` so the inference loop executes them instead of treating
 * raw DSML XML as a finished reply.
 */
export function parseDsmlToolCalls(raw: string): {
  thought: string;
  toolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
} | null {
  if (typeof raw !== 'string' || !raw) return null;
  if (!/<[｜|]\s*DSML\s*[｜|]/i.test(raw)) return null;

  const firstTagIdx = raw.search(/<[｜|]\s*DSML\s*[｜|]/i);
  const leadingText = firstTagIdx > 0 ? raw.slice(0, firstTagIdx).trim() : '';
  let thought = leadingText;
  if (leadingText.startsWith('{')) {
    const m = /"thought"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(leadingText);
    if (m) thought = unescapeJsonStringFragment(m[1]).trim();
  }

  const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const invokeRegex =
    /<[｜|]\s*DSML\s*[｜|]\s*invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)(?:<\/[｜|]\s*DSML\s*[｜|]\s*invoke\s*>|$)/gi;
  let invokeMatch: RegExpExecArray | null;
  while ((invokeMatch = invokeRegex.exec(raw)) !== null) {
    const toolName = invokeMatch[1].trim();
    const invokeBody = invokeMatch[2] ?? '';
    if (!toolName) continue;
    const args: Record<string, unknown> = {};
    const paramRegex =
      /<[｜|]\s*DSML\s*[｜|]\s*parameter\s+name="([^"]+)"([^>]*)>([\s\S]*?)(?:<\/[｜|]\s*DSML\s*[｜|]\s*parameter\s*>|$)/gi;
    let paramMatch: RegExpExecArray | null;
    while ((paramMatch = paramRegex.exec(invokeBody)) !== null) {
      const paramName = paramMatch[1].trim();
      const paramAttrs = paramMatch[2] ?? '';
      const rawVal = (paramMatch[3] ?? '').trim();
      if (!paramName || BLOCKED_PARAM_NAMES.has(paramName)) continue;
      if (/string\s*=\s*"false"/i.test(paramAttrs)) {
        try {
          args[paramName] = JSON.parse(rawVal);
          continue;
        } catch {
          /* fall through to string */
        }
      }
      args[paramName] = rawVal;
    }
    toolCalls.push({ name: toolName, arguments: args });
  }

  if (toolCalls.length === 0) return null;
  return { thought, toolCalls };
}
