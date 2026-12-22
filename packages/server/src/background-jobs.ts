import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '@briand/shared/record-schema';
import { OwnerChangeListeners } from './change-feed.js';
import {
  BACKGROUND_JOB_KINDS,
  type AppPublicationState,
  type BackgroundJob,
  type BackgroundJobEvent,
  type BackgroundJobKind,
  type BackgroundJobStatus,
  type BackgroundSchedule,
  type JobSteeringNote,
  type TurnPlanPreview,
  type TurnPlanStep,
} from '@briand/shared/background-jobs';
import { detectCredentialLeak } from '@briand/shared/memory';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  MAX_BRIEFINGS_PER_OWNER,
  MAX_PUSH_SUBSCRIPTIONS_PER_OWNER,
  type NotificationPreferences,
  type PushSubscriptionPublic,
  type RoutineBriefing,
  type RoutineDefinition,
} from '@briand/shared/routines';
import { sanitizeAppVerificationSummary } from '@briand/shared/app-artifacts';
import { sanitizeWebSources } from '@briand/shared/web-sources';
import type { ModuleOverlapDraft } from '@briand/shared/module-decision';
import { MODULE_PROPOSAL_WAIT_CODE, type ModuleProposalCheckpoint } from '@briand/shared/module-proposal';

export class BackgroundJobError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
export class JobLeaseLostError extends BackgroundJobError {
  constructor() {
    super('This execution no longer owns the job.', 'JOB_LEASE_LOST', 409);
  }
}
export interface EnqueueJob {
  ownerDid: string;
  kind: BackgroundJobKind;
  title: string;
  input: unknown;
  idempotencyKey: string;
  maxAttempts?: number;
  availableAt?: number;
  origin?: BackgroundJob['origin'];
  parentId?: string;
}
export interface JobLease {
  job: BackgroundJob;
  ownerDid: string;
  token: string;
  generation: number;
  expiresAt: number;
  input: unknown;
  checkpoint: unknown;
}
type Row = { id: string; owner_did: string; status: BackgroundJobStatus; stage: string; [key: string]: any };
const iso = (time: number) => new Date(time).toISOString();
const MAX_INPUT_BYTES = 512 * 1024;
const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
const MAX_QUEUED_PER_OWNER = 100;
const referenceKeys = new Set([
  'id',
  'sourceId',
  'recordId',
  'conversationId',
  'sourceConversationId',
  'conversationExternalId',
  'messageId',
  'sourceMessageId',
  'memoryId',
  'conversationKey',
  'externalId',
  'parentId',
]);
function sourceReferences(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) sourceReferences(item, found);
  } else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) {
      if (referenceKeys.has(key) && typeof item === 'string') found.add(item);
      else if (item && typeof item === 'object') sourceReferences(item, found);
    }
  return found;
}

function boundedJson(value: unknown, maxBytes = MAX_INPUT_BYTES): string {
  const encoded = JSON.stringify(value ?? null);
  if (Buffer.byteLength(encoded) > maxBytes) {
    throw new BackgroundJobError('Job data is too large.', 'JOB_INPUT_TOO_LARGE', 413);
  }
  return encoded;
}
function boundedText(value: string, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new BackgroundJobError(`Invalid ${label}.`, 'INVALID_JOB');
  }
  return value.trim();
}

/** Single-authority durable queue. Payloads, checkpoints, results and titles are
 * encrypted at rest. Only routing/status metadata is plaintext. Never persist
 * wallet keys here; inputs reference records or contain bounded source material.
 * Claims and schedule occurrences use BEGIN IMMEDIATE across DB connections. */
export class BackgroundJobLedger {
  /** Told which owner's jobs changed after every recorded job event. */
  readonly changes = new OwnerChangeListeners();
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  private readonly now: () => number;
  private closed = false;

  constructor(options: { path: string; secret: string | Uint8Array; now?: () => number }) {
    const secret = Buffer.from(options.secret);
    if (secret.byteLength < 32) throw new Error('Background job encryption requires a secret of at least 32 bytes.');
    this.key = Buffer.from(hkdfSync('sha256', secret, 'enbox-background-jobs-v1', 'payload encryption', 32));
    this.now = options.now ?? Date.now;
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(options.path);
    if (options.path !== ':memory:') chmodSync(options.path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS background_forgotten_sources (owner_did TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(owner_did,digest));
      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY, owner_did TEXT NOT NULL, kind TEXT NOT NULL,
        idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
        payload TEXT NOT NULL, checkpoint TEXT, result TEXT, error TEXT,
        status TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL,
        lease_token TEXT, lease_generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER,
        available_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        UNIQUE(owner_did, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS background_jobs_due ON background_jobs(status, available_at, lease_until);
      CREATE INDEX IF NOT EXISTS background_jobs_owner ON background_jobs(owner_did, created_at DESC);
      CREATE TABLE IF NOT EXISTS background_job_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL,
        owner_did TEXT NOT NULL, status TEXT NOT NULL, stage TEXT NOT NULL, created_at INTEGER NOT NULL,
        FOREIGN KEY(job_id) REFERENCES background_jobs(id)
      );
      CREATE INDEX IF NOT EXISTS background_events_owner ON background_job_events(owner_did, sequence);
      CREATE TABLE IF NOT EXISTS background_job_outbox (
        id TEXT PRIMARY KEY, owner_did TEXT NOT NULL, parent_id TEXT NOT NULL,
        payload TEXT NOT NULL, created_at INTEGER NOT NULL,
        FOREIGN KEY(parent_id) REFERENCES background_jobs(id)
      );
      CREATE TABLE IF NOT EXISTS background_schedules (
        id TEXT PRIMARY KEY, owner_did TEXT NOT NULL, kind TEXT NOT NULL,
        payload TEXT NOT NULL, interval_ms INTEGER NOT NULL, enabled INTEGER NOT NULL,
        next_run_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS background_schedules_due ON background_schedules(enabled, next_run_at);
      CREATE TABLE IF NOT EXISTS background_owner_activity (
        owner_did TEXT PRIMARY KEY,
        last_activity_at INTEGER NOT NULL,
        last_dream_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS background_job_retry_keys (
        owner_did TEXT NOT NULL,
        job_id TEXT NOT NULL,
        retry_key TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(owner_did, job_id, retry_key),
        FOREIGN KEY(job_id) REFERENCES background_jobs(id)
      );
      CREATE TABLE IF NOT EXISTS background_routines (
        id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS background_routines_owner ON background_routines(owner_did, created_at);
      CREATE TABLE IF NOT EXISTS background_routine_briefings (
        id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        routine_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        read_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS background_briefings_owner ON background_routine_briefings(owner_did, created_at DESC);
      CREATE TABLE IF NOT EXISTS background_push_subscriptions (
        id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        endpoint_hash TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(owner_did, endpoint_hash)
      );
      CREATE INDEX IF NOT EXISTS background_push_owner ON background_push_subscriptions(owner_did);
      CREATE TABLE IF NOT EXISTS background_notification_prefs (
        owner_did TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS background_job_steerings (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        owner_did TEXT NOT NULL,
        payload TEXT NOT NULL,
        applied_at INTEGER,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(job_id) REFERENCES background_jobs(id)
      );
      CREATE INDEX IF NOT EXISTS background_job_steerings_job ON background_job_steerings(owner_did, job_id, created_at);
    `);
    // Parent IDs were formerly kept only in the encrypted payload. New builds
    // can retrieve their publication directly, including after queue restarts.
    const columns = this.db.prepare('PRAGMA table_info(background_jobs)').all();
    if (!columns.some(column => column.name === 'parent_job_id')) {
      this.db.exec('ALTER TABLE background_jobs ADD COLUMN parent_job_id TEXT');
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS background_job_children ON background_jobs(owner_did,parent_job_id,kind,created_at DESC)',
    );
  }

  private seal(owner: string, id: string, field: string, value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`${owner}\0${id}\0${field}`));
    const maxBytes = field === 'checkpoint' ? MAX_CHECKPOINT_BYTES : MAX_INPUT_BYTES;
    const data = Buffer.concat([cipher.update(boundedJson(value, maxBytes)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }
  private unseal(owner: string, id: string, field: string, value: string | null): any {
    if (value === null) return undefined;
    const bytes = Buffer.from(value, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(`${owner}\0${id}\0${field}`));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private event(row: Pick<Row, 'id' | 'owner_did' | 'status' | 'stage'>): void {
    this.db
      .prepare('INSERT INTO background_job_events(job_id,owner_did,status,stage,created_at) VALUES(?,?,?,?,?)')
      .run(row.id, row.owner_did, row.status, row.stage, this.now());
    this.changes.emit(row.owner_did, row.id);
    // A build shows its publication's progress, so the build changes with it.
    const parent = (
      this.db
        .prepare('SELECT parent_job_id FROM background_jobs WHERE owner_did=? AND id=?')
        .get(row.owner_did, row.id) as { parent_job_id?: string | null } | undefined
    )?.parent_job_id;
    if (parent) this.changes.emit(row.owner_did, parent);
  }
  private row(owner: string, id: string): Row {
    const row = this.db.prepare('SELECT * FROM background_jobs WHERE owner_did=? AND id=?').get(owner, id) as
      | Row
      | undefined;
    if (!row) throw new BackgroundJobError('Job not found.', 'JOB_NOT_FOUND', 404);
    return row;
  }
  private publicJob(row: Row): BackgroundJob {
    const payload = this.unseal(row.owner_did, row.id, 'payload', row.payload);
    const checkpoint =
      row.kind === 'assistant.turn' && row.checkpoint
        ? this.unseal(row.owner_did, row.id, 'checkpoint', row.checkpoint)
        : undefined;
    const appCheckpoint =
      row.kind === 'apps.build' && row.checkpoint && row.stage !== 'forgotten'
        ? (this.unseal(row.owner_did, row.id, 'checkpoint', row.checkpoint) as
            | {
                sourceRepairs?: unknown;
                repairs?: unknown;
                formatRepairs?: unknown;
                visualRepairs?: unknown;
                moduleLabels?: unknown;
                manifest?: { name?: unknown };
                verification?: unknown;
              }
            | undefined)
        : undefined;
    const rawSourceRepairs =
      typeof appCheckpoint?.sourceRepairs === 'number'
        ? appCheckpoint.sourceRepairs
        : typeof appCheckpoint?.repairs === 'number'
          ? appCheckpoint.repairs
          : undefined;
    const appRepairs =
      rawSourceRepairs !== undefined && rawSourceRepairs > 0 ? Math.floor(rawSourceRepairs) : undefined;
    const appFormatRepairs =
      typeof appCheckpoint?.formatRepairs === 'number' && appCheckpoint.formatRepairs > 0
        ? Math.floor(appCheckpoint.formatRepairs)
        : undefined;
    const appVisualRepairs =
      typeof appCheckpoint?.visualRepairs === 'number' && appCheckpoint.visualRepairs > 0
        ? Math.floor(appCheckpoint.visualRepairs)
        : undefined;
    const appName =
      typeof appCheckpoint?.manifest?.name === 'string' && appCheckpoint.manifest.name.trim()
        ? appCheckpoint.manifest.name.trim().slice(0, 80)
        : undefined;
    const moduleLabels = Array.isArray(appCheckpoint?.moduleLabels)
      ? appCheckpoint.moduleLabels
          .filter((label): label is string => typeof label === 'string' && label.trim().length > 0)
          .map(label => label.trim().slice(0, 60))
          .slice(0, 12)
      : undefined;
    const checkpointVerification = sanitizeAppVerificationSummary(appCheckpoint?.verification);
    const failedTurnInput =
      row.kind === 'assistant.turn' &&
      row.stage !== 'forgotten' &&
      ['failed', 'waiting_configuration'].includes(row.status) &&
      payload.input &&
      typeof payload.input === 'object'
        ? (payload.input as { conversationId?: unknown; text?: unknown })
        : undefined;
    const conversationProgress = checkpoint?.conversation?.id
      ? { ...checkpoint.conversation.data, id: checkpoint.conversation.id }
      : typeof failedTurnInput?.conversationId === 'string' && failedTurnInput.conversationId
        ? { id: failedTurnInput.conversationId }
        : undefined;
    const userMessageProgress = checkpoint?.userMessage?.id
      ? { ...checkpoint.userMessage.data, id: checkpoint.userMessage.id }
      : typeof failedTurnInput?.text === 'string' && failedTurnInput.text.trim()
        ? {
            id: `pending-${row.id}`,
            logicalId: `${row.id}-user`,
            role: 'user',
            content: failedTurnInput.text,
            createdAt: iso(row.created_at),
          }
        : undefined;
    const result = this.unseal(row.owner_did, row.id, 'result', row.result);
    let publicationJob: BackgroundJob | undefined;
    let publicationState: AppPublicationState | undefined;
    if (row.kind === 'apps.build' && row.status === 'succeeded' && result?.app) {
      const publication =
        this.db
          .prepare(
            "SELECT * FROM background_jobs WHERE owner_did=? AND parent_job_id=? AND kind='apps.publish' ORDER BY created_at DESC,rowid DESC LIMIT 1",
          )
          .get(row.owner_did, row.id) ??
        (payload.input?.publish
          ? this.db
              .prepare("SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=? AND kind='apps.publish'")
              .get(row.owner_did, `publish:${row.id}`)
          : undefined);
      if (publication) publicationJob = this.publicJob(publication as Row);
      const held = result.publicationState === 'held' && !publication;
      if (publication) {
        publicationState =
          publicationJob!.status === 'succeeded'
            ? 'published'
            : publicationJob!.status === 'failed'
              ? 'failed'
              : publicationJob!.status === 'cancelled'
                ? 'not_requested'
                : 'pending';
        result.publicationRequested = publicationJob!.status !== 'cancelled';
        result.publicationJobId = publication.id;
        result.publicationState = publicationState;
      } else if (held) {
        publicationState = 'held';
        result.publicationRequested = false;
        result.publicationState = 'held';
      } else if (
        payload.input?.publish &&
        result.publicationRequested !== false &&
        result.publicationState !== 'not_requested'
      ) {
        publicationState = 'pending';
        result.publicationRequested = true;
        result.publicationState = 'pending';
      } else {
        publicationState = 'not_requested';
        result.publicationRequested = false;
        result.publicationState = 'not_requested';
      }
    }
    const resultVerification = sanitizeAppVerificationSummary(result?.verification ?? result?.app?.verification);
    const verification = resultVerification ?? checkpointVerification;
    const isWaitingOnOwner = row.status === 'waiting_permission' || row.status === 'waiting_review';
    const waitingDraftText =
      isWaitingOnOwner && typeof checkpoint?.draft?.content === 'string' && checkpoint.draft.content.trim()
        ? checkpoint.draft.content.slice(0, 24_000)
        : undefined;
    const waitingDraftSources =
      waitingDraftText && Array.isArray(checkpoint?.draft?.sources) && checkpoint.draft.sources.length
        ? sanitizeWebSources(checkpoint.draft.sources)
        : undefined;
    const steerings =
      row.stage !== 'forgotten' && (row.kind === 'assistant.turn' || row.kind === 'apps.build')
        ? this.listSteerings(row.owner_did, row.id)
        : [];
    const planPreview =
      row.stage !== 'forgotten' &&
      row.kind === 'assistant.turn' &&
      checkpoint?.plan &&
      typeof checkpoint.plan === 'object' &&
      !Array.isArray(checkpoint.plan) &&
      typeof checkpoint.plan.summary === 'string' &&
      Array.isArray(checkpoint.plan.steps)
        ? (checkpoint.plan as TurnPlanPreview)
        : undefined;
    const progress =
      checkpoint ||
      conversationProgress ||
      userMessageProgress ||
      appName ||
      (moduleLabels && moduleLabels.length > 0) ||
      appRepairs !== undefined ||
      appFormatRepairs !== undefined ||
      appVisualRepairs !== undefined ||
      verification ||
      publicationState ||
      steerings.length > 0 ||
      planPreview
        ? {
            ...(typeof checkpoint?.partialText === 'string' ? { text: checkpoint.partialText } : {}),
            ...(waitingDraftText ? { draftText: waitingDraftText } : {}),
            ...(waitingDraftSources?.length ? { draftSources: waitingDraftSources } : {}),
            ...(checkpoint?.answerReady === true ? { answerReady: true } : {}),
            ...(typeof checkpoint?.activity === 'string' && checkpoint.activity.trim()
              ? { activity: checkpoint.activity.slice(0, 120) }
              : {}),
            ...(Array.isArray(checkpoint?.steps) ? { steps: checkpoint.steps.slice(-12) } : {}),
            ...(steerings.length ? { steerings } : {}),
            ...(planPreview ? { plan: planPreview } : {}),
            ...(conversationProgress ? { conversation: conversationProgress } : {}),
            ...(userMessageProgress ? { userMessage: userMessageProgress } : {}),
            ...(appName ? { appName } : {}),
            ...(moduleLabels?.length ? { moduleLabels } : {}),
            ...(appRepairs !== undefined ? { repairs: appRepairs, maxRepairs: 3 } : {}),
            ...(appFormatRepairs !== undefined ? { formatRepairs: appFormatRepairs, maxFormatRepairs: 2 } : {}),
            ...(appVisualRepairs !== undefined ? { visualRepairs: appVisualRepairs, maxVisualRepairs: 1 } : {}),
            ...(verification ? { verification } : {}),
            ...(publicationState ? { publicationState } : {}),
          }
        : undefined;
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      title: payload.title,
      stage: row.stage,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      nextAttemptAt: iso(row.available_at),
      ...(row.completed_at !== null ? { completedAt: iso(row.completed_at) } : {}),
      ...(row.error !== null ? { error: this.unseal(row.owner_did, row.id, 'error', row.error) } : {}),
      ...(row.result !== null ? { result } : {}),
      ...((row.kind === 'apps.build' || row.kind === 'apps.publish') && payload.input?.context
        ? { appContext: payload.input.context }
        : {}),
      ...(publicationJob ? { publicationJob } : {}),
      ...(progress ? { progress } : {}),
      ...(payload.origin ? { origin: payload.origin } : {}),
    };
  }

  private insert(input: EnqueueJob): Row {
    const owner = boundedText(input.ownerDid, 'owner', 2048);
    if (!owner.startsWith('did:')) throw new BackgroundJobError('Invalid owner.', 'INVALID_JOB');
    if (!BACKGROUND_JOB_KINDS.includes(input.kind))
      throw new BackgroundJobError('Unsupported job kind.', 'INVALID_JOB');
    const key = boundedText(input.idempotencyKey, 'idempotency key', 240);
    const title = boundedText(input.title, 'job title', 160);
    const maxAttempts = input.maxAttempts ?? 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10)
      throw new BackgroundJobError('Invalid retry limit.', 'INVALID_JOB');
    if (
      input.origin &&
      (!['site', 'mcp', 'system'].includes(input.origin.channel) ||
        typeof input.origin.actorId !== 'string' ||
        input.origin.actorId.length > 2048)
    )
      throw new BackgroundJobError('Invalid job origin.', 'INVALID_JOB');
    const sanitizedOrigin = input.origin
      ? {
          channel: input.origin.channel,
          actorId: input.origin.actorId,
          ...(input.origin.grantGeneration !== undefined ? { grantGeneration: input.origin.grantGeneration } : {}),
          ...(input.origin.lineageGeneration !== undefined
            ? { lineageGeneration: input.origin.lineageGeneration }
            : {}),
          ...(Array.isArray(input.origin.grantedScopes)
            ? {
                grantedScopes: [
                  ...new Set(
                    input.origin.grantedScopes
                      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 64)
                      .map(s => s.trim()),
                  ),
                ].sort(),
              }
            : {}),
        }
      : undefined;
    const resolvedLineage =
      sanitizedOrigin?.channel === 'mcp'
        ? (sanitizedOrigin.lineageGeneration ?? sanitizedOrigin.grantGeneration)
        : undefined;
    const hashOrigin =
      sanitizedOrigin?.channel === 'mcp'
        ? {
            channel: sanitizedOrigin.channel,
            actorId: sanitizedOrigin.actorId,
            ...(resolvedLineage !== undefined ? { lineageGeneration: resolvedLineage } : {}),
          }
        : undefined;
    const payload = {
      title,
      input: input.input ?? null,
      ...(sanitizedOrigin ? { origin: sanitizedOrigin } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
    };
    boundedJson(payload);
    if (
      [...sourceReferences(payload)].some(reference =>
        this.db
          .prepare('SELECT 1 FROM background_forgotten_sources WHERE owner_did=? AND digest=?')
          .get(owner, this.referenceDigest(owner, reference)),
      )
    )
      throw new BackgroundJobError(
        'This source was forgotten. Start a new conversation to save new information.',
        'SOURCE_FORGOTTEN',
        410,
      );
    const hash = createHmac('sha256', this.key)
      .update(canonicalJson({ kind: input.kind, input: payload.input, ...(hashOrigin ? { origin: hashOrigin } : {}) }))
      .digest('hex');
    const existing = this.db
      .prepare('SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=?')
      .get(owner, key) as Row | undefined;
    if (existing) {
      const hashesMatch = (a: string, b: string): boolean => {
        const ab = Buffer.from(a, 'hex');
        const bb = Buffer.from(b, 'hex');
        return ab.byteLength === bb.byteLength && ab.byteLength > 0 && timingSafeEqual(ab, bb);
      };
      if (!hashesMatch(String(existing.request_hash), hash)) {
        let legacyMatch = false;
        if (sanitizedOrigin?.channel === 'mcp' && resolvedLineage !== undefined && existing.kind === input.kind) {
          const existingPayload = this.unseal(owner, existing.id, 'payload', existing.payload) as {
            input?: unknown;
            origin?: BackgroundJob['origin'];
          } | null;
          const existingOrigin = existingPayload?.origin;
          const existingLineage = existingOrigin?.lineageGeneration ?? existingOrigin?.grantGeneration;
          if (
            existingOrigin?.channel === 'mcp' &&
            existingOrigin.actorId === sanitizedOrigin.actorId &&
            existingLineage !== undefined &&
            existingLineage === resolvedLineage &&
            canonicalJson(existingPayload?.input ?? null) === canonicalJson(payload.input)
          ) {
            const legacyHashOrigin = {
              channel: 'mcp' as const,
              actorId: existingOrigin.actorId,
              ...(existingOrigin.grantGeneration !== undefined
                ? { grantGeneration: existingOrigin.grantGeneration }
                : {}),
              ...(existingOrigin.lineageGeneration !== undefined
                ? { lineageGeneration: existingOrigin.lineageGeneration }
                : {}),
            };
            const legacyHash = createHmac('sha256', this.key)
              .update(
                canonicalJson({ kind: existing.kind, input: existingPayload?.input ?? null, origin: legacyHashOrigin }),
              )
              .digest('hex');
            legacyMatch = hashesMatch(String(existing.request_hash), legacyHash);
          }
        }
        if (!legacyMatch) {
          throw new BackgroundJobError(
            'This request key was already used for different work.',
            'JOB_KEY_CONFLICT',
            409,
          );
        }
      }
      return existing;
    }
    const count = this.db
      .prepare(
        "SELECT count(*) AS n FROM background_jobs WHERE owner_did=? AND status IN ('queued','running','waiting_permission','waiting_review','waiting_configuration')",
      )
      .get(owner) as { n: number };
    if (count.n >= MAX_QUEUED_PER_OWNER)
      throw new BackgroundJobError('Too much work is already pending for this account.', 'JOB_QUOTA', 429);
    const now = this.now();
    const availableAt = input.availableAt ?? now;
    if (!Number.isSafeInteger(availableAt) || availableAt < 0)
      throw new BackgroundJobError('Invalid scheduled time.', 'INVALID_JOB');
    const id = `job-${randomUUID()}`;
    this.db
      .prepare(`INSERT INTO background_jobs(id,owner_did,kind,idempotency_key,request_hash,payload,status,max_attempts,available_at,created_at,updated_at,parent_job_id)
      VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?)`)
      .run(
        id,
        owner,
        input.kind,
        key,
        hash,
        this.seal(owner, id, 'payload', payload),
        maxAttempts,
        availableAt,
        now,
        now,
        input.parentId ?? null,
      );
    if (
      ['assistant.turn', 'capture.records', 'capture.undo', 'conversation.sync', 'memory.propose'].includes(input.kind)
    ) {
      this.db
        .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,0)
        ON CONFLICT(owner_did) DO UPDATE SET last_activity_at=MAX(background_owner_activity.last_activity_at,excluded.last_activity_at)`)
        .run(owner, now);
    }
    const row = this.row(owner, id);
    this.event(row);
    return row;
  }
  enqueue(input: EnqueueJob): BackgroundJob {
    return this.transaction(() => this.publicJob(this.insert(input)));
  }
  get(owner: string, id: string): BackgroundJob {
    return this.publicJob(this.row(owner, id));
  }
  findByIdempotencyKey(owner: string, idempotencyKey: string): BackgroundJob | undefined {
    const row = this.db
      .prepare('SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=?')
      .get(owner, idempotencyKey) as Row | undefined;
    return row ? this.publicJob(row) : undefined;
  }
  /** The input a job was submitted with, so a requester can be shown what it asked for. */
  input(owner: string, id: string): unknown {
    return this.unseal(owner, id, 'payload', this.row(owner, id).payload).input;
  }
  list(
    owner: string,
    options: { limit?: number; activeOnly?: boolean; kind?: BackgroundJobKind } = {},
  ): BackgroundJob[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    const rows = this.db
      .prepare(
        `SELECT * FROM background_jobs WHERE owner_did=? ${options.kind ? 'AND kind=?' : ''} ${options.activeOnly ? "AND status IN ('queued','running','waiting_permission','waiting_review','waiting_configuration')" : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(owner, ...(options.kind ? [options.kind] : []), limit) as Row[];
    return rows.map(row => this.publicJob(row));
  }
  /** The newest event for this owner, so clients can ask only for later changes. */
  latestEventSequence(owner: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM background_job_events WHERE owner_did=?')
      .get(owner) as { sequence: number };
    return Number(row.sequence);
  }
  events(owner: string, after = 0, jobId?: string): BackgroundJobEvent[] {
    if (!Number.isSafeInteger(after) || after < 0) throw new BackgroundJobError('Invalid event cursor.', 'INVALID_JOB');
    if (jobId) this.row(owner, jobId);
    const rows = jobId
      ? this.db
          .prepare(
            'SELECT * FROM background_job_events WHERE owner_did=? AND job_id=? AND sequence>? ORDER BY sequence LIMIT 200',
          )
          .all(owner, jobId, after)
      : this.db
          .prepare('SELECT * FROM background_job_events WHERE owner_did=? AND sequence>? ORDER BY sequence LIMIT 200')
          .all(owner, after);
    return (rows as Row[]).map(row => ({
      sequence: row.sequence,
      jobId: row.job_id,
      status: row.status,
      stage: row.stage,
      createdAt: iso(row.created_at),
    }));
  }

  /** Claims the oldest due job of `kinds`. An owner runs at most one job of these kinds at a
   * time, so a conversation's turns stay ordered while other kinds may run alongside. */
  claim(
    leaseMs: number,
    kinds: readonly BackgroundJobKind[] = BACKGROUND_JOB_KINDS,
    excludeIds: readonly string[] = [],
    conflictKinds: readonly BackgroundJobKind[] = kinds,
  ): JobLease | undefined {
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000)
      throw new Error('Invalid job lease duration.');
    if (!kinds.length || !conflictKinds.length) return undefined;
    return this.transaction(() => {
      const now = this.now();
      // An execution that exhausted its budget must not remain running forever.
      const exhausted = this.db
        .prepare("SELECT * FROM background_jobs WHERE status='running' AND lease_until<=? AND attempts>=max_attempts")
        .all(now) as Row[];
      for (const row of exhausted) {
        this.db
          .prepare(
            "UPDATE background_jobs SET status='failed',stage='failed',error=?,lease_token=NULL,lease_until=NULL,updated_at=?,completed_at=? WHERE id=?",
          )
          .run(
            this.seal(row.owner_did, row.id, 'error', {
              code: 'JOB_ATTEMPTS_EXHAUSTED',
              message: 'Execution was interrupted too many times. Retry this job to continue.',
              retryable: true,
            }),
            now,
            now,
            row.id,
          );
        this.event({ ...row, status: 'failed', stage: 'failed' });
      }
      const row = this.db
        .prepare(`SELECT j.* FROM background_jobs j WHERE j.kind IN (${kinds.map(() => '?').join(',')})
        ${excludeIds.length ? `AND j.id NOT IN (${excludeIds.map(() => '?').join(',')})` : ''}
        AND ((j.status='queued' AND j.available_at<=?) OR (j.status='running' AND j.lease_until<=?))
        AND j.attempts<j.max_attempts
        AND NOT EXISTS(SELECT 1 FROM background_jobs other WHERE other.owner_did=j.owner_did AND other.id!=j.id AND other.status='running' AND other.lease_until>?
          AND other.kind IN (${conflictKinds.map(() => '?').join(',')}))
        ORDER BY j.available_at,j.created_at,j.rowid LIMIT 1`)
        .get(...kinds, ...excludeIds, now, now, now, ...conflictKinds) as Row | undefined;
      if (!row) return undefined;
      const token = randomUUID();
      this.db
        .prepare(
          "UPDATE background_jobs SET status='running',stage='starting',attempts=attempts+1,lease_generation=lease_generation+1,lease_token=?,lease_until=?,updated_at=?,error=NULL WHERE id=?",
        )
        .run(token, now + leaseMs, now, row.id);
      const claimed = this.row(row.owner_did, row.id);
      this.event(claimed);
      return {
        job: this.publicJob(claimed),
        ownerDid: row.owner_did,
        token,
        generation: claimed.lease_generation,
        expiresAt: now + leaseMs,
        input: this.unseal(row.owner_did, row.id, 'payload', row.payload).input,
        checkpoint: this.unseal(row.owner_did, row.id, 'checkpoint', row.checkpoint),
      };
    });
  }
  assertLease(lease: JobLease): void {
    const row = this.row(lease.ownerDid, lease.job.id);
    if (
      row.status !== 'running' ||
      row.lease_token !== lease.token ||
      row.lease_generation !== lease.generation ||
      row.lease_until <= this.now()
    )
      throw new JobLeaseLostError();
  }
  heartbeat(lease: JobLease, leaseMs: number): void {
    this.transaction(() => {
      this.assertLease(lease);
      const now = this.now();
      this.db
        .prepare('UPDATE background_jobs SET lease_until=?,updated_at=? WHERE id=?')
        .run(now + leaseMs, now, lease.job.id);
      lease.expiresAt = now + leaseMs;
    });
  }
  checkpoint(lease: JobLease, stage: string, checkpoint: unknown): void {
    if (!/^[a-z][a-z0-9_.-]{0,79}$/.test(stage)) throw new Error('Job stage must be an application-owned identifier.');
    this.transaction(() => {
      this.assertLease(lease);
      this.db
        .prepare('UPDATE background_jobs SET checkpoint=?,stage=?,updated_at=? WHERE id=?')
        .run(this.seal(lease.ownerDid, lease.job.id, 'checkpoint', checkpoint), stage, this.now(), lease.job.id);
      lease.checkpoint = checkpoint;
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'running', stage });
    });
  }
  complete(lease: JobLease, result: unknown, followups: Omit<EnqueueJob, 'ownerDid'>[] = []): void {
    if (followups.length > 100) throw new BackgroundJobError('Too many dependent jobs.', 'JOB_FOLLOWUP_LIMIT');
    this.transaction(() => {
      this.assertLease(lease);
      const now = this.now();
      this.db
        .prepare(
          "UPDATE background_jobs SET status='succeeded',stage='completed',result=?,lease_token=NULL,lease_until=NULL,updated_at=?,completed_at=? WHERE id=?",
        )
        .run(this.seal(lease.ownerDid, lease.job.id, 'result', result), now, now, lease.job.id);
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'succeeded', stage: 'completed' });
      // Atomic outbox: successful completion cannot lose its dependent jobs.
      for (const followup of followups) {
        const input = {
          ...followup,
          ownerDid: lease.ownerDid,
          origin: followup.origin ?? lease.job.origin,
          parentId: lease.job.id,
        };
        try {
          this.insert(input);
        } catch (error) {
          if (!(error instanceof BackgroundJobError) || error.code !== 'JOB_QUOTA') throw error;
          const id = createHmac('sha256', this.key).update(`${lease.ownerDid}\0${input.idempotencyKey}`).digest('hex');
          const existing = this.db.prepare('SELECT payload FROM background_job_outbox WHERE id=?').get(id) as
            | { payload: string }
            | undefined;
          if (
            existing &&
            canonicalJson(this.unseal(lease.ownerDid, id, 'followup', existing.payload)) !== canonicalJson(input)
          )
            throw new BackgroundJobError('A dependent job key belongs to different work.', 'JOB_KEY_CONFLICT', 409);
          this.db
            .prepare(
              'INSERT OR IGNORE INTO background_job_outbox(id,owner_did,parent_id,payload,created_at) VALUES(?,?,?,?,?)',
            )
            .run(id, lease.ownerDid, lease.job.id, this.seal(lease.ownerDid, id, 'followup', input), this.now());
        }
      }
    });
  }
  enqueuePendingFollowups(): number {
    return this.transaction(() => {
      const rows = this.db
        .prepare('SELECT * FROM background_job_outbox ORDER BY created_at,rowid LIMIT 100')
        .all() as Row[];
      let count = 0;
      for (const row of rows) {
        let shouldDelete = false;
        try {
          const input = this.unseal(row.owner_did, row.id, 'followup', row.payload);
          this.insert(input);
          shouldDelete = true;
        } catch (error) {
          if (error instanceof BackgroundJobError && error.code === 'JOB_QUOTA') {
            continue;
          }
          if (error instanceof BackgroundJobError && error.code === 'SOURCE_FORGOTTEN') {
            shouldDelete = true;
          } else {
            // Isolate corrupt or invalid poison rows so other owners' followups never stall.
            shouldDelete = true;
            console.warn(
              JSON.stringify({
                event: 'job_outbox_dropped',
                id: row.id,
                code: error instanceof BackgroundJobError ? error.code : 'CORRUPT_OUTBOX_ROW',
              }),
            );
          }
        }
        if (shouldDelete) {
          this.db.prepare('DELETE FROM background_job_outbox WHERE id=?').run(row.id);
          count++;
        }
      }
      return count;
    });
  }
  actorJobs(owner: string, actorId: string, lineageGeneration?: number): string[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM background_jobs WHERE owner_did=? AND status IN ('queued','running','waiting_permission','waiting_review','waiting_configuration')",
      )
      .all(owner) as Row[];
    return rows
      .filter(row => {
        const origin = this.unseal(owner, row.id, 'payload', row.payload).origin;
        if (origin?.actorId !== actorId) return false;
        if (lineageGeneration !== undefined) {
          const jobLineage = origin.lineageGeneration ?? origin.grantGeneration;
          if (jobLineage !== undefined && jobLineage !== lineageGeneration) return false;
        }
        return true;
      })
      .map(row => row.id);
  }
  private referenceDigest(owner: string, reference: string): string {
    return createHmac('sha256', this.key).update(`${owner}\0${reference}`).digest('hex');
  }
  isForgottenSource(owner: string, reference: string): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM background_forgotten_sources WHERE owner_did=? AND digest=?')
        .get(owner, this.referenceDigest(owner, reference)),
    );
  }
  /** Redact payloads and invalidate claims before the worker receives the purge. */
  forgetSources(owner: string, references: readonly string[]): string[] {
    return this.transaction(() => {
      const targets = new Set(references.filter(Boolean));
      const rows = this.db.prepare('SELECT * FROM background_jobs WHERE owner_did=?').all(owner) as Row[];
      const decoded = rows.map(row => ({
        row,
        payload: this.unseal(owner, row.id, 'payload', row.payload),
        checkpoint: this.unseal(owner, row.id, 'checkpoint', row.checkpoint),
        result: this.unseal(owner, row.id, 'result', row.result),
      }));
      const forgotten = new Set<string>();
      let changed = true;
      while (changed) {
        changed = false;
        for (const item of decoded) {
          if (forgotten.has(item.row.id)) continue;
          const refs = sourceReferences([item.payload, item.checkpoint, item.result]);
          if (!targets.has(item.row.id) && ![...refs].some(reference => targets.has(reference))) continue;
          forgotten.add(item.row.id);
          targets.add(item.row.id);
          // External transcript IDs must also remain suppressed after resync.
          for (const reference of refs) targets.add(reference);
          changed = true;
        }
      }
      for (const { row, payload } of decoded)
        if (forgotten.has(row.id)) {
          this.db.prepare('DELETE FROM background_job_steerings WHERE owner_did=? AND job_id=?').run(owner, row.id);
          this.db
            .prepare(
              "UPDATE background_jobs SET payload=?,checkpoint=NULL,result=NULL,error=NULL,status='cancelled',stage='forgotten',lease_token=NULL,lease_until=NULL,lease_generation=lease_generation+1,updated_at=?,completed_at=? WHERE id=?",
            )
            .run(
              this.seal(owner, row.id, 'payload', { title: 'Forgotten work', input: null, origin: payload.origin }),
              this.now(),
              this.now(),
              row.id,
            );
          this.event({ id: row.id, owner_did: owner, status: 'cancelled', stage: 'forgotten' });
        }
      for (const row of this.db.prepare('SELECT * FROM background_job_outbox WHERE owner_did=?').all(owner) as Row[]) {
        const input = this.unseal(owner, row.id, 'followup', row.payload);
        if (forgotten.has(row.parent_id) || [...sourceReferences(input)].some(reference => targets.has(reference)))
          this.db.prepare('DELETE FROM background_job_outbox WHERE id=?').run(row.id);
      }
      for (const row of this.db.prepare('SELECT * FROM background_schedules WHERE owner_did=?').all(owner) as Row[]) {
        if (
          [...sourceReferences(this.unseal(owner, row.id, 'schedule', row.payload))].some(reference =>
            targets.has(reference),
          )
        )
          this.db.prepare('DELETE FROM background_schedules WHERE id=?').run(row.id);
      }
      for (const reference of targets)
        this.db
          .prepare('INSERT OR IGNORE INTO background_forgotten_sources(owner_did,digest) VALUES(?,?)')
          .run(owner, this.referenceDigest(owner, reference));
      return [...forgotten];
    });
  }
  disableSchedules(owner: string): void {
    this.db.prepare('UPDATE background_schedules SET enabled=0,updated_at=? WHERE owner_did=?').run(this.now(), owner);
  }
  discardActorFollowups(owner: string, actorId: string): void {
    this.transaction(() => {
      for (const row of this.db.prepare('SELECT * FROM background_job_outbox WHERE owner_did=?').all(owner) as Row[]) {
        if (this.unseal(owner, row.id, 'followup', row.payload).origin?.actorId === actorId)
          this.db.prepare('DELETE FROM background_job_outbox WHERE id=?').run(row.id);
      }
    });
  }
  wait(
    lease: JobLease,
    status: 'waiting_permission' | 'waiting_review' | 'waiting_configuration',
    reason: { code: string; message: string },
    result?: unknown,
  ): void {
    this.transaction(() => {
      this.assertLease(lease);
      let storedResult = result;
      if (
        status === 'waiting_review' &&
        reason.code === 'APP_CLARIFICATION_REQUIRED' &&
        result &&
        typeof result === 'object' &&
        !Array.isArray(result) &&
        typeof (result as Record<string, unknown>).question === 'string' &&
        !Array.isArray((result as Record<string, unknown>).sharingApprovals) &&
        !(
          typeof (result as Record<string, unknown>).moduleProposal === 'object' &&
          (result as Record<string, unknown>).moduleProposal !== null
        )
      ) {
        const row = this.row(lease.ownerDid, lease.job.id);
        const payload = this.unseal(lease.ownerDid, lease.job.id, 'payload', row.payload);
        const questionRound =
          (Array.isArray(payload?.input?.clarifications) ? payload.input.clarifications.length : 0) + 1;
        storedResult = { ...(result as Record<string, unknown>), questionRound };
      }
      this.db
        .prepare(
          'UPDATE background_jobs SET status=?,stage=?,error=?,result=?,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?',
        )
        .run(
          status,
          status,
          this.seal(lease.ownerDid, lease.job.id, 'error', reason),
          storedResult === undefined ? null : this.seal(lease.ownerDid, lease.job.id, 'result', storedResult),
          this.now(),
          lease.job.id,
        );
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status, stage: status });
    });
  }
  requeueInterrupted(lease: JobLease): void {
    this.transaction(() => {
      this.assertLease(lease);
      const now = this.now();
      this.db
        .prepare(
          "UPDATE background_jobs SET status='queued',stage='interrupted',attempts=MAX(0,attempts-1),lease_token=NULL,lease_until=NULL,available_at=?,updated_at=? WHERE id=?",
        )
        .run(now, now, lease.job.id);
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'queued', stage: 'interrupted' });
    });
  }
  fail(
    lease: JobLease,
    error: { code: string; message: string },
    options: { retryable?: boolean; delayMs?: number } = {},
  ): void {
    this.transaction(() => {
      this.assertLease(lease);
      const row = this.row(lease.ownerDid, lease.job.id);
      const isRetryable = options.retryable !== false;
      const retry = isRetryable && row.attempts < row.max_attempts;
      const status = retry ? 'queued' : 'failed';
      const now = this.now();
      const delay = Math.max(0, Math.min(300_000, options.delayMs ?? 1000 * 2 ** (row.attempts - 1)));
      const storedError = { code: error.code, message: error.message, retryable: isRetryable };
      this.db
        .prepare(
          'UPDATE background_jobs SET status=?,stage=?,error=?,lease_token=NULL,lease_until=NULL,available_at=?,updated_at=?,completed_at=? WHERE id=?',
        )
        .run(
          status,
          retry ? 'retrying' : 'failed',
          this.seal(lease.ownerDid, lease.job.id, 'error', storedError),
          now + delay,
          now,
          retry ? null : now,
          lease.job.id,
        );
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status, stage: retry ? 'retrying' : 'failed' });
    });
  }
  /**
   * Atomically retries an eligible terminal failed job in a single SQLite transaction.
   * - Enforces expectedAttempt and idempotencyKey so simultaneous calls allocate at most one retry budget.
   * - Replaying a prior key cannot retry a later failure.
   * - Preserves sealed checkpoints, receipts, attempts, and charge history intact.
   * - Never bypasses owner waits (`waiting_permission`, `waiting_review`, `waiting_configuration`).
   */
  retryFailed(
    owner: string,
    id: string,
    options: { expectedAttempt: number; idempotencyKey: string },
  ): { job: BackgroundJob; retried: boolean; replayed: boolean } {
    if (!Number.isInteger(options.expectedAttempt) || options.expectedAttempt < 1) {
      throw new BackgroundJobError('Provide expectedAttempt >= 1.', 'INVALID_RETRY', 400);
    }
    const retryKey = boundedText(options.idempotencyKey, 'retry idempotencyKey', 240);
    return this.transaction(() => {
      const row = this.row(owner, id);
      const priorKey = this.db
        .prepare('SELECT attempt FROM background_job_retry_keys WHERE owner_did=? AND job_id=? AND retry_key=?')
        .get(owner, id, retryKey) as { attempt: number } | undefined;
      if (priorKey) {
        if (
          priorKey.attempt !== options.expectedAttempt ||
          (row.status === 'failed' && row.attempts > priorKey.attempt)
        ) {
          throw new BackgroundJobError(
            'This retry key was already used for an earlier failure and cannot retry a later attempt.',
            'RETRY_KEY_ALREADY_USED',
            409,
          );
        }
        return { job: this.get(owner, id), retried: false, replayed: true };
      }
      if (row.status !== 'failed') {
        throw new BackgroundJobError(
          row.status.startsWith('waiting_')
            ? 'This job is waiting for an owner or operator decision and cannot be retried directly.'
            : 'Only failed jobs can be retried.',
          'JOB_NOT_RETRYABLE',
          409,
        );
      }
      const storedError = row.error
        ? (this.unseal(owner, id, 'error', row.error) as { code?: string; message?: string; retryable?: boolean })
        : undefined;
      if (storedError?.retryable !== true) {
        throw new BackgroundJobError(
          'This failure is not safely retryable. Start a corrected request instead.',
          'JOB_NOT_RETRYABLE',
          409,
        );
      }
      if (row.attempts !== options.expectedAttempt) {
        throw new BackgroundJobError(
          `Expected attempt ${options.expectedAttempt}, but the job is at attempt ${row.attempts}.`,
          'STALE_RETRY_ATTEMPT',
          409,
        );
      }
      const now = this.now();
      this.db
        .prepare(
          'INSERT INTO background_job_retry_keys(owner_did,job_id,retry_key,attempt,created_at) VALUES(?,?,?,?,?)',
        )
        .run(owner, id, retryKey, row.attempts, now);
      // Allocate one bounded retry budget (+1 attempt), preserving checkpoint, result, and attempt counter.
      this.db
        .prepare(
          "UPDATE background_jobs SET status='queued',stage='retrying',error=NULL,completed_at=NULL,max_attempts=attempts+1,available_at=?,updated_at=? WHERE id=?",
        )
        .run(now, now, id);
      this.event({ id, owner_did: owner, status: 'queued', stage: 'retrying' });
      return { job: this.get(owner, id), retried: true, replayed: false };
    });
  }
  resume(owner: string, id: string): BackgroundJob {
    return this.transaction(() => {
      const row = this.row(owner, id);
      if (!['waiting_permission', 'waiting_review', 'waiting_configuration', 'failed'].includes(row.status))
        throw new BackgroundJobError('This job cannot be resumed.', 'JOB_NOT_WAITING', 409);
      // Explicit user retry grants a fresh bounded execution budget; history stays intact.
      this.db
        .prepare(
          "UPDATE background_jobs SET status='queued',stage='queued',error=NULL,result=NULL,completed_at=NULL,max_attempts=attempts+3,available_at=?,updated_at=? WHERE id=?",
        )
        .run(this.now(), this.now(), id);
      this.event({ id, owner_did: owner, status: 'queued', stage: 'queued' });
      return this.get(owner, id);
    });
  }
  answer(
    owner: string,
    id: string,
    answer: string,
    approveSharingOrOptions:
      | boolean
      | { approveSharing?: boolean; expectedRound?: number; expectedQuestion?: string } = false,
  ): BackgroundJob {
    if (typeof answer !== 'string' || !answer.trim() || answer.length > 4000)
      throw new BackgroundJobError('Provide a short answer.', 'INVALID_JOB_ANSWER');
    const opts =
      typeof approveSharingOrOptions === 'boolean'
        ? { approveSharing: approveSharingOrOptions }
        : approveSharingOrOptions;
    return this.transaction(() => {
      const row = this.row(owner, id);
      const error = this.unseal(owner, id, 'error', row.error);
      if (row.kind !== 'apps.build' || row.status !== 'waiting_review' || error?.code !== 'APP_CLARIFICATION_REQUIRED')
        throw new BackgroundJobError('This job is not waiting for an app decision.', 'JOB_NOT_WAITING', 409);
      const payload = this.unseal(owner, id, 'payload', row.payload);
      const result = this.unseal(owner, id, 'result', row.result);
      const currentRound = (Array.isArray(payload.input.clarifications) ? payload.input.clarifications.length : 0) + 1;
      if (opts.expectedRound !== undefined && opts.expectedRound !== currentRound) {
        throw new BackgroundJobError(
          'This clarification was already answered or replaced by a newer question.',
          'STALE_JOB_QUESTION',
          409,
        );
      }
      if (
        opts.expectedQuestion !== undefined &&
        typeof result?.question === 'string' &&
        result.question.trim() !== opts.expectedQuestion.trim()
      ) {
        throw new BackgroundJobError(
          'This clarification no longer matches the active question.',
          'STALE_JOB_QUESTION',
          409,
        );
      }
      const answers = [...(payload.input.clarifications ?? []), answer.trim()];
      if (answers.length > 10)
        throw new BackgroundJobError('Start a revised app request to continue.', 'JOB_ANSWER_LIMIT');
      payload.input.clarifications = answers;
      if (opts.approveSharing && Array.isArray(result?.sharingApprovals))
        payload.input.approvedSourceBindings = [
          ...new Set([...(payload.input.approvedSourceBindings ?? []), ...result.sharingApprovals]),
        ];
      this.db
        .prepare(
          "UPDATE background_jobs SET payload=?,status='queued',stage='queued',error=NULL,result=NULL,completed_at=NULL,max_attempts=attempts+3,available_at=?,updated_at=? WHERE id=?",
        )
        .run(this.seal(owner, id, 'payload', payload), this.now(), this.now(), id);
      this.event({ id, owner_did: owner, status: 'queued', stage: 'queued' });
      return this.get(owner, id);
    });
  }
  /** Lists encrypted mid-flight steering notes attached to a job (ordered oldest-first, max 10). */
  listSteerings(owner: string, jobId: string): JobSteeringNote[] {
    const rows = this.db
      .prepare(
        'SELECT id, payload, applied_at, created_at FROM background_job_steerings WHERE owner_did=? AND job_id=? ORDER BY created_at ASC, rowid ASC LIMIT 10',
      )
      .all(owner, jobId) as Array<{ id: string; payload: string; applied_at: number | null; created_at: number }>;
    return rows.map(row => {
      const decoded = this.unseal(owner, jobId, 'steering', row.payload) as { text?: unknown } | undefined;
      const appliedAt =
        row.applied_at !== null && row.applied_at !== undefined ? iso(Number(row.applied_at)) : undefined;
      return {
        id: row.id,
        text: typeof decoded?.text === 'string' ? decoded.text : '',
        status: appliedAt ? 'applied' : 'queued',
        createdAt: iso(Number(row.created_at)),
        ...(appliedAt ? { appliedAt } : {}),
      };
    });
  }
  /** Adds an encrypted mid-flight steering nudge without mutating the running job checkpoint. */
  addSteering(owner: string, id: string, rawText: string): { job: BackgroundJob; steering: JobSteeringNote } {
    if (typeof rawText !== 'string')
      throw new BackgroundJobError('Provide a short steering note.', 'INVALID_STEERING', 400);
    const text = rawText.trim();
    if (!text || text.length > 1500) {
      throw new BackgroundJobError('Steering notes must be between 1 and 1,500 characters.', 'INVALID_STEERING', 400);
    }
    if (detectCredentialLeak(text).leaked) {
      throw new BackgroundJobError(
        'Do not put passwords, API keys, or secrets in a steering note.',
        'INVALID_STEERING',
        400,
      );
    }
    return this.transaction(() => {
      const row = this.row(owner, id);
      if (
        (row.kind !== 'assistant.turn' && row.kind !== 'apps.build') ||
        !['queued', 'running', 'waiting_review', 'waiting_permission'].includes(row.status)
      ) {
        throw new BackgroundJobError('This job cannot accept steering right now.', 'JOB_NOT_STEERABLE', 409);
      }
      const existingCount = Number(
        (
          this.db
            .prepare('SELECT COUNT(*) AS n FROM background_job_steerings WHERE owner_did=? AND job_id=?')
            .get(owner, id) as { n: number }
        ).n,
      );
      if (existingCount >= 10) {
        throw new BackgroundJobError(
          'This job already has the maximum of 10 steering notes.',
          'JOB_STEERING_LIMIT',
          400,
        );
      }
      const now = this.now();
      const steeringId = `steer-${randomUUID()}`;
      this.db
        .prepare(
          'INSERT INTO background_job_steerings(id, job_id, owner_did, payload, applied_at, created_at) VALUES(?,?,?,?,NULL,?)',
        )
        .run(steeringId, id, owner, this.seal(owner, id, 'steering', { text }), now);
      this.changes.emit(owner, id);
      const steering: JobSteeringNote = { id: steeringId, text, status: 'queued', createdAt: iso(now) };
      return { job: this.publicJob(this.row(owner, id)), steering };
    });
  }
  /** Atomically consumes pending steering notes under an active job lease. */
  consumeSteerings(lease: JobLease): Array<{ id: string; text: string; createdAt: string }> {
    return this.transaction(() => {
      this.assertLease(lease);
      const rows = this.db
        .prepare(
          'SELECT id, payload, created_at FROM background_job_steerings WHERE owner_did=? AND job_id=? AND applied_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT 10',
        )
        .all(lease.ownerDid, lease.job.id) as Array<{ id: string; payload: string; created_at: number }>;
      if (!rows.length) return [];
      const now = this.now();
      const update = this.db.prepare(
        'UPDATE background_job_steerings SET applied_at=? WHERE owner_did=? AND job_id=? AND id=?',
      );
      const consumed: Array<{ id: string; text: string; createdAt: string }> = [];
      for (const row of rows) {
        const decoded = this.unseal(lease.ownerDid, lease.job.id, 'steering', row.payload) as
          | { text?: unknown }
          | undefined;
        update.run(now, lease.ownerDid, lease.job.id, row.id);
        if (typeof decoded?.text === 'string' && decoded.text.trim()) {
          consumed.push({ id: row.id, text: decoded.text.trim(), createdAt: iso(Number(row.created_at)) });
        }
      }
      this.changes.emit(lease.ownerDid, lease.job.id);
      return consumed;
    });
  }
  /** Approves or skips an editable turn plan preview and re-queues the assistant turn. */
  decidePlan(
    owner: string,
    id: string,
    decision: { action: 'approve' | 'skip'; steps?: TurnPlanStep[]; userNote?: string },
  ): BackgroundJob {
    return this.transaction(() => {
      const row = this.row(owner, id);
      const storedError = row.error ? this.unseal(owner, id, 'error', row.error) : undefined;
      if (
        row.kind !== 'assistant.turn' ||
        row.status !== 'waiting_review' ||
        storedError?.code !== 'TURN_PLAN_PREVIEW'
      ) {
        throw new BackgroundJobError('This job is not waiting for plan review.', 'JOB_NOT_WAITING', 409);
      }
      const checkpoint = (row.checkpoint ? this.unseal(owner, id, 'checkpoint', row.checkpoint) : {}) as Record<
        string,
        unknown
      >;
      const currentPlan = checkpoint.plan as TurnPlanPreview | undefined;
      if (!currentPlan || currentPlan.status !== 'pending') {
        throw new BackgroundJobError('This plan was already decided.', 'STALE_TURN_PLAN', 409);
      }
      let nextPlan: TurnPlanPreview;
      if (decision.action === 'skip') {
        nextPlan = { ...currentPlan, status: 'skipped' };
      } else {
        const rawSteps = decision.steps ?? currentPlan.steps;
        if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 8) {
          throw new BackgroundJobError('Provide between 1 and 8 plan steps.', 'INVALID_PLAN', 400);
        }
        const seenIds = new Set<string>();
        const cleanSteps: TurnPlanStep[] = [];
        for (let idx = 0; idx < rawSteps.length; idx++) {
          const item = rawSteps[idx];
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new BackgroundJobError('Invalid plan step.', 'INVALID_PLAN', 400);
          }
          const stepId =
            typeof item.id === 'string' && item.id.trim() && item.id.length <= 64 ? item.id.trim() : `step-${idx + 1}`;
          if (seenIds.has(stepId)) {
            throw new BackgroundJobError('Duplicate plan step ID.', 'INVALID_PLAN', 400);
          }
          seenIds.add(stepId);
          const title = typeof item.title === 'string' ? item.title.trim() : '';
          if (!title || title.length > 160) {
            throw new BackgroundJobError('Each plan step needs a short title (1–160 characters).', 'INVALID_PLAN', 400);
          }
          const detail =
            typeof item.detail === 'string' && item.detail.trim() ? item.detail.trim().slice(0, 240) : undefined;
          if (typeof item.enabled !== 'boolean') {
            throw new BackgroundJobError('Each plan step must specify whether it is enabled.', 'INVALID_PLAN', 400);
          }
          if (detectCredentialLeak(title).leaked || (detail && detectCredentialLeak(detail).leaked)) {
            throw new BackgroundJobError(
              'Do not put passwords, API keys, or secrets in plan steps.',
              'INVALID_PLAN',
              400,
            );
          }
          cleanSteps.push({ id: stepId, title, ...(detail ? { detail } : {}), enabled: item.enabled });
        }
        if (!cleanSteps.some(step => step.enabled)) {
          throw new BackgroundJobError('Keep at least one step enabled before running the plan.', 'INVALID_PLAN', 400);
        }
        let userNote: string | undefined;
        if (decision.userNote !== undefined) {
          if (typeof decision.userNote !== 'string' || decision.userNote.length > 800) {
            throw new BackgroundJobError('Plan note must be 800 characters or fewer.', 'INVALID_PLAN', 400);
          }
          const trimmedNote = decision.userNote.trim();
          if (trimmedNote) {
            if (detectCredentialLeak(trimmedNote).leaked) {
              throw new BackgroundJobError(
                'Do not put passwords, API keys, or secrets in plan notes.',
                'INVALID_PLAN',
                400,
              );
            }
            userNote = trimmedNote;
          }
        }
        nextPlan = {
          summary: currentPlan.summary,
          steps: cleanSteps,
          status: 'approved',
          ...(userNote ? { userNote } : {}),
        };
      }
      const nextCheckpoint = { ...checkpoint, plan: nextPlan };
      const now = this.now();
      this.db
        .prepare(
          "UPDATE background_jobs SET checkpoint=?, status='queued', stage='plan_approved', error=NULL, result=NULL, completed_at=NULL, max_attempts=attempts+3, available_at=?, updated_at=? WHERE id=?",
        )
        .run(this.seal(owner, id, 'checkpoint', nextCheckpoint), now, now, id);
      this.event({ id, owner_did: owner, status: 'queued', stage: 'plan_approved' });
      return this.get(owner, id);
    });
  }
  /** Read the private module proposal checkpoint for an owner's job, if present. */
  getModuleProposalCheckpoint(owner: string, id: string): { job: BackgroundJob; proposal?: ModuleProposalCheckpoint } {
    const row = this.row(owner, id);
    const checkpoint = row.checkpoint ? this.unseal(owner, id, 'checkpoint', row.checkpoint) : undefined;
    const proposal =
      checkpoint && typeof checkpoint === 'object'
        ? (checkpoint as { moduleProposal?: ModuleProposalCheckpoint }).moduleProposal
        : undefined;
    return { job: this.publicJob(row), ...(proposal ? { proposal } : {}) };
  }

  /** Collect active pending module proposal drafts for an owner so overlap detection sees concurrent drafts. */
  listActiveModuleProposalDrafts(owner: string): ModuleOverlapDraft[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM background_jobs WHERE owner_did=? AND status IN ('queued','running','waiting_permission','waiting_review')",
      )
      .all(owner) as Row[];
    const drafts: ModuleOverlapDraft[] = [];
    for (const row of rows) {
      if (!row.checkpoint) continue;
      try {
        const checkpoint = this.unseal(owner, row.id, 'checkpoint', row.checkpoint);
        const proposal =
          checkpoint && typeof checkpoint === 'object'
            ? (checkpoint as { moduleProposal?: ModuleProposalCheckpoint }).moduleProposal
            : undefined;
        if (!proposal || proposal.status === 'cancelled' || proposal.status === 'use_existing') continue;
        drafts.push({
          proposalId: proposal.proposalId,
          moduleUri: proposal.bundle.definition.module,
          title: proposal.draft.title,
          purpose: proposal.draft.purpose,
          paths: proposal.draft.types.map(t => ({
            name: t.name,
            oneRecord: t.oneRecord,
            identity: t.identity,
            fields: t.fields.map(f => f.name),
            units: t.fields.map(f => f.unit).filter((u): u is string => Boolean(u)),
          })),
        });
      } catch {
        /* Ignore unreadable checkpoints */
      }
    }
    return drafts;
  }

  /**
   * Atomically update a waiting module proposal using compare-and-set on job state,
   * proposalId, revision, proposalHash, and contractHash.
   */
  decideModuleProposal(
    owner: string,
    id: string,
    expected: { proposalId: string; revision: number; proposalHash: string; contractHash: string },
    transition: {
      nextProposal: ModuleProposalCheckpoint;
      nextStatus: 'waiting_review' | 'waiting_permission' | 'queued' | 'cancelled';
      nextStage: string;
      nextError: { code: string; message: string } | null;
      nextResult: unknown;
      allowedCurrentStatuses?: ReadonlyArray<ModuleProposalCheckpoint['status']>;
      idempotentIfAlreadyImporting?: boolean;
      idempotentIfAlreadyImported?: boolean;
    },
  ): BackgroundJob {
    return this.transaction(() => {
      const row = this.row(owner, id);
      const checkpoint = (row.checkpoint ? this.unseal(owner, id, 'checkpoint', row.checkpoint) : {}) as Record<
        string,
        unknown
      >;
      const current = checkpoint.moduleProposal as ModuleProposalCheckpoint | undefined;
      if (!current) {
        throw new BackgroundJobError('This job has no pending collection proposal.', 'PROPOSAL_NOT_FOUND', 404);
      }
      // Idempotent retry after import already applied before acknowledgement reached the browser.
      if (
        transition.idempotentIfAlreadyImported &&
        current.proposalId === expected.proposalId &&
        current.revision === expected.revision &&
        current.contractHash === expected.contractHash &&
        current.status === 'imported' &&
        (row.status === 'waiting_permission' ||
          row.status === 'queued' ||
          row.status === 'running' ||
          row.status === 'succeeded')
      ) {
        return this.publicJob(row);
      }
      // Idempotent reservation recovery across tabs or after a browser reload / dropped response.
      if (
        transition.idempotentIfAlreadyImporting &&
        row.status === 'waiting_review' &&
        current.status === 'importing' &&
        current.proposalId === expected.proposalId &&
        current.revision === expected.revision &&
        current.proposalHash === expected.proposalHash &&
        current.contractHash === expected.contractHash
      ) {
        return this.publicJob(row);
      }
      const allowedStatuses = transition.allowedCurrentStatuses ?? ['pending'];
      const currentError = row.error ? this.unseal(owner, id, 'error', row.error) : undefined;
      if (
        row.status === 'waiting_review' &&
        currentError?.code === MODULE_PROPOSAL_WAIT_CODE &&
        current.status === 'importing' &&
        !allowedStatuses.includes('importing')
      ) {
        throw new BackgroundJobError(
          'An import of this private collection is already in progress. Finish or resume the reserved import before changing it.',
          'PROPOSAL_IMPORT_IN_PROGRESS',
          409,
        );
      }
      if (
        row.status !== 'waiting_review' ||
        currentError?.code !== MODULE_PROPOSAL_WAIT_CODE ||
        !allowedStatuses.includes(current.status) ||
        current.proposalId !== expected.proposalId ||
        current.revision !== expected.revision ||
        current.proposalHash !== expected.proposalHash ||
        current.contractHash !== expected.contractHash
      ) {
        throw new BackgroundJobError(
          'This collection proposal has changed or was already decided. Reload its current state.',
          'PROPOSAL_STALE',
          409,
        );
      }
      const nextCheckpoint = { ...checkpoint, moduleProposal: transition.nextProposal };
      const now = this.now();
      const completedAt = transition.nextStatus === 'cancelled' ? now : null;
      const bumpAttempts = transition.nextStatus === 'queued' ? 'attempts+3' : 'max_attempts';
      this.db
        .prepare(
          `UPDATE background_jobs
             SET checkpoint=?, status=?, stage=?, error=?, result=?, lease_token=NULL, lease_until=NULL,
                 lease_generation=lease_generation+1, max_attempts=${bumpAttempts}, available_at=?, updated_at=?, completed_at=?
           WHERE id=?`,
        )
        .run(
          this.seal(owner, id, 'checkpoint', nextCheckpoint),
          transition.nextStatus,
          transition.nextStage,
          transition.nextError === null ? null : this.seal(owner, id, 'error', transition.nextError),
          transition.nextResult === undefined || transition.nextResult === null
            ? null
            : this.seal(owner, id, 'result', transition.nextResult),
          now,
          now,
          completedAt,
          id,
        );
      this.event({ id, owner_did: owner, status: transition.nextStatus, stage: transition.nextStage });
      return this.get(owner, id);
    });
  }

  cancel(owner: string, id: string): BackgroundJob {
    return this.transaction(() => {
      const row = this.row(owner, id);
      if (['succeeded', 'failed', 'cancelled'].includes(row.status)) return this.publicJob(row);
      const checkpoint = row.checkpoint
        ? (this.unseal(owner, id, 'checkpoint', row.checkpoint) as Record<string, unknown>)
        : undefined;
      const rawProposal = checkpoint?.moduleProposal;
      const proposal =
        rawProposal && typeof rawProposal === 'object' && !Array.isArray(rawProposal)
          ? (rawProposal as unknown as ModuleProposalCheckpoint)
          : undefined;
      if (proposal?.status === 'importing') {
        throw new BackgroundJobError(
          'An import of this private collection is already in progress. Wait for it to finish or resume the reserved import before cancelling.',
          'PROPOSAL_IMPORT_IN_PROGRESS',
          409,
        );
      }
      const now = this.now();
      let nextCheckpointBlob = row.checkpoint;
      if (checkpoint && proposal) {
        const scrubbedProposal: ModuleProposalCheckpoint = {
          ...proposal,
          stagedRows: undefined,
          status: 'cancelled',
          summary: { ...proposal.summary, status: 'cancelled', updatedAt: new Date(now).toISOString() },
          updatedAt: new Date(now).toISOString(),
        };
        nextCheckpointBlob = this.seal(owner, id, 'checkpoint', { ...checkpoint, moduleProposal: scrubbedProposal });
      }
      this.db
        .prepare(
          "UPDATE background_jobs SET checkpoint=?,status='cancelled',stage='cancelled',lease_token=NULL,lease_until=NULL,lease_generation=lease_generation+1,updated_at=?,completed_at=? WHERE id=?",
        )
        .run(nextCheckpointBlob, now, now, id);
      this.event({ id, owner_did: owner, status: 'cancelled', stage: 'cancelled' });
      return this.get(owner, id);
    });
  }

  recordOwnerActivity(owner: string, at = this.now()): void {
    const clean = boundedText(owner, 'owner', 2048);
    this.db
      .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,0)
      ON CONFLICT(owner_did) DO UPDATE SET last_activity_at=MAX(background_owner_activity.last_activity_at,excluded.last_activity_at)`)
      .run(clean, at);
  }
  recordDreamCompleted(owner: string, at = this.now()): void {
    const clean = boundedText(owner, 'owner', 2048);
    this.db
      .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,?)
      ON CONFLICT(owner_did) DO UPDATE SET last_dream_at=MAX(background_owner_activity.last_dream_at,excluded.last_dream_at)`)
      .run(clean, at, at);
  }
  getOwnerActivity(owner: string): { lastActivityAt: number; lastDreamAt: number } {
    const row = this.db
      .prepare('SELECT last_activity_at,last_dream_at FROM background_owner_activity WHERE owner_did=?')
      .get(owner) as { last_activity_at?: number; last_dream_at?: number } | undefined;
    return { lastActivityAt: Number(row?.last_activity_at ?? 0), lastDreamAt: Number(row?.last_dream_at ?? 0) };
  }
  /** Creates a recurring schedule only if this ID does not exist yet (preserving user overrides). */
  ensureSchedule(input: {
    ownerDid: string;
    id: string;
    kind: BackgroundJobKind;
    title: string;
    input: unknown;
    intervalMs: number;
    enabled: boolean;
  }): BackgroundSchedule {
    const existing = this.db.prepare('SELECT owner_did FROM background_schedules WHERE id=?').get(input.id) as
      | { owner_did?: string }
      | undefined;
    if (existing) {
      if (existing.owner_did !== input.ownerDid)
        throw new BackgroundJobError('Schedule not found.', 'SCHEDULE_NOT_FOUND', 404);
      return this.listSchedules(input.ownerDid).find(schedule => schedule.id === input.id)!;
    }
    return this.upsertSchedule(input);
  }
  getScheduleInput(owner: string, id: string): unknown {
    const row = this.db.prepare('SELECT * FROM background_schedules WHERE owner_did=? AND id=?').get(owner, id) as
      | Row
      | undefined;
    if (!row) return undefined;
    return this.unseal(owner, row.id, 'schedule', row.payload).input;
  }
  upsertSchedule(input: {
    ownerDid: string;
    id: string;
    kind: BackgroundJobKind;
    title: string;
    input: unknown;
    intervalMs: number;
    enabled: boolean;
    nextRunAt?: number;
  }): BackgroundSchedule {
    boundedText(input.ownerDid, 'owner', 2048);
    boundedText(input.id, 'schedule ID', 160);
    boundedText(input.title, 'schedule title', 160);
    if (
      !input.ownerDid.startsWith('did:') ||
      !BACKGROUND_JOB_KINDS.includes(input.kind) ||
      !Number.isSafeInteger(input.intervalMs) ||
      input.intervalMs < 60_000 ||
      input.intervalMs > 31 * 86400_000
    )
      throw new BackgroundJobError('Invalid refresh schedule.', 'INVALID_SCHEDULE');
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM background_schedules WHERE id=?').get(input.id) as
        | Row
        | undefined;
      if (existing && existing.owner_did !== input.ownerDid)
        throw new BackgroundJobError('Schedule not found.', 'SCHEDULE_NOT_FOUND', 404);
      const now = this.now();
      const nextRunAt =
        typeof input.nextRunAt === 'number' && Number.isFinite(input.nextRunAt) && input.nextRunAt > 0
          ? Math.floor(input.nextRunAt)
          : now + input.intervalMs;
      this.db
        .prepare(`INSERT INTO background_schedules(id,owner_did,kind,payload,interval_ms,enabled,next_run_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,payload=excluded.payload,interval_ms=excluded.interval_ms,enabled=excluded.enabled,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at`)
        .run(
          input.id,
          input.ownerDid,
          input.kind,
          this.seal(input.ownerDid, input.id, 'schedule', { title: input.title, input: input.input }),
          input.intervalMs,
          input.enabled ? 1 : 0,
          nextRunAt,
          existing?.created_at ?? now,
          now,
        );
      return this.listSchedules(input.ownerDid).find(schedule => schedule.id === input.id)!;
    });
  }
  listSchedules(owner: string): BackgroundSchedule[] {
    const rows = this.db
      .prepare('SELECT * FROM background_schedules WHERE owner_did=? ORDER BY created_at,id')
      .all(owner) as Row[];
    return rows.map(row => ({
      id: row.id,
      kind: row.kind,
      title: this.unseal(owner, row.id, 'schedule', row.payload).title,
      intervalMs: row.interval_ms,
      enabled: Boolean(row.enabled),
      nextRunAt: iso(row.next_run_at),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    }));
  }
  deleteSchedule(owner: string, id: string): void {
    this.db.prepare('DELETE FROM background_schedules WHERE owner_did=? AND id=?').run(owner, id);
  }

  // ─── Encrypted Routines, Briefings & Web Push Subscriptions ───
  listRoutines(owner: string): RoutineDefinition[] {
    const rows = this.db
      .prepare('SELECT * FROM background_routines WHERE owner_did=? ORDER BY created_at, id')
      .all(owner) as Row[];
    return rows.map(row => this.unseal(owner, row.id, 'routine', row.payload) as RoutineDefinition);
  }
  getRoutine(owner: string, id: string): RoutineDefinition | undefined {
    const row = this.db.prepare('SELECT * FROM background_routines WHERE owner_did=? AND id=?').get(owner, id) as
      | Row
      | undefined;
    return row ? (this.unseal(owner, row.id, 'routine', row.payload) as RoutineDefinition) : undefined;
  }
  upsertRoutine(owner: string, routine: RoutineDefinition): RoutineDefinition {
    boundedText(owner, 'owner', 2048);
    boundedText(routine.id, 'routine ID', 160);
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT owner_did, created_at FROM background_routines WHERE id=?')
        .get(routine.id) as { owner_did?: string; created_at?: number } | undefined;
      if (existing && existing.owner_did !== owner) {
        throw new BackgroundJobError('Routine not found.', 'ROUTINE_NOT_FOUND', 404);
      }
      const now = this.now();
      const createdMs = existing?.created_at ?? (Date.parse(routine.createdAt) || now);
      const stored: RoutineDefinition = { ...routine, createdAt: iso(createdMs), updatedAt: iso(now) };
      this.db
        .prepare(
          `INSERT INTO background_routines(id, owner_did, enabled, payload, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .run(
          routine.id,
          owner,
          stored.enabled ? 1 : 0,
          this.seal(owner, routine.id, 'routine', stored),
          createdMs,
          now,
        );
      return stored;
    });
  }
  deleteRoutine(owner: string, id: string, scheduleId?: string): boolean {
    return this.transaction(() => {
      const res = this.db.prepare('DELETE FROM background_routines WHERE owner_did=? AND id=?').run(owner, id);
      if (scheduleId) {
        this.db.prepare('DELETE FROM background_schedules WHERE owner_did=? AND id=?').run(owner, scheduleId);
      }
      return Number(res.changes ?? 0) > 0;
    });
  }

  listBriefings(owner: string, limit = MAX_BRIEFINGS_PER_OWNER): RoutineBriefing[] {
    const capped = Math.max(1, Math.min(MAX_BRIEFINGS_PER_OWNER, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT * FROM background_routine_briefings WHERE owner_did=? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(owner, capped) as Row[];
    return rows.map(row => {
      const data = this.unseal(owner, row.id, 'briefing', row.payload) as RoutineBriefing;
      return row.read_at ? { ...data, readAt: iso(Number(row.read_at)) } : data;
    });
  }
  saveBriefing(owner: string, briefing: RoutineBriefing): RoutineBriefing {
    boundedText(owner, 'owner', 2048);
    boundedText(briefing.id, 'briefing ID', 160);
    return this.transaction(() => {
      const createdMs = Date.parse(briefing.createdAt) || this.now();
      const stored: RoutineBriefing = { ...briefing, createdAt: iso(createdMs) };
      this.db
        .prepare(
          `INSERT OR REPLACE INTO background_routine_briefings(id, owner_did, routine_id, payload, read_at, created_at)
           VALUES(?, ?, ?, ?, ?, ?)`,
        )
        .run(
          stored.id,
          owner,
          stored.routineId,
          this.seal(owner, stored.id, 'briefing', stored),
          stored.readAt ? Date.parse(stored.readAt) || null : null,
          createdMs,
        );
      const stale = this.db
        .prepare(
          `SELECT id FROM background_routine_briefings WHERE owner_did=? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?`,
        )
        .all(owner, MAX_BRIEFINGS_PER_OWNER) as Array<{ id: string }>;
      for (const row of stale) {
        this.db.prepare('DELETE FROM background_routine_briefings WHERE owner_did=? AND id=?').run(owner, row.id);
      }
      return stored;
    });
  }
  markBriefingRead(owner: string, id: string): RoutineBriefing | undefined {
    return this.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM background_routine_briefings WHERE owner_did=? AND id=?')
        .get(owner, id) as Row | undefined;
      if (!row) return undefined;
      const now = row.read_at ? Number(row.read_at) : this.now();
      if (!row.read_at) {
        this.db
          .prepare('UPDATE background_routine_briefings SET read_at=? WHERE owner_did=? AND id=?')
          .run(now, owner, id);
      }
      const data = this.unseal(owner, row.id, 'briefing', row.payload) as RoutineBriefing;
      return { ...data, readAt: iso(now) };
    });
  }
  deleteBriefing(owner: string, id: string): boolean {
    const res = this.db.prepare('DELETE FROM background_routine_briefings WHERE owner_did=? AND id=?').run(owner, id);
    return Number(res.changes ?? 0) > 0;
  }

  private pushEndpointHash(owner: string, endpoint: string): string {
    return createHmac('sha256', this.key).update(`push\0${owner}\0${endpoint}`).digest('hex');
  }
  listPushSubscriptions(owner: string): Array<{
    id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    label: string;
    endpointHost: string;
    createdAt: string;
    lastDeliveredAt?: string;
    lastError?: string;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM background_push_subscriptions WHERE owner_did=? ORDER BY created_at DESC, id DESC')
      .all(owner) as Row[];
    return rows.map(row => this.unseal(owner, row.id, 'push-sub', row.payload));
  }
  listPublicPushSubscriptions(owner: string): PushSubscriptionPublic[] {
    return this.listPushSubscriptions(owner).map(sub => ({
      id: sub.id,
      label: sub.label,
      endpointHost: sub.endpointHost,
      createdAt: sub.createdAt,
      ...(sub.lastDeliveredAt ? { lastDeliveredAt: sub.lastDeliveredAt } : {}),
      ...(sub.lastError ? { lastError: sub.lastError } : {}),
    }));
  }
  upsertPushSubscription(
    owner: string,
    sub: {
      id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
      label: string;
      endpointHost: string;
    },
  ): PushSubscriptionPublic {
    boundedText(owner, 'owner', 2048);
    boundedText(sub.endpoint, 'push endpoint', 2048);
    const endpointHash = this.pushEndpointHash(owner, sub.endpoint);
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT id, created_at FROM background_push_subscriptions WHERE owner_did=? AND endpoint_hash=?')
        .get(owner, endpointHash) as { id: string; created_at: number } | undefined;
      const now = this.now();
      const id = existing?.id ?? sub.id;
      const createdMs = existing?.created_at ?? now;
      if (!existing) {
        const countRow = this.db
          .prepare('SELECT COUNT(*) AS count FROM background_push_subscriptions WHERE owner_did=?')
          .get(owner) as { count: number };
        if (Number(countRow.count) >= MAX_PUSH_SUBSCRIPTIONS_PER_OWNER) {
          throw new BackgroundJobError(
            `You can register up to ${MAX_PUSH_SUBSCRIPTIONS_PER_OWNER} notification devices. Remove an old device first.`,
            'PUSH_SUBSCRIPTION_LIMIT',
            409,
          );
        }
      }
      const stored = {
        id,
        endpoint: sub.endpoint,
        p256dh: sub.p256dh,
        auth: sub.auth,
        label: sub.label.slice(0, 80) || 'Browser device',
        endpointHost: sub.endpointHost.slice(0, 120),
        createdAt: iso(createdMs),
      };
      this.db
        .prepare(
          `INSERT INTO background_push_subscriptions(id, owner_did, endpoint_hash, payload, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_did, endpoint_hash) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .run(id, owner, endpointHash, this.seal(owner, id, 'push-sub', stored), createdMs, now);
      return {
        id: stored.id,
        label: stored.label,
        endpointHost: stored.endpointHost,
        createdAt: stored.createdAt,
      };
    });
  }
  updatePushSubscriptionDelivery(
    owner: string,
    id: string,
    update: { lastDeliveredAt?: string; lastError?: string | null },
  ): void {
    this.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM background_push_subscriptions WHERE owner_did=? AND id=?')
        .get(owner, id) as Row | undefined;
      if (!row) return;
      const current = this.unseal(owner, row.id, 'push-sub', row.payload);
      const next = {
        ...current,
        ...(update.lastDeliveredAt ? { lastDeliveredAt: update.lastDeliveredAt } : {}),
      };
      if (update.lastError === null) delete next.lastError;
      else if (typeof update.lastError === 'string') next.lastError = update.lastError.slice(0, 160);
      this.db
        .prepare('UPDATE background_push_subscriptions SET payload=?, updated_at=? WHERE owner_did=? AND id=?')
        .run(this.seal(owner, id, 'push-sub', next), this.now(), owner, id);
    });
  }
  deletePushSubscription(owner: string, id: string): boolean {
    const res = this.db.prepare('DELETE FROM background_push_subscriptions WHERE owner_did=? AND id=?').run(owner, id);
    return Number(res.changes ?? 0) > 0;
  }

  getNotificationPreferences(owner: string): NotificationPreferences {
    const row = this.db.prepare('SELECT payload FROM background_notification_prefs WHERE owner_did=?').get(owner) as
      | { payload: string }
      | undefined;
    if (!row) return { ...DEFAULT_NOTIFICATION_PREFERENCES };
    const stored = this.unseal(owner, 'notification-prefs', 'prefs', row.payload) as Partial<NotificationPreferences>;
    return {
      pushEnabled:
        typeof stored?.pushEnabled === 'boolean' ? stored.pushEnabled : DEFAULT_NOTIFICATION_PREFERENCES.pushEnabled,
      notifyRoutineBriefing:
        typeof stored?.notifyRoutineBriefing === 'boolean'
          ? stored.notifyRoutineBriefing
          : DEFAULT_NOTIFICATION_PREFERENCES.notifyRoutineBriefing,
      notifyWatchAlert:
        typeof stored?.notifyWatchAlert === 'boolean'
          ? stored.notifyWatchAlert
          : DEFAULT_NOTIFICATION_PREFERENCES.notifyWatchAlert,
      notifyJobNeedsYou:
        typeof stored?.notifyJobNeedsYou === 'boolean'
          ? stored.notifyJobNeedsYou
          : DEFAULT_NOTIFICATION_PREFERENCES.notifyJobNeedsYou,
      notifyAppReady:
        typeof stored?.notifyAppReady === 'boolean'
          ? stored.notifyAppReady
          : DEFAULT_NOTIFICATION_PREFERENCES.notifyAppReady,
    };
  }
  setNotificationPreferences(owner: string, patch: Partial<NotificationPreferences>): NotificationPreferences {
    boundedText(owner, 'owner', 2048);
    return this.transaction(() => {
      const current = this.getNotificationPreferences(owner);
      const next: NotificationPreferences = {
        pushEnabled: typeof patch.pushEnabled === 'boolean' ? patch.pushEnabled : current.pushEnabled,
        notifyRoutineBriefing:
          typeof patch.notifyRoutineBriefing === 'boolean'
            ? patch.notifyRoutineBriefing
            : current.notifyRoutineBriefing,
        notifyWatchAlert:
          typeof patch.notifyWatchAlert === 'boolean' ? patch.notifyWatchAlert : current.notifyWatchAlert,
        notifyJobNeedsYou:
          typeof patch.notifyJobNeedsYou === 'boolean' ? patch.notifyJobNeedsYou : current.notifyJobNeedsYou,
        notifyAppReady: typeof patch.notifyAppReady === 'boolean' ? patch.notifyAppReady : current.notifyAppReady,
      };
      this.db
        .prepare(
          `INSERT INTO background_notification_prefs(owner_did, payload, updated_at) VALUES(?, ?, ?)
           ON CONFLICT(owner_did) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .run(owner, this.seal(owner, 'notification-prefs', 'prefs', next), this.now());
      return next;
    });
  }
  enqueueDueSchedules(): number {
    return this.transaction(() => {
      const now = this.now();
      const due = this.db
        .prepare('SELECT * FROM background_schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at LIMIT 25')
        .all(now) as Row[];
      let enqueued = 0;
      for (const row of due) {
        try {
          const payload = this.unseal(row.owner_did, row.id, 'schedule', row.payload);
          this.insert({
            ownerDid: row.owner_did,
            kind: row.kind,
            title: payload.title,
            input: payload.input,
            idempotencyKey: `schedule:${row.id}:${row.next_run_at}`,
          });
          // Coalesce missed refreshes into one occurrence, preserving the cadence.
          const next = row.next_run_at + (Math.floor((now - row.next_run_at) / row.interval_ms) + 1) * row.interval_ms;
          this.db
            .prepare('UPDATE background_schedules SET next_run_at=?,updated_at=? WHERE id=?')
            .run(next, now, row.id);
          enqueued++;
        } catch (error) {
          if (error instanceof BackgroundJobError && error.code === 'JOB_QUOTA') {
            this.db
              .prepare('UPDATE background_schedules SET next_run_at=?,updated_at=? WHERE id=?')
              .run(now + 5_000, now, row.id);
            continue;
          }
          // Isolate poison/corrupt schedule rows so other owners' schedules still fire.
          this.db.prepare('UPDATE background_schedules SET enabled=0,updated_at=? WHERE id=?').run(now, row.id);
          console.warn(
            JSON.stringify({
              event: 'job_schedule_disabled',
              id: row.id,
              code: error instanceof BackgroundJobError ? error.code : 'CORRUPT_SCHEDULE_ROW',
            }),
          );
        }
      }
      return enqueued;
    });
  }
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
      this.key.fill(0);
    }
  }
}
