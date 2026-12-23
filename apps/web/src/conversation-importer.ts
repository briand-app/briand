import type { Conversation, Message } from './api';
import { browserConversationCrdt } from './conversation-crdt';
import { browserData } from './enbox-client';

export interface ExternalConversationMessage {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string;
}

export interface ExternalConversationInput {
  externalId: string;
  title: string;
  source: 'claude' | 'chatgpt' | 'mcp';
  messages: ExternalConversationMessage[];
  createdAt?: string;
  updatedAt?: string;
}

interface ImportedConversationMapEntry {
  conversationId: string;
  externalId: string;
  source: string;
  title: string;
  messageCount: number;
  updatedAt: string;
}

const IMPORT_MAP_STATE_KEY = 'imported-conversation-map-v1';

function formatSourcePrefix(source: 'claude' | 'chatgpt' | 'mcp', title: string): string {
  const cleanTitle = title.trim() || 'Imported Conversation';
  if (/^\[(claude|chatgpt|mcp)\]/i.test(cleanTitle)) {
    return cleanTitle.slice(0, 120);
  }
  const badge = source === 'claude' ? '[Claude]' : source === 'chatgpt' ? '[ChatGPT]' : '[MCP]';
  return `${badge} ${cleanTitle}`.slice(0, 120);
}

function normalizeIsoTimestamp(raw: unknown, fallbackMs: number): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // ChatGPT uses Unix seconds (e.g. 1710000000.123), sometimes ms
    const ms = raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(fallbackMs).toISOString();
}

export interface ConversationImportOptions {
  signal?: AbortSignal;
  expectedOwner?: string;
}

export const MAX_CONVERSATION_EXPORT_BYTES = 64 * 1024 * 1024; // 64 MiB

function isImportActive(expectedOwner: string, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  const snap = browserData.getSnapshot();
  return snap.phase === 'connected' && snap.did === expectedOwner;
}

interface ImportBatchContext {
  importMap: Record<string, ImportedConversationMapEntry>;
  existingConvs: Array<Conversation & { id: string }>;
  messagesByConvId: Map<string, Message[]>;
  crdtAuthorized?: boolean;
  dirtyMap: boolean;
}

async function upsertExternalConversationInternal(
  input: ExternalConversationInput,
  options?: ConversationImportOptions,
  batch?: ImportBatchContext,
): Promise<{
  conversationId: string;
  created: boolean;
  addedMessages: number;
  totalMessages: number;
} | null> {
  if (options?.signal?.aborted) return null;
  const snap = browserData.getSnapshot();
  if (snap.phase !== 'connected' || !snap.did) return null;
  if (options?.expectedOwner && snap.did !== options.expectedOwner) return null;
  const owner = snap.did;

  const validMessages = input.messages.filter(
    m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim().length > 0,
  );
  if (validMessages.length === 0) return null;

  const mapKey = `${input.source}:${input.externalId}`;
  const importMap =
    batch?.importMap ??
    (await browserData
      .readLocalState<Record<string, ImportedConversationMapEntry>>(owner, IMPORT_MAP_STATE_KEY)
      .catch(() => undefined)) ??
    {};
  if (!isImportActive(owner, options?.signal)) return null;

  const formattedTitle = formatSourcePrefix(input.source, input.title);
  const existingConvs =
    batch?.existingConvs ??
    ((await browserData.list('conversation', owner).catch(() => [])) as unknown as Array<
      Conversation & { id: string }
    >);
  if (!isImportActive(owner, options?.signal)) return null;
  let targetConv: (Conversation & { id: string }) | undefined;

  const mappedEntry = importMap[mapKey];
  if (mappedEntry) {
    targetConv = existingConvs.find(c => c.id === mappedEntry.conversationId);
  }
  if (!targetConv) {
    targetConv = existingConvs.find(c => c.title.trim().toLowerCase() === formattedTitle.toLowerCase());
  }

  const nowMs = Date.now();
  const convCreatedAt = normalizeIsoTimestamp(
    input.createdAt ?? validMessages[0]?.createdAt,
    nowMs - validMessages.length * 1000,
  );
  const convUpdatedAt = normalizeIsoTimestamp(
    input.updatedAt ?? validMessages[validMessages.length - 1]?.createdAt,
    nowMs,
  );

  let created = false;
  if (!targetConv) {
    if (!isImportActive(owner, options?.signal)) return null;
    targetConv = await browserData.createDurable<Conversation & { id: string }>(
      'conversation',
      {
        title: formattedTitle,
        createdAt: convCreatedAt,
        updatedAt: convUpdatedAt,
      },
      owner,
    );
    created = true;
    if (batch) {
      batch.existingConvs.push(targetConv);
      batch.messagesByConvId.set(targetConv.id, []);
    }
  }

  if (!isImportActive(owner, options?.signal)) return null;
  let convMessages: Message[];
  if (batch) {
    convMessages = batch.messagesByConvId.get(targetConv.id) ?? [];
    if (!batch.messagesByConvId.has(targetConv.id)) batch.messagesByConvId.set(targetConv.id, convMessages);
  } else {
    const allExistingMessages = (await browserData.list('message', owner).catch(() => [])) as unknown as Message[];
    if (!isImportActive(owner, options?.signal)) return null;
    convMessages = allExistingMessages
      .filter(m => m.conversationId === targetConv!.id)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
  }

  const existingSignatures = new Set(convMessages.map(m => `${m.role}\0${m.content.trim()}`));

  let addedMessages = 0;
  const baseMs = Date.parse(convCreatedAt) || nowMs - validMessages.length * 1000;
  for (let i = 0; i < validMessages.length; i += 1) {
    if (!isImportActive(owner, options?.signal)) return null;
    const msg = validMessages[i]!;
    const sig = `${msg.role}\0${msg.content.trim()}`;
    if (existingSignatures.has(sig)) continue;
    existingSignatures.add(sig);

    const msgTimestamp = normalizeIsoTimestamp(msg.createdAt, baseMs + i * 1000);
    const savedMsg = await browserData.createDurable<Message>(
      'message',
      {
        conversationId: targetConv.id,
        role: msg.role,
        content: msg.content.trim(),
        createdAt: msgTimestamp,
      },
      owner,
    );
    convMessages.push(savedMsg);
    addedMessages += 1;
  }

  if (!isImportActive(owner, options?.signal)) return null;
  if (addedMessages > 0 || created) {
    if (!created && addedMessages > 0) {
      await browserData
        .updateDurable<Conversation>('conversation', targetConv.id, { updatedAt: convUpdatedAt }, owner)
        .catch(() => undefined);
    }
    if (!isImportActive(owner, options?.signal)) return null;
    try {
      const canCrdt = batch
        ? (batch.crdtAuthorized ??= await browserConversationCrdt.authorized(owner).catch(() => false))
        : await browserConversationCrdt.authorized(owner);
      if (canCrdt) {
        if (!isImportActive(owner, options?.signal)) return null;
        await browserConversationCrdt.adopt(owner, targetConv, convMessages);
      }
    } catch {
      /* CRDT adoption is best-effort if session protocol is not yet refreshed */
    }
  }

  if (!isImportActive(owner, options?.signal)) return null;
  importMap[mapKey] = {
    conversationId: targetConv.id,
    externalId: input.externalId,
    source: input.source,
    title: formattedTitle,
    messageCount: convMessages.length,
    updatedAt: convUpdatedAt,
  };
  if (batch) {
    batch.dirtyMap = true;
  } else {
    await browserData.writeLocalState(owner, IMPORT_MAP_STATE_KEY, importMap).catch(() => undefined);
  }

  return {
    conversationId: targetConv.id,
    created,
    addedMessages,
    totalMessages: convMessages.length,
  };
}

export async function upsertExternalConversationToDwn(
  input: ExternalConversationInput,
  options?: ConversationImportOptions,
): Promise<{
  conversationId: string;
  created: boolean;
  addedMessages: number;
  totalMessages: number;
} | null> {
  return upsertExternalConversationInternal(input, options);
}

export async function importExternalConversationsBatch(
  conversations: readonly ExternalConversationInput[],
  onProgress?: (completed: number, total: number, currentTitle: string) => void,
  options?: ConversationImportOptions,
): Promise<{
  importedConversations: number;
  updatedConversations: number;
  addedMessages: number;
  lastConversationId?: string;
  aborted?: boolean;
}> {
  const expectedOwner = options?.expectedOwner ?? browserData.getSnapshot().did;
  if (!expectedOwner || !isImportActive(expectedOwner, options?.signal)) {
    return {
      importedConversations: 0,
      updatedConversations: 0,
      addedMessages: 0,
      ...(options?.signal?.aborted ? { aborted: true } : {}),
    };
  }

  if (conversations.length === 0) {
    return { importedConversations: 0, updatedConversations: 0, addedMessages: 0 };
  }

  // Preload conversations, messages, and import map once for the whole batch (O(1) DWN scans).
  const [rawImportMap, rawExistingConvs, rawAllMessages] = await Promise.all([
    browserData
      .readLocalState<Record<string, ImportedConversationMapEntry>>(expectedOwner, IMPORT_MAP_STATE_KEY)
      .catch(() => undefined),
    browserData.list('conversation', expectedOwner).catch(() => []),
    browserData.list('message', expectedOwner).catch(() => []),
  ]);
  if (!isImportActive(expectedOwner, options?.signal)) {
    return { importedConversations: 0, updatedConversations: 0, addedMessages: 0, aborted: true };
  }

  const messagesByConvId = new Map<string, Message[]>();
  for (const msg of rawAllMessages as unknown as Message[]) {
    if (!msg?.conversationId) continue;
    const list = messagesByConvId.get(msg.conversationId);
    if (list) list.push(msg);
    else messagesByConvId.set(msg.conversationId, [msg]);
  }
  for (const list of messagesByConvId.values()) {
    list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
  }

  const batch: ImportBatchContext = {
    importMap: rawImportMap ?? {},
    existingConvs: [...(rawExistingConvs as unknown as Array<Conversation & { id: string }>)],
    messagesByConvId,
    dirtyMap: false,
  };

  let importedConversations = 0;
  let updatedConversations = 0;
  let addedMessages = 0;
  let lastConversationId: string | undefined;
  let aborted = false;

  try {
    for (let i = 0; i < conversations.length; i += 1) {
      if (!isImportActive(expectedOwner, options?.signal)) {
        aborted = true;
        break;
      }
      const item = conversations[i]!;
      onProgress?.(i + 1, conversations.length, item.title);
      let res: Awaited<ReturnType<typeof upsertExternalConversationInternal>>;
      try {
        res = await upsertExternalConversationInternal(
          item,
          {
            signal: options?.signal,
            expectedOwner,
          },
          batch,
        );
      } catch (error) {
        if (!isImportActive(expectedOwner, options?.signal)) {
          aborted = true;
          break;
        }
        throw error;
      }
      if (!res) {
        if (!isImportActive(expectedOwner, options?.signal)) {
          aborted = true;
          break;
        }
        continue;
      }
      lastConversationId = res.conversationId;
      if (res.created) importedConversations += 1;
      else if (res.addedMessages > 0) updatedConversations += 1;
      addedMessages += res.addedMessages;
    }
  } finally {
    if (batch.dirtyMap && isImportActive(expectedOwner)) {
      await browserData.writeLocalState(expectedOwner, IMPORT_MAP_STATE_KEY, batch.importMap).catch(() => undefined);
    }
  }

  if ((importedConversations > 0 || updatedConversations > 0) && isImportActive(expectedOwner, options?.signal)) {
    await browserData.flushPending(expectedOwner).catch(() => undefined);
    if (isImportActive(expectedOwner, options?.signal) && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('enbox:conversations-updated', {
          detail: { lastConversationId },
        }),
      );
    }
  }

  return {
    importedConversations,
    updatedConversations,
    addedMessages,
    lastConversationId,
    ...(aborted ? { aborted: true } : {}),
  };
}

export async function inflateRawBytes(
  compressed: Uint8Array,
  maxBytes = MAX_CONVERSATION_EXPORT_BYTES,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      'This browser does not support DecompressionStream for .zip archives; please upload conversations.json directly.',
    );
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(new Uint8Array(compressed))
    .then(() => writer.close())
    .catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          const limitMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
          const err = new Error(`Archive entry exceeds the ${limitMb} MiB decompression safety limit.`);
          await Promise.allSettled([reader.cancel(err), writer.abort(err)]);
          throw err;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function extractConversationsJsonFromZip(buffer: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minEocdSearch = Math.max(0, bytes.byteLength - 65558);
  for (let i = bytes.byteLength - 22; i >= minEocdSearch; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid .zip file: End of Central Directory not found.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');

  interface ZipCandidate {
    name: string;
    compressionMethod: number;
    compressedSize: number;
    localHeaderOffset: number;
    priority: number;
  }
  const candidates: ZipCandidate[] = [];

  let ptr = centralDirOffset;
  for (let idx = 0; idx < totalEntries && ptr + 46 <= bytes.byteLength; idx += 1) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(ptr + 10, true);
    const compressedSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);
    const name = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    const lower = name.toLowerCase();
    if (!lower.endsWith('.json') || lower.includes('__macosx')) continue;
    const baseName = lower.split('/').pop() || lower;
    const priority = baseName === 'conversations.json' ? 1 : baseName.includes('conversation') ? 2 : 3;
    candidates.push({
      name,
      compressionMethod,
      compressedSize,
      localHeaderOffset,
      priority,
    });
  }

  candidates.sort((a, b) => a.priority - b.priority);
  const target = candidates[0];
  if (!target) {
    throw new Error('No conversations.json file was found inside this .zip archive.');
  }

  const localPos = target.localHeaderOffset;
  if (localPos + 30 > bytes.byteLength || view.getUint32(localPos, true) !== 0x04034b50) {
    throw new Error('Corrupt .zip local file header.');
  }
  const localNameLen = view.getUint16(localPos + 26, true);
  const localExtraLen = view.getUint16(localPos + 28, true);
  const dataStart = localPos + 30 + localNameLen + localExtraLen;
  if (dataStart + target.compressedSize > bytes.byteLength) {
    throw new Error('Corrupt .zip archive entry bounds.');
  }
  const rawSlice = bytes.subarray(dataStart, dataStart + target.compressedSize);

  if (target.compressionMethod === 0) {
    if (rawSlice.byteLength > MAX_CONVERSATION_EXPORT_BYTES) {
      const limitMb = Math.round(MAX_CONVERSATION_EXPORT_BYTES / (1024 * 1024));
      throw new Error(`Archive entry exceeds the ${limitMb} MiB size safety limit.`);
    }
    return decoder.decode(rawSlice);
  }
  if (target.compressionMethod === 8) {
    const inflated = await inflateRawBytes(rawSlice, MAX_CONVERSATION_EXPORT_BYTES);
    return decoder.decode(inflated);
  }
  throw new Error(
    `Unsupported .zip compression method (${target.compressionMethod}). Please extract conversations.json and upload it directly.`,
  );
}

function extractChatGptMessageText(messageObj: Record<string, unknown>): string {
  const content = messageObj.content as Record<string, unknown> | undefined;
  if (!content || typeof content !== 'object') return '';
  const contentType = String(content.content_type || 'text');
  if (contentType !== 'text' && contentType !== 'multimodal_text') return '';
  if (Array.isArray(content.parts)) {
    const texts: string[] = [];
    for (const part of content.parts) {
      if (typeof part === 'string' && part.trim()) {
        texts.push(part.trim());
      } else if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
        texts.push(String((part as Record<string, unknown>).text).trim());
      }
    }
    return texts.join('\n\n').trim();
  }
  if (typeof content.text === 'string') return content.text.trim();
  return '';
}

function parseChatGptConversationItem(raw: Record<string, unknown>, idx: number): ExternalConversationInput | null {
  const mapping = raw.mapping as Record<string, Record<string, unknown>> | undefined;
  if (!mapping || typeof mapping !== 'object') return null;

  const orderedNodes: Array<Record<string, unknown>> = [];
  const currentNodeId = typeof raw.current_node === 'string' ? raw.current_node : undefined;
  if (currentNodeId && mapping[currentNodeId]) {
    const visited = new Set<string>();
    let cur: string | undefined = currentNodeId;
    while (cur && mapping[cur] && !visited.has(cur)) {
      visited.add(cur);
      orderedNodes.push(mapping[cur]!);
      cur = typeof mapping[cur]!.parent === 'string' ? String(mapping[cur]!.parent) : undefined;
    }
    orderedNodes.reverse();
  } else {
    orderedNodes.push(...Object.values(mapping));
  }

  const messages: ExternalConversationMessage[] = [];
  for (const node of orderedNodes) {
    const msg = node?.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') continue;
    const author = msg.author as Record<string, unknown> | undefined;
    const rawRole = typeof author?.role === 'string' ? author.role : '';
    if (rawRole !== 'user' && rawRole !== 'assistant') continue;
    const metadata = msg.metadata as Record<string, unknown> | undefined;
    if (metadata?.is_visually_hidden_from_conversation === true) continue;
    const text = extractChatGptMessageText(msg);
    if (!text) continue;
    messages.push({
      role: rawRole,
      content: text,
      createdAt: normalizeIsoTimestamp(msg.create_time, Date.now()),
    });
  }

  if (messages.length === 0) return null;
  const externalId = String(raw.id || raw.conversation_id || `chatgpt-${idx}`).trim();
  const title =
    typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : messages[0]!.content.slice(0, 72);
  return {
    externalId,
    title,
    source: 'chatgpt',
    messages,
    createdAt: normalizeIsoTimestamp(raw.create_time, Date.now()),
    updatedAt: normalizeIsoTimestamp(raw.update_time ?? raw.create_time, Date.now()),
  };
}

function parseClaudeConversationItem(raw: Record<string, unknown>, idx: number): ExternalConversationInput | null {
  const chatMessages = Array.isArray(raw.chat_messages) ? raw.chat_messages : undefined;
  if (!chatMessages) return null;

  const messages: ExternalConversationMessage[] = [];
  for (const item of chatMessages) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as Record<string, unknown>;
    const sender = String(msg.sender || msg.role || '').toLowerCase();
    const role: 'user' | 'assistant' | undefined =
      sender === 'human' || sender === 'user' ? 'user' : sender === 'assistant' ? 'assistant' : undefined;
    if (!role) continue;

    let text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (!text && Array.isArray(msg.content)) {
      const parts: string[] = [];
      for (const block of msg.content) {
        if (block && typeof block === 'object') {
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            parts.push(b.text.trim());
          }
        }
      }
      text = parts.join('\n\n').trim();
    }
    if (!text) continue;
    messages.push({
      role,
      content: text,
      createdAt: normalizeIsoTimestamp(msg.created_at ?? msg.createdAt, Date.now()),
    });
  }

  if (messages.length === 0) return null;
  const externalId = String(raw.uuid || raw.id || `claude-${idx}`).trim();
  const title =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : typeof raw.title === 'string' && raw.title.trim()
        ? raw.title.trim()
        : messages[0]!.content.slice(0, 72);
  return {
    externalId,
    title,
    source: 'claude',
    messages,
    createdAt: normalizeIsoTimestamp(raw.created_at ?? raw.createdAt, Date.now()),
    updatedAt: normalizeIsoTimestamp(raw.updated_at ?? raw.updatedAt ?? raw.created_at, Date.now()),
  };
}

export function parseConversationsJsonText(jsonText: string): ExternalConversationInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Could not parse JSON file. Upload a valid ChatGPT or Claude conversations.json or .zip export.');
  }

  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).conversations)
      ? ((parsed as Record<string, unknown>).conversations as unknown[])
      : parsed && typeof parsed === 'object'
        ? [parsed]
        : [];

  const results: ExternalConversationInput[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;

    if (rec.mapping && typeof rec.mapping === 'object') {
      const cg = parseChatGptConversationItem(rec, i);
      if (cg) results.push(cg);
      continue;
    }
    if (Array.isArray(rec.chat_messages)) {
      const cl = parseClaudeConversationItem(rec, i);
      if (cl) results.push(cl);
      continue;
    }
    if (Array.isArray(rec.messages)) {
      const msgs: ExternalConversationMessage[] = [];
      for (const m of rec.messages) {
        if (!m || typeof m !== 'object') continue;
        const mr = m as Record<string, unknown>;
        const role =
          mr.role === 'assistant' ? 'assistant' : mr.role === 'user' || mr.role === 'human' ? 'user' : undefined;
        const content =
          typeof mr.content === 'string' ? mr.content.trim() : typeof mr.text === 'string' ? mr.text.trim() : '';
        if (role && content) {
          msgs.push({
            role,
            content,
            ...(typeof mr.createdAt === 'string' ? { createdAt: mr.createdAt } : {}),
          });
        }
      }
      if (msgs.length > 0) {
        const src = rec.source === 'claude' || rec.source === 'chatgpt' ? rec.source : 'mcp';
        results.push({
          externalId: String(rec.externalId || rec.id || `import-${i}`),
          title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : msgs[0]!.content.slice(0, 72),
          source: src,
          messages: msgs,
          ...(typeof rec.updatedAt === 'string' ? { updatedAt: rec.updatedAt } : {}),
        });
      }
    }
  }

  return results.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export async function parseConversationArchiveFile(file: File): Promise<ExternalConversationInput[]> {
  const isZip =
    file.name.toLowerCase().endsWith('.zip') ||
    file.type === 'application/zip' ||
    file.type === 'application/x-zip-compressed';
  const jsonText = isZip ? await extractConversationsJsonFromZip(await file.arrayBuffer()) : await file.text();
  return parseConversationsJsonText(jsonText);
}
