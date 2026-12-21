/** Helpers that turn raw model output from worker runs into reviewable text. */

function unescapeJsonStringFragment(frag: string): string {
  return frag
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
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
 * into structured `{ thought, toolCalls }` so the ReAct loop executes them instead of treating
 * raw DSML XML as a finished report.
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
      if (!paramName) continue;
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

/**
 * Returns `true` when a worker output or stored proposal is actually raw tool-call markup
 * (`<｜DSML｜...>`, `toolCalls` JSON), an un-synthesized raw search-snippet dump, or a 1-sentence
 * pre-search planning thought (`"I'll research each watchlist ticker..."`) rather than a real report.
 */
export function isIncompleteOrToolMarkupWorkerOutput(raw: string): boolean {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return true;
  if (/<[｜|]\s*DSML\s*[｜|]/i.test(trimmed)) return true;
  if (/^<\s*(?:function_calls|tool_call|invoke)\b/i.test(trimmed)) return true;

  const stripped = stripDsmlMarkup(trimmed);
  if (!stripped) return true;

  // Raw JSON envelope that only contains toolCalls / thought without a finalAnswer or summary
  if (
    stripped.startsWith('{') &&
    /"(?:toolCalls|tool_calls)"\s*:/i.test(stripped) &&
    !/"(?:finalAnswer|summary|report)"\s*:/i.test(stripped)
  ) {
    return true;
  }

  // Un-synthesized fallback search dump (`Completed "..." in Lot #1 (Atlas). Search findings: [1] ...`)
  if (
    stripped.startsWith('Completed "') &&
    stripped.includes('" in Lot #') &&
    stripped.includes('Search findings: [1]')
  ) {
    return true;
  }

  // Single-sentence planning intent ("I'll research each watchlist ticker in batched searches...")
  if (
    stripped.length < 240 &&
    !stripped.includes('\n') &&
    !/^#/.test(stripped) &&
    /^(?:i'll|i will|let me|let's|first,? i(?:'ll| will)?|i am going to|i'm going to)\s+(?:research|search|look up|query|check|fetch|start by|gather|pull)\b/i.test(
      stripped,
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Extracts a clean human-readable report title and markdown body from a worker's
 * raw output or stored proposal content, gracefully salvaging truncated ReAct JSON
 * envelopes (`{"thought": "...", "finalAnswer": {"title": "...", "summary": "..."}}`)
 * so raw JSON or DSML syntax never leaks into the UI.
 */
export function formatWorkerReportText(raw: string): {
  title?: string;
  body: string;
  thought?: string;
} {
  const trimmed = stripDsmlMarkup(typeof raw === 'string' ? raw.trim() : '');
  if (!trimmed) return { body: '' };

  let candidate = trimmed;
  const fencedFull = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fencedFull) {
    candidate = fencedFull[1].trim();
  } else if (/^```(?:json)?\s*\{/i.test(trimmed)) {
    candidate = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
  }

  if (candidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const thought = typeof parsed.thought === 'string' ? parsed.thought.trim() : undefined;
        if (parsed.finalAnswer && typeof parsed.finalAnswer === 'object' && !Array.isArray(parsed.finalAnswer)) {
          const fa = parsed.finalAnswer as Record<string, unknown>;
          const title = typeof fa.title === 'string' && fa.title.trim() ? fa.title.trim() : undefined;
          const summary =
            typeof fa.summary === 'string' && fa.summary.trim()
              ? stripDsmlMarkup(fa.summary.trim())
              : typeof fa.content === 'string' && fa.content.trim()
                ? stripDsmlMarkup(fa.content.trim())
                : typeof fa.report === 'string' && fa.report.trim()
                  ? stripDsmlMarkup(fa.report.trim())
                  : '';
          if (summary) {
            return { ...(title ? { title } : {}), body: summary, ...(thought ? { thought } : {}) };
          }
        }
        if (typeof parsed.finalAnswer === 'string' && parsed.finalAnswer.trim()) {
          return { body: stripDsmlMarkup(parsed.finalAnswer.trim()), ...(thought ? { thought } : {}) };
        }
        if (typeof parsed.summary === 'string' && parsed.summary.trim()) {
          const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : undefined;
          return {
            ...(title ? { title } : {}),
            body: stripDsmlMarkup(parsed.summary.trim()),
            ...(thought ? { thought } : {}),
          };
        }
        if (
          thought &&
          !Array.isArray(parsed.toolCalls) &&
          !Array.isArray(parsed.tool_calls) &&
          !Array.isArray(parsed.calls) &&
          !isIncompleteOrToolMarkupWorkerOutput(thought)
        ) {
          return { body: thought, thought };
        }
      }
    } catch {
      // Salvage truncated JSON envelope (e.g. cut off at maxTokens before closing `}}`)
      const titleMatch = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(candidate);
      const title = titleMatch ? unescapeJsonStringFragment(titleMatch[1]).trim() : undefined;
      const thoughtMatch = /"thought"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(candidate);
      const thought = thoughtMatch ? unescapeJsonStringFragment(thoughtMatch[1]).trim() : undefined;

      const faIndex = candidate.indexOf('"finalAnswer"');
      const searchRegion = faIndex >= 0 ? candidate.slice(faIndex) : candidate;
      const summaryMatch =
        /"(?:summary|content|report)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(searchRegion) ??
        /"finalAnswer"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(searchRegion);
      if (summaryMatch) {
        const body = stripDsmlMarkup(unescapeJsonStringFragment(summaryMatch[1]).trim());
        if (body) {
          return { ...(title ? { title } : {}), body, ...(thought ? { thought } : {}) };
        }
      }
      if (
        thought &&
        !/"(?:toolCalls|tool_calls)"\s*:/i.test(candidate) &&
        !isIncompleteOrToolMarkupWorkerOutput(thought)
      ) {
        return { ...(title ? { title } : {}), body: thought, thought };
      }
    }
  }

  const headingMatch = /^#\s+([^\r\n]{3,140})/.exec(trimmed);
  if (headingMatch) {
    return {
      title: headingMatch[1].trim(),
      body: trimmed,
    };
  }

  return { body: trimmed };
}
