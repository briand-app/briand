import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AppArtifact } from '@briand/shared/app-artifacts';
import { appSlugCandidate, isValidAppSlug } from './app-slug.js';
import { withKeyedLock } from './async-lock.js';
import { JobExecutionError, JobWaitError } from './background-job-runner.js';
import type { AppPublication, AppPublisher, CurrentAppDeployment } from './microapps/index.js';
import { appIdPattern } from './microapps/validation.js';
import { openSecureSqliteDatabase } from './sqlite.js';

interface R2AppPublisherOptions {
  path: string;
  hostApiUrl?: string;
  publicDomain?: string;
  ownershipSecret: string | Uint8Array;
  fetch?: typeof fetch;
  onStateDirty?: () => void;
  onStateFlush?: () => Promise<void>;
}

interface GenerationRow {
  slug: string | null;
  generation: number;
  deleted_generation: number;
  active_generation: number;
  active_deployment_id: string;
  active_version_id: string;
  active_url: string;
}

const MAX_RELEASE_BYTES = 16 * 1024 * 1024;
const DEFAULT_HEADERS = '/*\n  Referrer-Policy: strict-origin\n';
const PUBLIC_DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

const contentTypeForPath = (path: string): string =>
  CONTENT_TYPES[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream';

const boundedSignal = (ms: number, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

/**
 * Publishes verified static microapp builds to R2 via `apps-host.briand.internal`,
 * assigning each `(ownerDid, appId)` a stable two-word `<slug>.<publicDomain>` URL.
 */
export class R2AppPublisher implements AppPublisher {
  readonly configured: boolean;
  private readonly db: DatabaseSync;
  private readonly fetchImpl: typeof fetch;
  private readonly hostApiUrl: string;
  private readonly publicDomain: string;
  private readonly active = new Map<string, { artifactKey: string; promise: Promise<AppPublication> }>();
  private readonly appLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly options: R2AppPublisherOptions) {
    if (Buffer.from(options.ownershipSecret).length < 32) {
      throw new Error('App hosting requires an ownership secret of at least 32 bytes.');
    }
    this.db = openSecureSqliteDatabase(options.path, { synchronous: 'FULL', foreignKeys: false, secureDelete: false });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_publications (
        request_id TEXT PRIMARY KEY, owner_did TEXT NOT NULL, app_id TEXT NOT NULL,
        version_id TEXT NOT NULL, artifact_digest TEXT NOT NULL, slug TEXT NOT NULL,
        state TEXT NOT NULL, receipt_json TEXT, generation INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS app_publications_by_app ON app_publications(owner_did,app_id);
      CREATE TABLE IF NOT EXISTS app_generations (
        owner_did TEXT NOT NULL, app_id TEXT NOT NULL, slug TEXT UNIQUE,
        generation INTEGER NOT NULL DEFAULT 0, deleted_generation INTEGER NOT NULL DEFAULT 0,
        active_generation INTEGER NOT NULL DEFAULT 0, active_deployment_id TEXT NOT NULL DEFAULT '',
        active_version_id TEXT NOT NULL DEFAULT '', active_url TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL, PRIMARY KEY (owner_did, app_id)
      );`);
    const genCols = new Set(
      (this.db.prepare('PRAGMA table_info(app_generations)').all() as Array<{ name: string }>).map(c => c.name),
    );
    if (!genCols.has('slug')) {
      this.db.exec('ALTER TABLE app_generations ADD COLUMN slug TEXT');
      const hasLegacySlugs = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_slugs'").get(),
      );
      if (hasLegacySlugs) {
        this.db.exec(`
          UPDATE app_generations
          SET slug = (
            SELECT s.slug FROM app_slugs s
            WHERE s.owner_did = app_generations.owner_did AND s.app_id = app_generations.app_id
          )
          WHERE slug IS NULL;
          INSERT OR IGNORE INTO app_generations (owner_did, app_id, slug, updated_at)
          SELECT owner_did, app_id, slug, created_at FROM app_slugs;
        `);
      }
      if (genCols.has('last_slug')) {
        this.db.exec(`UPDATE app_generations SET slug = NULLIF(last_slug, '') WHERE slug IS NULL`);
      }
      this.db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_app_generations_slug ON app_generations(slug) WHERE slug IS NOT NULL',
      );
    }
    this.fetchImpl = options.fetch ?? fetch;
    this.hostApiUrl = (options.hostApiUrl ?? '').replace(/\/+$/, '');
    this.publicDomain = (options.publicDomain ?? '')
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, '');
    this.configured = Boolean(this.hostApiUrl && PUBLIC_DOMAIN_PATTERN.test(this.publicDomain));
  }

  private opaque(value: string): string {
    return createHmac('sha256', this.options.ownershipSecret).update(value).digest('hex').slice(0, 32);
  }

  private withApp<T>(ownerDid: string, appId: string, work: () => Promise<T>): Promise<T> {
    return withKeyedLock(this.appLocks, `${ownerDid}\0${appId}`, work);
  }

  private async persistState(): Promise<void> {
    this.options.onStateDirty?.();
    await this.options.onStateFlush?.().catch(() => {});
  }

  private getGenerationState(ownerDid: string, appId: string): GenerationRow | undefined {
    try {
      return this.db
        .prepare(
          'SELECT slug, generation, deleted_generation, active_generation, active_deployment_id, active_version_id, active_url FROM app_generations WHERE owner_did=? AND app_id=?',
        )
        .get(ownerDid, appId) as GenerationRow | undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveOrClaimSlug(ownerDid: string, appId: string, signal?: AbortSignal): Promise<string> {
    const existing = this.getGenerationState(ownerDid, appId)?.slug;
    if (existing && isValidAppSlug(existing)) return existing;

    for (let attempt = 0; attempt < 64; attempt++) {
      signal?.throwIfAborted();
      const candidate = appSlugCandidate(this.options.ownershipSecret, ownerDid, appId, attempt);
      if (this.db.prepare('SELECT 1 FROM app_generations WHERE slug=?').get(candidate)) continue;

      const check = await this.fetchImpl(`${this.hostApiUrl}/releases/${encodeURIComponent(candidate)}`, {
        method: 'HEAD',
        signal: boundedSignal(15_000, signal),
      });
      if (check.status === 200 || check.status === 204) continue;
      if (check.status !== 404) {
        throw new JobExecutionError('APP_HOSTING_UNAVAILABLE', `App hosting storage check failed (${check.status}).`);
      }

      try {
        this.db
          .prepare(
            `INSERT INTO app_generations(owner_did, app_id, slug, updated_at) VALUES(?, ?, ?, ?)
             ON CONFLICT(owner_did, app_id) DO UPDATE SET
               slug = COALESCE(app_generations.slug, excluded.slug), updated_at = excluded.updated_at`,
          )
          .run(ownerDid, appId, candidate, new Date().toISOString());
        this.options.onStateDirty?.();
        return this.getGenerationState(ownerDid, appId)?.slug ?? candidate;
      } catch {
        const won = this.getGenerationState(ownerDid, appId)?.slug;
        if (won && isValidAppSlug(won)) return won;
      }
    }
    throw new JobExecutionError('APP_SLUG_EXHAUSTED', 'Could not allocate a unique public app address.');
  }

  async publish(
    ownerDid: string,
    artifact: AppArtifact,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<AppPublication> {
    if (!this.configured) {
      throw new JobWaitError(
        'waiting_configuration',
        'APP_PUBLISHER_NOT_CONFIGURED',
        'The operator must configure app hosting before publication can continue.',
      );
    }
    if (!ownerDid.startsWith('did:') || !requestId || requestId.length > 240) {
      throw new JobExecutionError('INVALID_PUBLICATION', 'Invalid publication request.', false);
    }
    if (!appIdPattern.test(artifact.appId)) {
      throw new JobExecutionError('INVALID_PUBLICATION', 'Invalid app ID.', false);
    }

    const key = this.opaque(`${ownerDid}\0${requestId}`);
    const artifactKey = `${artifact.appId}:${artifact.versionId}:${artifact.digest}`;
    const pending = this.active.get(key);
    if (pending) {
      if (pending.artifactKey !== artifactKey) {
        throw new JobExecutionError(
          'PUBLICATION_KEY_CONFLICT',
          'This publication request belongs to different artifacts.',
          false,
        );
      }
      return pending.promise;
    }

    const promise = this.withApp(ownerDid, artifact.appId, () => this.publishOnce(ownerDid, artifact, key, signal));
    this.active.set(key, { artifactKey, promise });
    try {
      return await promise;
    } finally {
      if (this.active.get(key)?.promise === promise) this.active.delete(key);
    }
  }

  isDeleted(ownerDid: string, appId: string, sinceGeneration?: number): boolean {
    const state = this.getGenerationState(ownerDid, appId);
    if (!state || state.deleted_generation <= 0) return false;
    return sinceGeneration && sinceGeneration > 0
      ? state.deleted_generation >= sinceGeneration
      : state.deleted_generation >= state.active_generation;
  }

  async currentDeployment(
    ownerDid: string,
    appId: string,
    signal?: AbortSignal,
  ): Promise<CurrentAppDeployment | undefined> {
    const state = this.getGenerationState(ownerDid, appId);
    const slug = state?.slug && isValidAppSlug(state.slug) ? state.slug : undefined;
    const local: CurrentAppDeployment | undefined = !state
      ? undefined
      : state.deleted_generation > 0 && state.deleted_generation >= state.active_generation
        ? { deleted: true, generation: state.deleted_generation }
        : state.active_generation > 0
          ? {
              deleted: false,
              generation: state.active_generation,
              deploymentId: state.active_deployment_id || undefined,
              versionId: state.active_version_id || undefined,
              url: state.active_url || undefined,
            }
          : undefined;

    if (!this.configured || !slug) return local;
    try {
      const res = await this.fetchImpl(`${this.hostApiUrl}/releases/${encodeURIComponent(slug)}/meta`, {
        method: 'GET',
        signal: boundedSignal(10_000, signal),
      });
      if (!res.ok && res.status !== 404) return local;
      const meta = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!meta || typeof meta !== 'object') return local;
      const hostGen = Number.isSafeInteger(meta.generation) ? (meta.generation as number) : undefined;
      if (meta.state === 'deleted') return { deleted: true, generation: hostGen ?? local?.generation };
      if (
        res.ok &&
        typeof meta.deploymentId === 'string' &&
        meta.deploymentId &&
        (!local ||
          local.deleted ||
          hostGen === undefined ||
          local.generation === undefined ||
          hostGen >= local.generation)
      ) {
        return {
          deleted: false,
          generation: hostGen ?? local?.generation,
          deploymentId: meta.deploymentId,
          versionId: typeof meta.versionId === 'string' ? meta.versionId : local?.versionId,
          url: `https://${slug}.${this.publicDomain}`,
        };
      }
    } catch {
      // Fall back to durable local generation state on transient /meta read errors.
    }
    return local;
  }

  private async publishOnce(
    ownerDid: string,
    artifact: AppArtifact,
    key: string,
    signal?: AbortSignal,
  ): Promise<AppPublication> {
    const row = this.db.prepare('SELECT * FROM app_publications WHERE request_id=?').get(key) as
      | Record<string, any>
      | undefined;
    if (
      row &&
      (row.owner_did !== ownerDid ||
        row.app_id !== artifact.appId ||
        row.version_id !== artifact.versionId ||
        row.artifact_digest !== artifact.digest)
    ) {
      throw new JobExecutionError(
        'PUBLICATION_KEY_CONFLICT',
        'This publication request belongs to different artifacts.',
        false,
      );
    }
    if (row?.receipt_json) return JSON.parse(String(row.receipt_json)) as AppPublication;

    const genState = this.getGenerationState(ownerDid, artifact.appId);
    if (row && typeof row.generation === 'number' && row.generation > 0 && genState) {
      if (genState.deleted_generation >= row.generation) {
        throw new JobExecutionError('APP_DELETED', 'This app was deleted before publication finished.', false);
      }
      if (genState.active_generation > row.generation) {
        throw new JobExecutionError(
          'PUBLICATION_SUPERSEDED',
          'A newer publication already replaced this upload.',
          false,
        );
      }
    }

    let total = 0;
    let headersText: string | undefined;
    const seenPaths = new Set<string>();
    const uploadFiles: Array<{ path: string; contentType: string; sha256: string; size: number; base64: string }> = [];
    for (const file of artifact.files) {
      if (
        !/^[a-zA-Z0-9_.-]+$/.test(file.path) ||
        file.path.startsWith('.') ||
        file.path === '_worker.js' ||
        file.path === '_routes.json'
      ) {
        throw new JobExecutionError('INVALID_STATIC_ARTIFACT', 'Only verified static assets may be published.', false);
      }
      const size = Buffer.byteLength(file.data, 'base64');
      if (seenPaths.has(file.path) || size !== file.size) {
        throw new JobExecutionError('INVALID_STATIC_ARTIFACT', 'App artifact integrity validation failed.', false);
      }
      seenPaths.add(file.path);
      total += size;
      if (file.path === '_headers') headersText = Buffer.from(file.data, 'base64').toString('utf8');
      else
        uploadFiles.push({
          path: file.path,
          contentType: contentTypeForPath(file.path),
          sha256: file.sha256,
          size,
          base64: file.data,
        });
    }
    if (!seenPaths.has('index.html')) {
      throw new JobExecutionError('INVALID_STATIC_ARTIFACT', 'App artifact integrity validation failed.', false);
    }
    if (headersText === undefined) {
      headersText = DEFAULT_HEADERS;
      total += Buffer.byteLength(headersText, 'utf8');
    }
    if (total > MAX_RELEASE_BYTES) {
      throw new JobExecutionError(
        'APP_ARTIFACT_TOO_LARGE',
        `App release is ${(total / (1024 * 1024)).toFixed(2)} MiB (${total.toLocaleString('en-US')} bytes), exceeding the 16 MiB hosting limit. Reduce the number of writable modules or simplify the app and rebuild.`,
        false,
      );
    }

    signal?.throwIfAborted();
    const slug = await this.resolveOrClaimSlug(ownerDid, artifact.appId, signal);

    const nowIso = new Date().toISOString();
    const existingGen = typeof row?.generation === 'number' && row.generation > 0 ? row.generation : 0;
    const generation = existingGen || (this.getGenerationState(ownerDid, artifact.appId)?.generation ?? 0) + 1;
    if (!existingGen) {
      this.db
        .prepare(
          `INSERT INTO app_generations(owner_did, app_id, slug, generation, updated_at) VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(owner_did, app_id) DO UPDATE SET
             generation = MAX(app_generations.generation, excluded.generation),
             slug = COALESCE(app_generations.slug, excluded.slug), updated_at = excluded.updated_at`,
        )
        .run(ownerDid, artifact.appId, slug, generation, nowIso);
      this.options.onStateDirty?.();
    }
    this.db
      .prepare(
        `INSERT INTO app_publications(request_id, owner_did, app_id, version_id, artifact_digest, slug, state, generation, created_at)
         VALUES(?,?,?,?,?,?,'uploading',?,?)
         ON CONFLICT(request_id) DO UPDATE SET state='uploading', slug=excluded.slug, generation=excluded.generation`,
      )
      .run(key, ownerDid, artifact.appId, artifact.versionId, artifact.digest, slug, generation, nowIso);

    // Persist the reservation before an upload can become public. A lost host reply
    // must leave a recoverable entry even if the gateway subsequently restarts.
    await this.options.onStateFlush?.();
    const publishedAt = new Date().toISOString();
    const res = await this.fetchImpl(`${this.hostApiUrl}/releases/${encodeURIComponent(slug)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        appId: artifact.appId,
        versionId: artifact.versionId,
        artifactDigest: artifact.digest,
        publishedAt,
        generation,
        headersText,
        files: uploadFiles,
      }),
      signal: boundedSignal(60_000, signal),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let errCode: string | undefined;
      try {
        errCode = (JSON.parse(text) as { code?: string })?.code;
      } catch {}
      if (res.status === 409 && errCode === 'RELEASE_SUPERSEDED') {
        throw new JobExecutionError(
          'PUBLICATION_SUPERSEDED',
          'A newer deployment or deletion superseded this publication.',
          false,
        );
      }
      throw new JobExecutionError(
        res.status >= 500 ? 'APP_HOSTING_UNAVAILABLE' : 'APP_DEPLOYMENT_FAILED',
        text
          ? `App hosting upload failed (${res.status}): ${text.slice(0, 200)}`
          : `App hosting upload failed (${res.status}).`,
        res.status >= 500,
      );
    }

    const payload = (await res.json().catch(() => ({}))) as {
      deploymentId?: string;
      publishedAt?: string;
      generation?: number;
    };
    const receiptGen =
      typeof payload.generation === 'number' && payload.generation > 0 ? payload.generation : generation;
    const receipt: AppPublication = {
      url: `https://${slug}.${this.publicDomain}`,
      deploymentId: payload.deploymentId || `${slug}-g${receiptGen}-${artifact.digest.slice(0, 12)}`,
      publishedAt: payload.publishedAt || publishedAt,
      generation: receiptGen,
    };

    this.db
      .prepare("UPDATE app_publications SET state='published', receipt_json=?, generation=? WHERE request_id=?")
      .run(JSON.stringify(receipt), receiptGen, key);
    this.db
      .prepare(
        `UPDATE app_generations
         SET active_generation=?, active_deployment_id=?, active_version_id=?, active_url=?, updated_at=?
         WHERE owner_did=? AND app_id=? AND ?>=active_generation AND ?>deleted_generation`,
      )
      .run(
        receiptGen,
        receipt.deploymentId,
        artifact.versionId,
        receipt.url,
        new Date().toISOString(),
        ownerDid,
        artifact.appId,
        receiptGen,
        receiptGen,
      );
    await this.persistState();
    return receipt;
  }

  /** Publication metadata only. Excludes receipts, artifacts, upload keys and source files. */
  directory(owner?: string) {
    const filter = owner ? ' AND owner_did=?' : '';
    const args = owner ? [owner] : [];
    // The latest reservation fences operator actions, including unconfirmed uploads.
    // Publication rows stay until the host confirms removal.
    const apps = this.db
      .prepare(`SELECT owner_did AS accountId,app_id AS appId,slug,generation,
      active_generation AS activeGeneration, deleted_generation AS deletedGeneration,
      active_version_id AS version,updated_at AS updatedAt FROM app_generations g
      WHERE slug IS NOT NULL AND (active_generation > deleted_generation OR
        EXISTS (SELECT 1 FROM app_publications p WHERE p.owner_did=g.owner_did AND p.app_id=g.app_id))
      ${filter} ORDER BY updated_at DESC`)
      .all(...args) as Array<{
      accountId: string;
      appId: string;
      slug: string;
      generation: number;
      version: string;
      activeGeneration: number;
      deletedGeneration: number;
      updatedAt: string;
    }>;
    return apps.map(({ deletedGeneration, ...row }) => ({
      ...row,
      pendingRemoval: deletedGeneration > 0 && row.generation === deletedGeneration,
      pendingUpload: row.generation > Math.max(row.activeGeneration, deletedGeneration),
      url: 'https://' + row.slug + '.' + this.publicDomain,
    }));
  }

  publicationHistory(slug: string) {
    return this.db
      .prepare(`SELECT version_id AS version, generation, state,created_at AS createdAt
      FROM app_publications WHERE slug=? ORDER BY created_at DESC LIMIT 100`)
      .all(slug) as Array<{
      version: string;
      generation: number;
      state: string;
      createdAt: string;
    }>;
  }

  async unpublish(ownerDid: string, appId: string, signal?: AbortSignal, expectedGeneration?: number): Promise<void> {
    await this.withApp(ownerDid, appId, async () => {
      const genState = this.getGenerationState(ownerDid, appId);
      if (expectedGeneration !== undefined && genState?.generation !== expectedGeneration) {
        throw new Error('Deployment changed');
      }
      const slug = genState?.slug && isValidAppSlug(genState.slug) ? genState.slug : undefined;

      // Advance generation and persist deletion fence BEFORE DELETE so in-flight PUTs stay fenced and retries stay resumable.
      const { deleted_generation: deleteGen } = this.db
        .prepare(
          `INSERT INTO app_generations(owner_did, app_id, slug, generation, deleted_generation, updated_at)
           VALUES(?, ?, ?, 1, 1, ?)
           ON CONFLICT(owner_did, app_id) DO UPDATE SET
             generation = app_generations.generation + 1, deleted_generation = app_generations.generation + 1,
             active_generation = 0, active_deployment_id = '', active_version_id = '', active_url = '',
             updated_at = excluded.updated_at
           RETURNING deleted_generation`,
        )
        .get(ownerDid, appId, slug ?? null, new Date().toISOString()) as { deleted_generation: number };
      await this.persistState();

      if (this.configured && slug) {
        signal?.throwIfAborted();
        const res = await this.fetchImpl(
          `${this.hostApiUrl}/releases/${encodeURIComponent(slug)}?generation=${encodeURIComponent(String(deleteGen))}`,
          { method: 'DELETE', signal: boundedSignal(20_000, signal) },
        );
        if (!res.ok && res.status !== 404) {
          throw new JobExecutionError(
            'APP_UNPUBLISH_FAILED',
            `Could not take down published app (${res.status}).`,
            res.status >= 500,
          );
        }
      }

      this.db.prepare('DELETE FROM app_publications WHERE owner_did=? AND app_id=?').run(ownerDid, appId);
      await this.persistState();
    });
  }

  close(): void {
    this.db.close();
  }
}
