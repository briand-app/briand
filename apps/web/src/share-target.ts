import { MAX_ATTACHMENTS_TOTAL_BYTES, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from '@briand/shared/attachments';

export const SHARE_TARGET_DB = 'briand-share-target';
export const SHARE_TARGET_STORE = 'pending';
const SHARE_TTL_MS = 15 * 60_000;

export interface PendingSharedFile {
  name: string;
  type: string;
  lastModified: number;
  blob: Blob;
}

export interface PendingSharePayload {
  id: string;
  title?: string;
  text?: string;
  url?: string;
  files: PendingSharedFile[];
  createdAt: number;
}

export interface ConsumedSharePayload {
  title?: string;
  text?: string;
  url?: string;
  files: File[];
}

function openShareDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_TARGET_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_TARGET_STORE)) {
        db.createObjectStore(SHARE_TARGET_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Share storage unavailable.'));
  });
}

export async function savePendingShare(payload: Omit<PendingSharePayload, 'id' | 'createdAt'>): Promise<string> {
  const id = `share-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const now = Date.now();
  let totalBytes = 0;
  const boundedFiles: PendingSharedFile[] = [];
  for (const file of payload.files.slice(0, MAX_ATTACHMENTS)) {
    const size = file.blob.size;
    if (size <= 0 || size > MAX_ATTACHMENT_BYTES || totalBytes + size > MAX_ATTACHMENTS_TOTAL_BYTES) continue;
    totalBytes += size;
    boundedFiles.push({
      name: (file.name || 'shared-file').slice(0, 200),
      type: (file.type || 'application/octet-stream').slice(0, 120),
      lastModified: Number.isFinite(file.lastModified) ? file.lastModified : now,
      blob: file.blob,
    });
  }
  const record: PendingSharePayload = {
    id,
    ...(payload.title ? { title: payload.title.slice(0, 300) } : {}),
    ...(payload.text ? { text: payload.text.slice(0, 12_000) } : {}),
    ...(payload.url ? { url: payload.url.slice(0, 2_000) } : {}),
    files: boundedFiles,
    createdAt: now,
  };
  const db = await openShareDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SHARE_TARGET_STORE, 'readwrite');
      tx.objectStore(SHARE_TARGET_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Could not store shared content.'));
    });
    return id;
  } finally {
    db.close();
  }
}

export async function consumePendingShare(id: string): Promise<ConsumedSharePayload | null> {
  if (!id || !/^share-[a-zA-Z0-9_-]{1,80}$/.test(id) || typeof indexedDB === 'undefined') return null;
  const db = await openShareDb();
  try {
    const record = await new Promise<PendingSharePayload | undefined>((resolve, reject) => {
      const tx = db.transaction(SHARE_TARGET_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_TARGET_STORE);
      const getReq = store.get(id);
      let found: PendingSharePayload | undefined;
      getReq.onsuccess = () => {
        found = getReq.result as PendingSharePayload | undefined;
        if (found) store.delete(id);
      };
      // Opportunistically clean expired entries.
      const cursorReq = store.openCursor();
      const cutoff = Date.now() - SHARE_TTL_MS;
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const val = cursor.value as PendingSharePayload | undefined;
        if (!val || val.createdAt < cutoff) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve(found);
      tx.onerror = () => reject(tx.error ?? new Error('Could not read shared content.'));
    });
    if (!record || Date.now() - record.createdAt > SHARE_TTL_MS) return null;
    const files = record.files.map(
      item => new File([item.blob], item.name, { type: item.type, lastModified: item.lastModified }),
    );
    return {
      ...(record.title ? { title: record.title } : {}),
      ...(record.text ? { text: record.text } : {}),
      ...(record.url ? { url: record.url } : {}),
      files,
    };
  } finally {
    db.close();
  }
}

export function extractUrlShareParams(
  searchParams: URLSearchParams,
): { title?: string; text?: string; url?: string } | null {
  const title = searchParams.get('share_title')?.trim() || searchParams.get('title')?.trim() || undefined;
  const text = searchParams.get('share_text')?.trim() || undefined;
  const url = searchParams.get('share_url')?.trim() || undefined;
  if (!title && !text && !url) return null;
  return {
    ...(title ? { title: title.slice(0, 300) } : {}),
    ...(text ? { text: text.slice(0, 12_000) } : {}),
    ...(url && /^https?:\/\//i.test(url) ? { url: url.slice(0, 2_000) } : {}),
  };
}

export function formatSharedDraftText(share: { title?: string; text?: string; url?: string }): string {
  const parts: string[] = [];
  if (share.title) parts.push(share.title);
  if (share.text && share.text !== share.title) parts.push(share.text);
  if (share.url && (!share.text || !share.text.includes(share.url))) parts.push(share.url);
  return parts.join('\n').trim();
}
