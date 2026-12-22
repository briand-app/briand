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
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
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
  if (
    topType === 'summary' ||
    topType === 'system' ||
    topType === 'assistant' ||
    topType === 'tool' ||
    topType === 'tool_result'
  ) {
    return undefined;
  }
  const nested =
    entry.message && typeof entry.message === 'object' && !Array.isArray(entry.message) ? entry.message : undefined;
  const nestedRole = nested && nested.role !== undefined ? String(nested.role).toLowerCase() : undefined;
  const topRole = entry.role !== undefined ? String(entry.role).toLowerCase() : undefined;
  if (nestedRole !== undefined) {
    if (nestedRole !== 'user') return undefined;
  } else if (topRole !== undefined) {
    if (topRole !== 'user') return undefined;
  } else if (topType !== 'user') {
    return undefined;
  }

  const content = nested ? nested.content : (entry.content ?? entry.text);
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') {
        if (part.trim()) parts.push(part.trim());
      } else if (
        part &&
        typeof part === 'object' &&
        !Array.isArray(part) &&
        part.type === 'text' &&
        typeof part.text === 'string'
      ) {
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
      if (body.length < 5 || body.length > 1500) continue;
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

/**
 * Streaming JSON state-machine scanner for a single JSONL transcript line.
 * Tracks container ancestry across arbitrary chunk splits (including splits inside string
 * escapes and literals), skips non-user envelopes and nested tool/image/document/thinking
 * subtrees in O(1) memory, and counts only decoded direct user text toward `maxUserTextBytes`.
 */
export function createJsonlUserLineScanner(maxUserTextBytes = 2 * 1024 * 1024) {
  const stack = [];
  let sawRootObject = false;
  let rootClosed = false;
  let syntaxError = false;
  let rejected = false;
  let clipped = false;
  let usedTextBytes = 0;

  let rootType;
  let rootRole;
  let messageRole;
  let hasMessageObj = false;
  const rootContentParts = [];
  const rootTextParts = [];
  const messageContentParts = [];

  // Current token state
  let inString = false;
  let strEsc = false;
  let unicodeLeft = 0;
  let unicodeHex = '';
  let strKind = 'skip'; // 'skip' | 'key' | 'meta' | 'text'
  let strBuf = '';
  let strBytes = 0;
  let strTargetArr = null;
  let strTargetIsBlock = false;
  let strCapBytes = 0;

  let inAtom = false;
  let atomBuf = '';
  let atomKey = '';
  let atomInRoot = false;

  const isWs = ch => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';

  const appendUserText = (targetArr, text, fromBlock) => {
    const trimmed = String(text || '').trim();
    if (!trimmed) return;
    if (fromBlock) {
      targetArr.push(trimmed);
      return;
    }
    const remaining = maxUserTextBytes - usedTextBytes;
    if (remaining <= 0) {
      clipped = true;
      return;
    }
    const bytes = Buffer.byteLength(trimmed, 'utf8');
    if (bytes > remaining) {
      targetArr.push(Buffer.from(trimmed, 'utf8').subarray(0, remaining).toString('utf8'));
      usedTextBytes = maxUserTextBytes;
      clipped = true;
      return;
    }
    targetArr.push(trimmed);
    usedTextBytes += bytes;
  };

  const commitBlock = blockFrame => {
    if (rejected || blockFrame.blockType !== 'text') return;
    if (blockFrame.clipped) clipped = true;
    if (!blockFrame.textParts.length) return;
    const targetArr = blockFrame.owner === 'message' ? messageContentParts : rootContentParts;
    for (const part of blockFrame.textParts) {
      appendUserText(targetArr, part, false);
    }
  };

  const markValueDone = () => {
    const top = stack[stack.length - 1];
    if (!top) return;
    if (top.kind === 'obj') {
      top.expect = 'commaOrEnd';
      top.key = '';
    } else {
      top.expect = 'commaOrEnd';
    }
  };

  const enterString = () => {
    inString = true;
    strEsc = false;
    unicodeLeft = 0;
    unicodeHex = '';
    strBuf = '';
    strBytes = 0;
    strKind = 'skip';
    strTargetArr = null;
    strTargetIsBlock = false;
    strCapBytes = 0;

    const top = stack[stack.length - 1];
    if (!top || rejected) return;

    if (top.kind === 'obj' && top.expect === 'keyOrEnd') {
      if (top.role === 'root' || top.role === 'message' || top.role === 'block') {
        strKind = 'key';
        strCapBytes = 64;
      }
      return;
    }
    if (top.kind === 'obj' && top.expect === 'value') {
      if (top.role === 'root') {
        if (top.key === 'type' || top.key === 'role') {
          strKind = 'meta';
          strCapBytes = 64;
        } else if (top.key === 'content' || top.key === 'text') {
          strKind = 'text';
          strTargetArr = top.key === 'content' ? rootContentParts : rootTextParts;
          strCapBytes = Math.max(0, maxUserTextBytes - usedTextBytes);
        }
      } else if (top.role === 'message') {
        if (top.key === 'role') {
          strKind = 'meta';
          strCapBytes = 64;
        } else if (top.key === 'content') {
          strKind = 'text';
          strTargetArr = messageContentParts;
          strCapBytes = Math.max(0, maxUserTextBytes - usedTextBytes);
        }
      } else if (top.role === 'block') {
        if (top.key === 'type') {
          strKind = 'meta';
          strCapBytes = 64;
        } else if (top.key === 'text' && (top.blockType === undefined || top.blockType === 'text')) {
          strKind = 'text';
          strTargetArr = top.textParts;
          strTargetIsBlock = true;
          strCapBytes = Math.max(0, maxUserTextBytes - usedTextBytes);
        }
      }
      return;
    }
    if (top.kind === 'arr' && top.expect === 'valueOrEnd' && top.role === 'content') {
      strKind = 'text';
      strTargetArr = top.owner === 'message' ? messageContentParts : rootContentParts;
      strCapBytes = Math.max(0, maxUserTextBytes - usedTextBytes);
    }
  };

  const pushDecodedChar = ch => {
    if (strKind === 'skip') return;
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (strKind === 'key' || strKind === 'meta') {
      if (strBytes + chBytes <= strCapBytes) {
        strBuf += ch;
        strBytes += chBytes;
      }
      return;
    }
    // strKind === 'text'
    if (strBytes + chBytes > strCapBytes) {
      if (strTargetIsBlock) {
        const top = stack[stack.length - 1];
        if (top && top.role === 'block') top.clipped = true;
      } else {
        clipped = true;
      }
      return;
    }
    strBuf += ch;
    strBytes += chBytes;
  };

  const closeString = () => {
    inString = false;
    const top = stack[stack.length - 1];
    if (!top) {
      syntaxError = true;
      return;
    }
    if (top.kind === 'obj' && top.expect === 'keyOrEnd') {
      if (strKind === 'key') top.key = strBuf;
      top.expect = 'colon';
      return;
    }
    if (strKind === 'meta') {
      const val = strBuf.toLowerCase();
      if (top.role === 'root') {
        if (top.key === 'type') {
          rootType = val;
          if (val === 'summary' || val === 'system' || val === 'assistant' || val === 'tool' || val === 'tool_result') {
            rejected = true;
          }
        } else if (top.key === 'role') {
          rootRole = val;
          if (val !== 'user') rejected = true;
        }
      } else if (top.role === 'message' && top.key === 'role') {
        messageRole = val;
        if (val !== 'user') rejected = true;
      } else if (top.role === 'block' && top.key === 'type') {
        top.blockType = val;
        if (val !== 'text') {
          top.textParts.length = 0;
        }
      }
    } else if (strKind === 'text' && strTargetArr) {
      if (strTargetIsBlock) {
        if (top.blockType === undefined || top.blockType === 'text') {
          if (strBuf.trim()) strTargetArr.push(strBuf.trim());
        }
      } else {
        appendUserText(strTargetArr, strBuf, false);
      }
    }
    markValueDone();
  };

  const closeAtom = () => {
    if (!inAtom) return;
    inAtom = false;
    if (atomInRoot && atomBuf === 'true') {
      if (atomKey === 'isMeta' || atomKey === 'isCompactSummary' || atomKey === 'isApiErrorMessage') {
        rejected = true;
      }
    }
    atomBuf = '';
    atomKey = '';
    atomInRoot = false;
    markValueDone();
  };

  const openContainer = kind => {
    if (stack.length === 0) {
      if (sawRootObject || kind !== 'obj') {
        syntaxError = true;
        return;
      }
      sawRootObject = true;
      stack.push({ kind: 'obj', role: 'root', expect: 'keyOrEnd', key: '' });
      return;
    }
    const parent = stack[stack.length - 1];
    if (kind === 'obj') {
      let role = 'skip';
      let owner;
      if (
        !rejected &&
        parent.kind === 'obj' &&
        parent.expect === 'value' &&
        parent.role === 'root' &&
        parent.key === 'message'
      ) {
        role = 'message';
        hasMessageObj = true;
      } else if (!rejected && parent.kind === 'arr' && parent.expect === 'valueOrEnd' && parent.role === 'content') {
        role = 'block';
        owner = parent.owner;
      }
      stack.push({
        kind: 'obj',
        role,
        expect: 'keyOrEnd',
        key: '',
        ...(role === 'block' ? { owner, blockType: undefined, textParts: [] } : {}),
      });
    } else {
      let role = 'skip';
      let owner;
      if (!rejected && parent.kind === 'obj' && parent.expect === 'value') {
        if (parent.role === 'root' && parent.key === 'content') {
          role = 'content';
          owner = 'root';
        } else if (parent.role === 'message' && parent.key === 'content') {
          role = 'content';
          owner = 'message';
        }
      }
      stack.push({
        kind: 'arr',
        role,
        expect: 'valueOrEnd',
        ...(role === 'content' ? { owner } : {}),
      });
    }
  };

  const closeContainer = kind => {
    const top = stack.pop();
    if (!top || top.kind !== kind) {
      syntaxError = true;
      return;
    }
    if (top.kind === 'obj' && top.role === 'block') {
      commitBlock(top);
    }
    if (stack.length === 0) {
      rootClosed = true;
      return;
    }
    markValueDone();
  };

  const feed = chunkStr => {
    if (syntaxError || !chunkStr) return;
    for (let i = 0; i < chunkStr.length; i += 1) {
      const ch = chunkStr[i];
      if (inString) {
        if (unicodeLeft > 0) {
          unicodeHex += ch;
          unicodeLeft -= 1;
          if (unicodeLeft === 0) {
            const code = parseInt(unicodeHex, 16);
            if (!Number.isNaN(code)) pushDecodedChar(String.fromCharCode(code));
            unicodeHex = '';
          }
          continue;
        }
        if (strEsc) {
          strEsc = false;
          if (ch === '"') pushDecodedChar('"');
          else if (ch === '\\') pushDecodedChar('\\');
          else if (ch === '/') pushDecodedChar('/');
          else if (ch === 'b') pushDecodedChar('\b');
          else if (ch === 'f') pushDecodedChar('\f');
          else if (ch === 'n') pushDecodedChar('\n');
          else if (ch === 'r') pushDecodedChar('\r');
          else if (ch === 't') pushDecodedChar('\t');
          else if (ch === 'u') {
            unicodeLeft = 4;
            unicodeHex = '';
          } else {
            syntaxError = true;
            return;
          }
          continue;
        }
        if (ch === '\\') {
          strEsc = true;
        } else if (ch === '"') {
          closeString();
        } else {
          pushDecodedChar(ch);
        }
        continue;
      }

      if (inAtom) {
        if (ch === ',' || ch === '}' || ch === ']' || isWs(ch)) {
          closeAtom();
          if (isWs(ch)) continue;
          // fall through to handle delimiter
        } else {
          if (atomBuf.length < 16) atomBuf += ch;
          continue;
        }
      }

      if (isWs(ch)) continue;
      if (rootClosed) {
        syntaxError = true;
        return;
      }

      if (ch === '{') {
        openContainer('obj');
      } else if (ch === '[') {
        openContainer('arr');
      } else if (ch === '}') {
        closeContainer('obj');
      } else if (ch === ']') {
        closeContainer('arr');
      } else if (ch === ':') {
        const top = stack[stack.length - 1];
        if (!top || top.kind !== 'obj' || top.expect !== 'colon') {
          syntaxError = true;
          return;
        }
        top.expect = 'value';
      } else if (ch === ',') {
        const top = stack[stack.length - 1];
        if (!top || top.expect !== 'commaOrEnd') {
          syntaxError = true;
          return;
        }
        top.expect = top.kind === 'obj' ? 'keyOrEnd' : 'valueOrEnd';
      } else if (ch === '"') {
        enterString();
      } else {
        const top = stack[stack.length - 1];
        if (!top) {
          syntaxError = true;
          return;
        }
        inAtom = true;
        atomBuf = ch;
        atomInRoot = top.kind === 'obj' && top.role === 'root' && top.expect === 'value';
        atomKey = atomInRoot ? top.key : '';
      }
    }
  };

  const finish = () => {
    if (inAtom && stack.length === 0) closeAtom();
    const complete = sawRootObject && rootClosed && stack.length === 0 && !inString && !syntaxError;
    if (!complete || rejected) {
      return { complete, userText: undefined, clipped: false };
    }
    const isUser =
      messageRole !== undefined
        ? messageRole === 'user'
        : rootRole !== undefined
          ? rootRole === 'user'
          : rootType === 'user';
    if (!isUser) {
      return { complete: true, userText: undefined, clipped: false };
    }
    const parts = hasMessageObj ? messageContentParts : rootContentParts.length > 0 ? rootContentParts : rootTextParts;
    const joined = parts.join('\n').trim();
    return { complete: true, userText: joined || undefined, clipped };
  };

  return { feed, finish };
}
