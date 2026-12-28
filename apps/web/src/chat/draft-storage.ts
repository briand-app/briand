import { isConfidentialMode } from '../confidential/config';

const DRAFT_PREFIX = 'briand:draft:v1:';
const MAX_DRAFT_CHARS = 24_000;
const MAX_DRAFTS_PER_OWNER = 20;

interface StoredDraftEntry {
  text: string;
  updatedAt: number;
}

function defaultStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    // Confidential mode keeps unsent prompt drafts in sessionStorage so they survive
    // mobile tab reloads/evictions without persisting plaintext across full PWA close.
    return isConfidentialMode() ? window.sessionStorage : window.localStorage;
  } catch {
    return undefined;
  }
}

function ownerPrefix(owner: string): string {
  return `${DRAFT_PREFIX}${encodeURIComponent(owner)}:`;
}

function draftKey(owner: string, conversationId: string | null): string {
  return `${ownerPrefix(owner)}${conversationId ? encodeURIComponent(conversationId) : '__new__'}`;
}

function parseEntry(raw: string | null): StoredDraftEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { text?: unknown; updatedAt?: unknown };
    if (typeof parsed?.text !== 'string') return null;
    return {
      text: parsed.text.slice(0, MAX_DRAFT_CHARS),
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Reads an unsent composer draft for the given owner and conversation (or `__new__`). */
export function readSavedDraft(owner: string, conversationId: string | null, storage = defaultStorage()): string {
  if (!owner || !storage) return '';
  try {
    return parseEntry(storage.getItem(draftKey(owner, conversationId)))?.text ?? '';
  } catch {
    return '';
  }
}

/** Persists a composer draft, deleting empty drafts and pruning beyond 20 drafts per owner. */
export function writeSavedDraft(
  owner: string,
  conversationId: string | null,
  text: string,
  storage = defaultStorage(),
): void {
  if (!owner || !storage) return;
  const key = draftKey(owner, conversationId);
  try {
    if (!text.trim()) {
      storage.removeItem(key);
      return;
    }
    const entry: StoredDraftEntry = { text: text.slice(0, MAX_DRAFT_CHARS), updatedAt: Date.now() };
    storage.setItem(key, JSON.stringify(entry));

    const prefix = ownerPrefix(owner);
    const matchingKeys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(prefix)) matchingKeys.push(k);
    }
    if (matchingKeys.length > MAX_DRAFTS_PER_OWNER) {
      const entries = matchingKeys.map(k => ({ key: k, updatedAt: parseEntry(storage.getItem(k))?.updatedAt ?? 0 }));
      entries.sort((a, b) => a.updatedAt - b.updatedAt || a.key.localeCompare(b.key));
      for (let i = 0; i < entries.length - MAX_DRAFTS_PER_OWNER; i++) {
        storage.removeItem(entries[i]!.key);
      }
    }
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

/** Removes the saved draft for a single conversation (or `__new__`). */
export function clearSavedDraft(owner: string, conversationId: string | null, storage = defaultStorage()): void {
  if (!owner || !storage) return;
  try {
    storage.removeItem(draftKey(owner, conversationId));
  } catch {
    // Ignore storage failures.
  }
}

/** Removes the saved draft only if its stored text still matches `expectedText`, preserving newer edits. */
export function clearSavedDraftIfMatches(
  owner: string,
  conversationId: string | null,
  expectedText: string,
  storage = defaultStorage(),
): void {
  if (!owner || !storage) return;
  const key = draftKey(owner, conversationId);
  try {
    const stored = parseEntry(storage.getItem(key))?.text;
    if (stored === expectedText.slice(0, MAX_DRAFT_CHARS)) {
      storage.removeItem(key);
    }
  } catch {
    // Ignore storage failures.
  }
}

/** Removes all persisted composer drafts for an owner on account switch or disconnect. */
export function clearAllOwnerDrafts(owner: string, storage = defaultStorage()): void {
  if (!owner || !storage) return;
  const prefix = ownerPrefix(owner);
  try {
    const toDelete: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(prefix)) toDelete.push(k);
    }
    for (const k of toDelete) storage.removeItem(k);
  } catch {
    // Ignore storage failures.
  }
}
