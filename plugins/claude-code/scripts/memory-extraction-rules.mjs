/**
 * Canonical pure-JavaScript Option 2A user-only memory extraction rules shared between
 * `@briand/shared` / `@briand/server` and the standalone `@briand/hooks` Claude Code plugin.
 *
 * Keep `plugins/claude-code/scripts/memory-extraction-rules.mjs` byte-identical to this file.
 * Parity is enforced in CI via `packages/shared/src/memory-extraction-fixtures.json`.
 */
import { createHash } from 'node:crypto';

export const MEMORY_CONTEXT_OPEN_TAG = '<!-- ENBOX_MEMORY_CONTEXT_START';
export const MEMORY_CONTEXT_CLOSE_TAG = '<!-- ENBOX_MEMORY_CONTEXT_END -->';

const INJECTED_MEMORY_BLOCK_RE =
  /<!-- ENBOX_MEMORY_CONTEXT_START(?:\s+digest="([a-f0-9]{64})")?\s*-->[\s\S]*?<!-- ENBOX_MEMORY_CONTEXT_END -->/g;

const SECRET_RE =
  /(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{24,}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/i;

export const EXPLICIT_MARKER_LINE_RE =
  /^\s*(?:[-*•]\s*)?(decision|preference|constraint|correction)\s*(?:\[\s*slot\s*:\s*([^\]]+)\s*\]|\(\s*slot\s*:\s*([^)]+)\s*\))?\s*:\s*(.+?)\s*$/i;

// Option 2A high-confidence user-authored patterns only.
// Deliberately excludes standalone "cannot use" and "we will use".
const NATURAL_LANGUAGE_PATTERNS = [
  {
    kind: 'decision',
    category: 'project',
    re: /\b(?:we decided to|let's standardize on|we chose to|going forward we(?:'ll| will))\b/i,
  },
  {
    kind: 'constraint',
    category: 'project',
    re: /(?:hard requirement:|\b(?:must never|do not ever|never use|always require)\b)/i,
  },
  {
    kind: 'preference',
    category: 'preference',
    re: /\b(?:i prefer|my preference is|please always|i like to use|i always prefer)\b/i,
  },
  {
    kind: 'fact',
    category: 'fact',
    re: /\b(?:remember that|my (?:primary |main )?(?:email|timezone|city|home|role|stack|editor|dog|cat|name) is|i live in|i work (?:at|on)|our repo uses|the production domain is)\b/i,
  },
];

const SPEAKER_PREFIX_RE = /^\s*(user|assistant|system|tool)\s*:\s*/i;

export function detectSecretLeak(text) {
  return SECRET_RE.test(String(text || ''));
}

export function normalizeSlotKey(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase().replace(/[^a-z0-9:._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!trimmed || trimmed.length > 120) return undefined;
  return trimmed;
}

export function markerMapping(markerType) {
  switch (String(markerType).toLowerCase()) {
    case 'decision':
      return { category: 'project', kind: 'decision' };
    case 'constraint':
      return { category: 'project', kind: 'constraint' };
    case 'preference':
      return { category: 'preference', kind: 'preference' };
    case 'correction':
    default:
      return { category: 'fact', kind: 'fact' };
  }
}

export function computeMarkerDigest(kind, content) {
  return createHash('sha256')
    .update(
      `briand:hook-marker:v1\0${String(kind).toLowerCase()}\0${String(content).trim().toLowerCase().replace(/\s+/g, ' ')}`,
    )
    .digest('hex')
    .slice(0, 24);
}

export function computeHookItemIdempotencyKey(sessionId, digest) {
  const hex = createHash('sha256')
    .update(`${String(sessionId)}\0${String(digest)}`)
    .digest('hex')
    .slice(0, 32);
  return `hook:${hex}`;
}

export function stripInjectedMemoryContext(text) {
  if (typeof text !== 'string' || !text.includes(MEMORY_CONTEXT_OPEN_TAG)) {
    return { cleaned: typeof text === 'string' ? text : '', removedDigests: [] };
  }
  const removedDigests = [];
  const cleaned = text.replace(INJECTED_MEMORY_BLOCK_RE, (_match, digest) => {
    if (typeof digest === 'string' && digest) removedDigests.push(digest);
    return '';
  });
  return { cleaned: cleaned.trim(), removedDigests };
}

export function stripFencedCodeBlocks(text) {
  if (typeof text !== 'string' || (!text.includes('```') && !text.includes('~~~'))) {
    return typeof text === 'string' ? text : '';
  }
  const lines = text.split(/\r?\n/);
  const kept = [];
  let fenceChar = '';
  let fenceLen = 0;
  for (const line of lines) {
    const trimmedStart = line.trimStart();
    if (!fenceChar) {
      const openMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
      if (openMatch) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        continue;
      }
      kept.push(line);
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmedStart)) {
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }
  return kept.join('\n');
}

/**
 * Extracts strictly user-authored text from a parsed JSONL transcript record.
 * Excludes assistant messages, system/summary records, meta entries, tool_result blocks,
 * images, documents, thinking blocks, and tool_use blocks.
 */
export function extractUserTextFromTranscriptEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  if (entry.isMeta === true || entry.isCompactSummary === true || entry.isApiErrorMessage === true) {
    return undefined;
  }
  const topType = String(entry.type ?? '').toLowerCase();
  if (topType === 'summary' || topType === 'system' || topType === 'assistant' || topType === 'tool' || topType === 'tool_result') {
    return undefined;
  }
  const nested =
    entry.message && typeof entry.message === 'object' && !Array.isArray(entry.message)
      ? entry.message
      : undefined;
  const nestedRole = nested && nested.role !== undefined ? String(nested.role).toLowerCase() : undefined;
  const topRole = entry.role !== undefined ? String(entry.role).toLowerCase() : undefined;
  if (nestedRole !== undefined) {
    if (nestedRole !== 'user') return undefined;
  } else if (topRole !== undefined) {
    if (topRole !== 'user') return undefined;
  } else if (topType !== 'user') {
    return undefined;
  }

  const content = nested ? nested.content : entry.content ?? entry.text;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') {
        if (part.trim()) parts.push(part.trim());
      } else if (part && typeof part === 'object' && !Array.isArray(part) && part.type === 'text' && typeof part.text === 'string') {
        if (part.text.trim()) parts.push(part.text.trim());
      }
    }
    const joined = parts.join('\n').trim();
    return joined || undefined;
  }
  return undefined;
}

/**
 * Filters inline transcript text when speaker prefixes (`User:`, `Assistant:`, `System:`, `Tool:`)
 * are present so only user-authored lines enter extraction. When no speaker prefixes exist, returns
 * the input unchanged (caller already guarantees user-authored source).
 */
export function extractUserTextFromInlineTranscript(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const lines = text.split(/\r?\n/);
  const hasSpeakerLabels = lines.some(line => SPEAKER_PREFIX_RE.test(line));
  if (!hasSpeakerLabels) return text;
  const kept = [];
  let activeSpeaker = 'unknown';
  for (const line of lines) {
    const match = SPEAKER_PREFIX_RE.exec(line);
    if (match) {
      activeSpeaker = match[1].toLowerCase();
      if (activeSpeaker === 'user') {
        const body = line.slice(match[0].length).trim();
        if (body) kept.push(body);
      }
    } else if (activeSpeaker === 'user') {
      kept.push(line);
    }
  }
  return kept.join('\n').trim();
}

/**
 * Extracts explicit labeled markers (`Decision:`, `Preference:`, `Constraint:`, `Correction:`)
 * and Option 2A high-confidence natural language statements from user-authored text only.
 */
export function extractHookMemoryMarkers(rawUserText, options = {}) {
  if (typeof rawUserText !== 'string' || !rawUserText.trim()) {
    return { markers: [], droppedCredentials: 0 };
  }
  const { cleaned } = stripInjectedMemoryContext(rawUserText);
  const withoutFences = stripFencedCodeBlocks(cleaned);
  if (!withoutFences.trim()) {
    return { markers: [], droppedCredentials: 0 };
  }

  const maxMarkers =
    options.maxMarkers === undefined || options.maxMarkers === null
      ? Infinity
      : Math.max(0, Math.floor(options.maxMarkers));
  const includeNaturalLanguage = options.includeNaturalLanguage !== false;
  const seen = new Set();
  const markers = [];
  let droppedCredentials = 0;

  const lines = withoutFences.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    if (markers.length >= maxMarkers) break;
    const rawLine = lines[lineIndex];
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;

    // 1. Explicit labeled marker line
    const explicit = EXPLICIT_MARKER_LINE_RE.exec(rawLine);
    if (explicit) {
      const markerType = explicit[1].toLowerCase();
      const rawSlot = explicit[2] ?? explicit[3];
      const body = explicit[4].trim();
      if (body.length < 4 || body.length > 1500) continue;
      if (detectSecretLeak(body)) {
        droppedCredentials += 1;
        continue;
      }
      const { category, kind } = markerMapping(markerType);
      const slotKey = normalizeSlotKey(rawSlot);
      const digest = computeMarkerDigest(kind, body);
      if (!seen.has(digest)) {
        seen.add(digest);
        markers.push({
          markerType,
          content: body,
          category,
          kind,
          ...(slotKey ? { slotKey } : {}),
          lineIndex,
          digest,
        });
      }
      continue;
    }

    if (!includeNaturalLanguage) continue;

    // 2. High-confidence Option 2A natural language statements
    const sentences = trimmedLine
      .replace(/^User:\s*/i, '')
      .split(/(?<=[.!?])\s+/)
      .map(s => s.replace(/\s+/g, ' ').trim())
      .filter(s => s.length >= 12 && s.length <= 500);

    for (const sentence of sentences) {
      if (markers.length >= maxMarkers) break;
      if (detectSecretLeak(sentence)) {
        for (const rule of NATURAL_LANGUAGE_PATTERNS) {
          if (rule.re.test(sentence)) {
            droppedCredentials += 1;
            break;
          }
        }
        continue;
      }
      for (const rule of NATURAL_LANGUAGE_PATTERNS) {
        if (rule.re.test(sentence)) {
          const content = sentence.slice(0, 1400);
          const digest = computeMarkerDigest(rule.kind, content);
          if (!seen.has(digest)) {
            seen.add(digest);
            markers.push({
              content,
              category: rule.category,
              kind: rule.kind,
              lineIndex,
              digest,
            });
          }
          break;
        }
      }
    }
  }

  return { markers, droppedCredentials };
}

/** Classifies the opening prefix of an oversized (>256 KiB) JSONL line so non-user lines are skipped immediately. */
export function classifyLargeLinePrefix(prefix) {
  if (/"isMeta"\s*:\s*true/.test(prefix) || /"isCompactSummary"\s*:\s*true/.test(prefix)) {
    return 'skip';
  }
  const roleMatch = /"role"\s*:\s*"(assistant|system|tool|user)"/i.exec(prefix);
  if (roleMatch) {
    return roleMatch[1].toLowerCase() === 'user' ? 'user' : 'skip';
  }
  const typeMatch = /"type"\s*:\s*"(summary|system|assistant|tool|tool_result|user)"/i.exec(prefix);
  if (typeMatch) {
    return typeMatch[1].toLowerCase() === 'user' ? 'unknown' : 'skip';
  }
  return 'unknown';
}

/**
 * Memory-bounded extractor for JSONL lines exceeding 256 KiB.
 * Extracts both `"text": "..."` blocks and string-valued `"content": "..."` literals
 * (skipping array-valued `"content"` whose text blocks are scanned individually) while
 * rejecting non-user records, meta entries, tool/image/document/thinking blocks, and
 * capping extracted user text at `maxUserTextBytes`.
 */
export function extractUserTextFromLargeJsonlLine(lineText, maxUserTextBytes = 2 * 1024 * 1024) {
  const head = lineText.slice(0, 2048);
  if (/"isMeta"\s*:\s*true/.test(head) || /"isCompactSummary"\s*:\s*true/.test(head)) {
    return { userText: undefined, clipped: false };
  }
  const roleMatches = [...lineText.matchAll(/"role"\s*:\s*"([^"]+)"/g)].map(m => m[1].toLowerCase());
  const topTypeMatch = /"type"\s*:\s*"(summary|system|assistant|tool|tool_result|user)"/i.exec(lineText.slice(0, 4096));
  const declaredRole = roleMatches.find(r => r === 'user' || r === 'assistant' || r === 'system' || r === 'tool');
  if (declaredRole && declaredRole !== 'user') {
    return { userText: undefined, clipped: false };
  }
  if (!declaredRole && (!topTypeMatch || topTypeMatch[1].toLowerCase() !== 'user')) {
    return { userText: undefined, clipped: false };
  }

  const textParts = [];
  let totalBytes = 0;
  let clipped = false;
  const fieldRe = /"(text|content)"\s*:\s*"/g;
  let match;
  while ((match = fieldRe.exec(lineText)) !== null) {
    const keyPos = match.index;
    const keyName = match[1];
    const quoteStart = fieldRe.lastIndex - 1;
    const ctxBefore = lineText.slice(Math.max(0, keyPos - 160), keyPos);
    if (/"type"\s*:\s*"(?:image|document|tool_result|tool_use|thinking)"/i.test(ctxBefore)) continue;
    if (keyName === 'text') {
      const ctxAround = lineText.slice(Math.max(0, keyPos - 60), Math.min(lineText.length, keyPos + 60));
      if (/"source"\s*:\s*\{/.test(ctxAround)) continue;
    }

    let end = quoteStart + 1;
    let escaped = false;
    while (end < lineText.length) {
      const ch = lineText[end];
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') break;
      end += 1;
    }
    if (end >= lineText.length) break;
    fieldRe.lastIndex = end + 1;

    try {
      const val = JSON.parse(lineText.slice(quoteStart, end + 1));
      if (typeof val === 'string' && val.trim()) {
        const valBytes = Buffer.byteLength(val, 'utf8');
        if (totalBytes + valBytes > maxUserTextBytes) {
          const allowed = Math.max(0, maxUserTextBytes - totalBytes);
          if (allowed > 0) textParts.push(Buffer.from(val, 'utf8').subarray(0, allowed).toString('utf8'));
          clipped = true;
          break;
        }
        textParts.push(val.trim());
        totalBytes += valBytes;
      }
    } catch {
      /* Skip malformed string literal */
    }
  }
  const joined = textParts.join('\n').trim();
  return { userText: joined || undefined, clipped };
}
