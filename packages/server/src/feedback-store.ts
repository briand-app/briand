import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import type {
  FeedbackBundleSummary,
  FeedbackIncludedSections,
  FeedbackRating,
  SharedFeedbackBundle,
} from '@briand/shared/traces';
import { isRecord } from '@briand/shared/record-schema';
import { expandProtectedSecrets, redactProtectedSecrets } from './policy.js';

const MAGIC = Buffer.from('BRFB01', 'ascii');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES;
export const MAX_FEEDBACK_BUNDLE_BYTES = 10 * 1024 * 1024;

const SENSITIVE_FIELD_RE =
  /^(?:privateKey|privateKeyJwk|secret|secretKey|apiKey|api_key|password|passphrase|pin|accessToken|refreshToken|seedPhrase|recoveryPhrase)$/i;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g;
const OPENROUTER_KEY_RE = /\bsk-or-v1-[A-Za-z0-9_-]{12,}/g;

export interface FeedbackSummaryDto {
  id: string;
  feedbackId: string;
  accountId: string;
  rating: FeedbackRating;
  note: string | null;
  conversationId: string | null;
  conversationTitle: string | null;
  targetMessageId: string | null;
  targetTraceId: string | null;
  briandVersion: string | null;
  messageCount: number;
  traceCount: number;
  appCount: number;
  uncompressedBytes: number;
  storedBytes: number;
  bundleDigest: string;
  createdAt: string;
}

export interface FeedbackCounts {
  total: number;
  up: number;
  down: number;
  note: number;
}

export interface FeedbackStoreOptions {
  path: string;
  masterSecret?: string | Uint8Array;
  protectedValues?: readonly string[];
  blobBaseUrl?: string;
  localBlobDir?: string;
  fetchImpl?: typeof fetch;
  onStateDirty?: () => void;
  onStateFlush?: () => Promise<void>;
}

export class FeedbackValidationError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'INVALID_FEEDBACK',
  ) {
    super(message);
    this.name = 'FeedbackValidationError';
  }
}

function deriveKey(masterKey: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', masterKey, salt, Buffer.from('briand-feedback-blob-v1', 'utf8'), 32));
}

function redactValue(value: unknown, expandedSecrets: readonly string[], depth = 0): unknown {
  if (depth > 30 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactProtectedSecrets(value, expandedSecrets)
      .replace(OPENROUTER_KEY_RE, '[redacted-key]')
      .replace(BEARER_RE, 'Bearer [redacted]');
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(item => redactValue(item, expandedSecrets, depth + 1));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const looksLikeJwk = typeof obj.kty === 'string' && ('crv' in obj || 'n' in obj);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(obj)) {
      if (SENSITIVE_FIELD_RE.test(key) || (looksLikeJwk && key === 'd')) {
        out[key] = '[redacted]';
        continue;
      }
      out[key] = redactValue(item, expandedSecrets, depth + 1);
    }
    return out;
  }
  return undefined;
}

function validateBundleInput(raw: unknown): SharedFeedbackBundle {
  if (!isRecord(raw)) throw new FeedbackValidationError('Feedback bundle must be a JSON object.');
  const serialized = JSON.stringify(raw);
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_FEEDBACK_BUNDLE_BYTES) {
    throw new FeedbackValidationError('Feedback bundle exceeds the 10 MB limit.', 413, 'FEEDBACK_TOO_LARGE');
  }
  const rating = raw.rating;
  if (rating !== 'up' && rating !== 'down' && rating !== 'note') {
    throw new FeedbackValidationError('rating must be "up", "down", or "note".');
  }
  if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > 4000)) {
    throw new FeedbackValidationError('note must be a string of at most 4000 characters.');
  }
  if (!isRecord(raw.includedSections)) {
    throw new FeedbackValidationError('includedSections is required.');
  }
  const includedSections: FeedbackIncludedSections = {
    messages: Boolean(raw.includedSections.messages),
    traces: Boolean(raw.includedSections.traces),
    apps: Boolean(raw.includedSections.apps),
    memoriesAndReceipts: Boolean(raw.includedSections.memoriesAndReceipts),
  };
  const feedbackId =
    typeof raw.feedbackId === 'string' && /^[A-Za-z0-9_-]{4,96}$/.test(raw.feedbackId)
      ? raw.feedbackId
      : `fb-${randomUUID()}`;
  const rawSummary = isRecord(raw.summary) ? raw.summary : {};
  const countNum = (val: unknown) =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
  const summary: FeedbackBundleSummary = {
    ...(typeof rawSummary.conversationTitle === 'string'
      ? { conversationTitle: rawSummary.conversationTitle.slice(0, 200) }
      : {}),
    messageCount: countNum(rawSummary.messageCount),
    traceCount: countNum(rawSummary.traceCount),
    appCount: countNum(rawSummary.appCount),
    appVersionCount: countNum(rawSummary.appVersionCount),
    memoryCount: countNum(rawSummary.memoryCount),
    reviewCount: countNum(rawSummary.reviewCount),
    receiptCount: countNum(rawSummary.receiptCount),
    jobCount: countNum(rawSummary.jobCount),
    approxBytes: countNum(rawSummary.approxBytes),
  };
  return {
    ...(raw as Record<string, unknown>),
    schemaVersion: 1,
    feedbackId,
    submittedAt: typeof raw.submittedAt === 'string' ? raw.submittedAt.slice(0, 64) : new Date().toISOString(),
    rating,
    ...(typeof raw.note === 'string' && raw.note.trim() ? { note: raw.note.trim().slice(0, 4000) } : {}),
    ...(typeof raw.briandVersion === 'string' ? { briandVersion: raw.briandVersion.slice(0, 80) } : {}),
    ...(typeof raw.targetMessageId === 'string' ? { targetMessageId: raw.targetMessageId.slice(0, 256) } : {}),
    ...(typeof raw.targetTraceId === 'string' ? { targetTraceId: raw.targetTraceId.slice(0, 256) } : {}),
    includedSections,
    summary,
  };
}

function rowToDto(row: Record<string, unknown>): FeedbackSummaryDto {
  return {
    id: String(row.id),
    feedbackId: String(row.feedback_id),
    accountId: String(row.account_id),
    rating: row.rating as FeedbackRating,
    note: row.note === null ? null : String(row.note),
    conversationId: row.conversation_id === null ? null : String(row.conversation_id),
    conversationTitle: row.conversation_title === null ? null : String(row.conversation_title),
    targetMessageId: row.target_message_id === null ? null : String(row.target_message_id),
    targetTraceId: row.target_trace_id === null ? null : String(row.target_trace_id),
    briandVersion: row.briand_version === null ? null : String(row.briand_version),
    messageCount: Number(row.message_count ?? 0),
    traceCount: Number(row.trace_count ?? 0),
    appCount: Number(row.app_count ?? 0),
    uncompressedBytes: Number(row.uncompressed_bytes ?? 0),
    storedBytes: Number(row.stored_bytes ?? 0),
    bundleDigest: String(row.bundle_digest),
    createdAt: String(row.created_at),
  };
}

export class FeedbackStore {
  readonly db: DatabaseSync;
  private readonly masterKey: Buffer;
  private readonly expandedSecrets: string[];
  private readonly blobBaseUrl?: string;
  private readonly localBlobDir?: string;
  private readonly memoryBlobs = new Map<string, Buffer>();
  private readonly fetchFn: typeof fetch;
  private readonly onStateDirty?: () => void;
  private readonly onStateFlush?: () => Promise<void>;

  constructor(options: FeedbackStoreOptions) {
    if (options.path !== ':memory:') {
      mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(options.path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS feedback_submissions (
        id TEXT PRIMARY KEY,
        feedback_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        rating TEXT NOT NULL,
        note TEXT,
        conversation_id TEXT,
        conversation_title TEXT,
        target_message_id TEXT,
        target_trace_id TEXT,
        briand_version TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        trace_count INTEGER NOT NULL DEFAULT 0,
        app_count INTEGER NOT NULL DEFAULT 0,
        uncompressed_bytes INTEGER NOT NULL DEFAULT 0,
        stored_bytes INTEGER NOT NULL DEFAULT 0,
        bundle_digest TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback_submissions(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_feedback_account ON feedback_submissions(account_id);
      CREATE INDEX IF NOT EXISTS idx_feedback_rating ON feedback_submissions(rating);
    `);

    const secretRaw = options.masterSecret
      ? typeof options.masterSecret === 'string'
        ? Buffer.from(options.masterSecret, 'utf8')
        : Buffer.from(options.masterSecret)
      : randomBytes(32);
    this.masterKey = secretRaw.byteLength > 0 ? secretRaw : randomBytes(32);
    this.expandedSecrets = expandProtectedSecrets([...(options.protectedValues ?? [])]);
    this.blobBaseUrl = options.blobBaseUrl ? options.blobBaseUrl.replace(/\/+$/, '') : undefined;
    this.localBlobDir = !this.blobBaseUrl ? options.localBlobDir : undefined;
    if (this.localBlobDir) {
      mkdirSync(this.localBlobDir, { recursive: true, mode: 0o700 });
    }
    this.fetchFn = options.fetchImpl ?? fetch;
    this.onStateDirty = options.onStateDirty;
    this.onStateFlush = options.onStateFlush;
  }

  private encryptBlob(id: string, jsonText: string): Buffer {
    const gz = gzipSync(Buffer.from(jsonText, 'utf8'));
    const salt = randomBytes(SALT_BYTES);
    const key = deriveKey(this.masterKey, salt);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(id, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(gz), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([MAGIC, salt, iv, tag, ciphertext]);
  }

  private decryptBlob(id: string, envelope: Buffer): SharedFeedbackBundle {
    if (envelope.byteLength <= HEADER_BYTES || !envelope.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error('Feedback blob envelope header is invalid.');
    }
    let offset = MAGIC.length;
    const salt = envelope.subarray(offset, offset + SALT_BYTES);
    offset += SALT_BYTES;
    const iv = envelope.subarray(offset, offset + IV_BYTES);
    offset += IV_BYTES;
    const tag = envelope.subarray(offset, offset + TAG_BYTES);
    offset += TAG_BYTES;
    const ciphertext = envelope.subarray(offset);
    const key = deriveKey(this.masterKey, salt);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(id, 'utf8'));
    decipher.setAuthTag(tag);
    const gz = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(gunzipSync(gz).toString('utf8')) as SharedFeedbackBundle;
  }

  private async putBlob(id: string, envelope: Buffer): Promise<void> {
    if (this.blobBaseUrl) {
      const res = await this.fetchFn(`${this.blobBaseUrl}/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(envelope),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`Feedback blob upload failed (${res.status}): ${msg.slice(0, 120)}`);
      }
      return;
    }
    if (this.localBlobDir) {
      writeFileSync(join(this.localBlobDir, `${id}.json.gz.enc`), envelope, { mode: 0o600 });
      return;
    }
    this.memoryBlobs.set(id, envelope);
  }

  private async getBlob(id: string): Promise<Buffer | undefined> {
    if (this.blobBaseUrl) {
      const res = await this.fetchFn(`${this.blobBaseUrl}/${encodeURIComponent(id)}`, {
        method: 'GET',
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 404) {
        await res.body?.cancel();
        return undefined;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`Feedback blob fetch failed (${res.status}).`);
      }
      return Buffer.from(await res.arrayBuffer());
    }
    if (this.localBlobDir) {
      const file = join(this.localBlobDir, `${id}.json.gz.enc`);
      return existsSync(file) ? readFileSync(file) : undefined;
    }
    return this.memoryBlobs.get(id);
  }

  private async deleteBlob(id: string): Promise<void> {
    if (this.blobBaseUrl) {
      await this.fetchFn(`${this.blobBaseUrl}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(15_000),
      }).catch(() => {});
      return;
    }
    if (this.localBlobDir) {
      rmSync(join(this.localBlobDir, `${id}.json.gz.enc`), { force: true });
      return;
    }
    this.memoryBlobs.delete(id);
  }

  private async notifyStateDirty(): Promise<void> {
    if (this.onStateFlush) {
      await this.onStateFlush().catch(() => this.onStateDirty?.());
    } else {
      this.onStateDirty?.();
    }
  }

  async save(
    accountId: string,
    rawBundle: unknown,
  ): Promise<{
    submissionId: string;
    feedbackId: string;
    createdAt: string;
    bytes: number;
  }> {
    const validated = validateBundleInput(rawBundle);
    const sanitized = redactValue({ ...validated, ownerDid: accountId }, this.expandedSecrets) as SharedFeedbackBundle;
    const jsonText = JSON.stringify(sanitized);
    const uncompressedBytes = Buffer.byteLength(jsonText, 'utf8');
    if (uncompressedBytes > MAX_FEEDBACK_BUNDLE_BYTES) {
      throw new FeedbackValidationError('Feedback bundle exceeds the 10 MB limit.', 413, 'FEEDBACK_TOO_LARGE');
    }
    const id = `fb-${randomUUID()}`;
    const envelope = this.encryptBlob(id, jsonText);
    const bundleDigest = createHash('sha256').update(jsonText).digest('hex');
    const createdAt = new Date().toISOString();
    const convId =
      (isRecord(sanitized.conversation) &&
        typeof sanitized.conversation.id === 'string' &&
        sanitized.conversation.id) ||
      (Array.isArray(sanitized.messages) &&
      isRecord(sanitized.messages[0]) &&
      typeof sanitized.messages[0].conversationId === 'string'
        ? sanitized.messages[0].conversationId
        : null);
    const convTitle =
      sanitized.summary.conversationTitle ??
      (isRecord(sanitized.conversation) && typeof sanitized.conversation.title === 'string'
        ? sanitized.conversation.title.slice(0, 200)
        : null);

    await this.putBlob(id, envelope);
    try {
      this.db
        .prepare(`
        INSERT INTO feedback_submissions (
          id, feedback_id, account_id, rating, note, conversation_id, conversation_title,
          target_message_id, target_trace_id, briand_version, message_count, trace_count, app_count,
          uncompressed_bytes, stored_bytes, bundle_digest, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          sanitized.feedbackId,
          accountId,
          sanitized.rating,
          sanitized.note ?? null,
          convId,
          convTitle,
          sanitized.targetMessageId ?? null,
          sanitized.targetTraceId ?? null,
          sanitized.briandVersion ?? null,
          Array.isArray(sanitized.messages) ? sanitized.messages.length : sanitized.summary.messageCount,
          Array.isArray(sanitized.traces) ? sanitized.traces.length : sanitized.summary.traceCount,
          Array.isArray(sanitized.apps) ? sanitized.apps.length : sanitized.summary.appCount,
          uncompressedBytes,
          envelope.byteLength,
          bundleDigest,
          createdAt,
        );
    } catch (err) {
      await this.deleteBlob(id);
      throw err;
    }

    await this.notifyStateDirty();
    return {
      submissionId: id,
      feedbackId: sanitized.feedbackId,
      createdAt,
      bytes: uncompressedBytes,
    };
  }

  count(): FeedbackCounts {
    const rows = this.db
      .prepare('SELECT rating, COUNT(*) AS cnt FROM feedback_submissions GROUP BY rating')
      .all() as Array<{ rating: string; cnt: number }>;
    const counts: FeedbackCounts = { total: 0, up: 0, down: 0, note: 0 };
    for (const row of rows) {
      const n = Number(row.cnt ?? 0);
      counts.total += n;
      if (row.rating === 'up') counts.up = n;
      else if (row.rating === 'down') counts.down = n;
      else if (row.rating === 'note') counts.note = n;
    }
    return counts;
  }

  list(filters: { accountId?: string; rating?: FeedbackRating; q?: string; limit?: number; offset?: number } = {}): {
    submissions: FeedbackSummaryDto[];
    total: number;
  } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters.accountId) {
      clauses.push('account_id = ?');
      params.push(filters.accountId);
    }
    if (filters.rating) {
      clauses.push('rating = ?');
      params.push(filters.rating);
    }
    if (filters.q) {
      clauses.push(
        "(LOWER(COALESCE(conversation_title, '')) LIKE ? OR LOWER(COALESCE(note, '')) LIKE ? OR LOWER(account_id) LIKE ? OR LOWER(id) LIKE ? OR LOWER(COALESCE(target_trace_id, '')) LIKE ?)",
      );
      const pat = `%${filters.q.toLowerCase()}%`;
      params.push(pat, pat, pat, pat, pat);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Math.floor(filters.limit ?? 50)));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM feedback_submissions ${where}`).get(...params) as {
      cnt: number;
    };
    const rows = this.db
      .prepare(`SELECT * FROM feedback_submissions ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
    return {
      submissions: rows.map(rowToDto),
      total: Number(totalRow?.cnt ?? 0),
    };
  }

  async get(id: string): Promise<{ summary: FeedbackSummaryDto; bundle: SharedFeedbackBundle } | undefined> {
    if (!/^fb-[A-Za-z0-9-]{4,80}$/.test(id)) return undefined;
    const row = this.db.prepare('SELECT * FROM feedback_submissions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const envelope = await this.getBlob(id);
    if (!envelope) return undefined;
    const bundle = this.decryptBlob(id, envelope);
    return { summary: rowToDto(row), bundle };
  }

  async delete(id: string): Promise<boolean> {
    if (!/^fb-[A-Za-z0-9-]{4,80}$/.test(id)) return false;
    const res = this.db.prepare('DELETE FROM feedback_submissions WHERE id = ?').run(id);
    await this.deleteBlob(id);
    if (Number(res.changes ?? 0) > 0) {
      await this.notifyStateDirty();
      return true;
    }
    return false;
  }

  close(): void {
    this.db.close();
  }
}
