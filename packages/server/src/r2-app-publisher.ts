import { createHash, createHmac } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AppArtifact } from '@briand/shared/app-artifacts';
import { canonicalJson } from '@briand/shared/record-schema';
import { appSlugCandidate, isValidAppSlug } from './app-slug.js';
import { JobExecutionError, JobWaitError } from './background-job-runner.js';
import type { AppPublication, AppPublisher, CurrentAppDeployment } from './microapp-service.js';
import { hostedHeaders, releaseDigest, releaseFile, upgradeHostedShell } from './published-wallet-origin.js';

export interface R2AppPublisherOptions {
  path: string;
  /** Internal R2 hosting control endpoint, e.g. http://apps-host.briand.internal */
  hostApiUrl?: string;
  /** Public parent domain under which slugs live, e.g. on.briand.app */
  publicDomain?: string;
  ownershipSecret: string | Uint8Array;
  fetch?: typeof fetch;
  onStateDirty?: () => void;
  onStateFlush?: () => Promise<void>;
  readOnly?: boolean;
}

const MAX_RELEASE_BYTES = 16 * 1024 * 1024;
const PUBLIC_DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

function contentTypeForPath(filePath: string): string {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (filePath.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.json')) return 'application/json; charset=utf-8';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  if (filePath.endsWith('.png')) return 'image/png';
  if (filePath.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

/**
 * Publishes verified static microapp builds to a dedicated R2 bucket behind the
 * Gateway's internal `apps-host.briand.internal` control plane, assigning each
 * `(ownerDid, appId)` a stable, opaque two-word subdomain `<slug>.on.briand.app`.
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
    if (!options.readOnly && options.path !== ':memory:') {
      mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(options.path, { readOnly: options.readOnly ?? false });
    if (!options.readOnly && options.path !== ':memory:') {
      chmodSync(options.path, 0o600);
    }
    if (!options.readOnly) {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS app_slugs (
          slug TEXT PRIMARY KEY,
          owner_did TEXT NOT NULL,
          app_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(owner_did, app_id)
        );
        CREATE TABLE IF NOT EXISTS app_publications (
          request_id TEXT PRIMARY KEY,
          owner_did TEXT NOT NULL,
          app_id TEXT NOT NULL,
          version_id TEXT NOT NULL,
          artifact_digest TEXT NOT NULL,
          hosting_digest TEXT,
          slug TEXT NOT NULL,
          state TEXT NOT NULL,
          receipt_json TEXT,
          generation INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_generations (
          owner_did TEXT NOT NULL,
          app_id TEXT NOT NULL,
          generation INTEGER NOT NULL DEFAULT 0,
          deleted_generation INTEGER NOT NULL DEFAULT 0,
          last_slug TEXT NOT NULL DEFAULT '',
          active_generation INTEGER NOT NULL DEFAULT 0,
          active_deployment_id TEXT NOT NULL DEFAULT '',
          active_version_id TEXT NOT NULL DEFAULT '',
          active_url TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (owner_did, app_id)
        );`);
      const columns = this.db.prepare('PRAGMA table_info(app_publications)').all() as Array<{
        name: string;
        notnull: number;
        dflt_value: string | null;
      }>;
      const expectedColumns = new Set([
        'request_id',
        'owner_did',
        'app_id',
        'version_id',
        'artifact_digest',
        'hosting_digest',
        'slug',
        'state',
        'receipt_json',
        'generation',
        'created_at',
      ]);
      const columnNames = new Set(columns.map(col => col.name));
      const hasLegacyBlockingColumns = columns.some(
        col => !expectedColumns.has(col.name) && col.notnull === 1 && col.dflt_value === null,
      );
      if (hasLegacyBlockingColumns) {
        const hostingExpr = columnNames.has('hosting_digest') ? 'hosting_digest' : 'NULL';
        const slugExpr = columnNames.has('slug') ? "COALESCE(slug, '')" : "''";
        const genExpr = columnNames.has('generation') ? 'COALESCE(generation, 0)' : '0';
        this.db.exec('BEGIN IMMEDIATE;');
        try {
          this.db.exec(`
            DROP TABLE IF EXISTS app_publications_r2_migration;
            CREATE TABLE app_publications_r2_migration (
              request_id TEXT PRIMARY KEY,
              owner_did TEXT NOT NULL,
              app_id TEXT NOT NULL,
              version_id TEXT NOT NULL,
              artifact_digest TEXT NOT NULL,
              hosting_digest TEXT,
              slug TEXT NOT NULL,
              state TEXT NOT NULL,
              receipt_json TEXT,
              generation INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL
            );
            INSERT INTO app_publications_r2_migration (
              request_id, owner_did, app_id, version_id, artifact_digest,
              hosting_digest, slug, state, receipt_json, generation, created_at
            )
            SELECT
              request_id, owner_did, app_id, version_id, artifact_digest,
              ${hostingExpr}, ${slugExpr}, state, receipt_json, ${genExpr}, created_at
            FROM app_publications;
            DROP TABLE app_publications;
            ALTER TABLE app_publications_r2_migration RENAME TO app_publications;
          `);
          this.db.exec('COMMIT;');
        } catch (err) {
          try {
            this.db.exec('ROLLBACK;');
          } catch {
            /* ignore */
          }
          throw err;
        }
        options.onStateDirty?.();
      } else {
        if (!columnNames.has('slug')) {
          this.db.exec("ALTER TABLE app_publications ADD COLUMN slug TEXT NOT NULL DEFAULT ''");
          options.onStateDirty?.();
        }
        if (!columnNames.has('hosting_digest')) {
          this.db.exec('ALTER TABLE app_publications ADD COLUMN hosting_digest TEXT');
          options.onStateDirty?.();
        }
        if (!columnNames.has('generation')) {
          this.db.exec('ALTER TABLE app_publications ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
          options.onStateDirty?.();
        }
      }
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
    const key = `${ownerDid}\0${appId}`;
    const prior = this.appLocks.get(key) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(work);
    const settled = next
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.appLocks.get(key) === settled) this.appLocks.delete(key);
      });
    this.appLocks.set(key, settled);
    return next;
  }

  private async resolveOrClaimSlug(ownerDid: string, appId: string, signal?: AbortSignal): Promise<string> {
    const existing = this.db
      .prepare('SELECT slug FROM app_slugs WHERE owner_did=? AND app_id=?')
      .get(ownerDid, appId) as { slug?: string } | undefined;
    if (existing?.slug && isValidAppSlug(existing.slug)) {
      return existing.slug;
    }

    for (let attempt = 0; attempt < 64; attempt++) {
      signal?.throwIfAborted();
      const candidate = appSlugCandidate(this.options.ownershipSecret, ownerDid, appId, attempt);
      if (this.db.prepare('SELECT 1 FROM app_slugs WHERE slug=?').get(candidate)) {
        continue;
      }

      const check = await this.fetchImpl(`${this.hostApiUrl}/releases/${encodeURIComponent(candidate)}`, {
        method: 'HEAD',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
      if (check.status === 200 || check.status === 204) {
        continue;
      }
      if (check.status !== 404) {
        throw new JobExecutionError('APP_HOSTING_UNAVAILABLE', `App hosting storage check failed (${check.status}).`);
      }

      try {
        this.db
          .prepare('INSERT INTO app_slugs(slug, owner_did, app_id, created_at) VALUES(?,?,?,?)')
          .run(candidate, ownerDid, appId, new Date().toISOString());
        this.options.onStateDirty?.();
        return candidate;
      } catch {
        const won = this.db.prepare('SELECT slug FROM app_slugs WHERE owner_did=? AND app_id=?').get(ownerDid, appId) as
          | { slug?: string }
          | undefined;
        if (won?.slug) return won.slug;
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
    if (!/^[a-z0-9][a-z0-9-]{8,79}$/.test(artifact.appId)) {
      throw new JobExecutionError('INVALID_PUBLICATION', 'Invalid app ID.', false);
    }
    const manifestDigest = createHash('sha256')
      .update(canonicalJson(artifact.files.map(({ path, sha256, size }) => ({ path, sha256, size }))))
      .digest('hex');
    if (
      manifestDigest !== artifact.digest ||
      new Set(artifact.files.map(file => file.path)).size !== artifact.files.length ||
      !artifact.files.some(file => file.path === 'index.html')
    ) {
      throw new JobExecutionError(
        'INVALID_STATIC_ARTIFACT',
        'App artifact manifest integrity validation failed.',
        false,
      );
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

  private getGenerationState(
    ownerDid: string,
    appId: string,
  ):
    | {
        generation: number;
        deleted_generation: number;
        last_slug: string;
        active_generation: number;
        active_deployment_id: string;
        active_version_id: string;
        active_url: string;
      }
    | undefined {
    try {
      return this.db
        .prepare(
          'SELECT generation, deleted_generation, last_slug, active_generation, active_deployment_id, active_version_id, active_url FROM app_generations WHERE owner_did=? AND app_id=?',
        )
        .get(ownerDid, appId) as
        | {
            generation: number;
            deleted_generation: number;
            last_slug: string;
            active_generation: number;
            active_deployment_id: string;
            active_version_id: string;
            active_url: string;
          }
        | undefined;
    } catch {
      return undefined;
    }
  }

  isDeleted(ownerDid: string, appId: string, sinceGeneration?: number): boolean {
    const state = this.getGenerationState(ownerDid, appId);
    if (!state || state.deleted_generation <= 0) return false;
    if (sinceGeneration !== undefined && sinceGeneration > 0) {
      return state.deleted_generation >= sinceGeneration;
    }
    return state.deleted_generation >= state.active_generation;
  }

  async currentDeployment(
    ownerDid: string,
    appId: string,
    signal?: AbortSignal,
  ): Promise<CurrentAppDeployment | undefined> {
    const state = this.getGenerationState(ownerDid, appId);
    const slugRow = this.db.prepare('SELECT slug FROM app_slugs WHERE owner_did=? AND app_id=?').get(ownerDid, appId) as
      | { slug?: string }
      | undefined;
    const slug =
      (slugRow?.slug && isValidAppSlug(slugRow.slug) ? slugRow.slug : undefined) ||
      (state?.last_slug && isValidAppSlug(state.last_slug) ? state.last_slug : undefined);

    let local: CurrentAppDeployment | undefined;
    if (state) {
      if (state.deleted_generation > 0 && state.deleted_generation >= state.active_generation) {
        local = { deleted: true, generation: state.deleted_generation };
      } else if (state.active_generation > 0) {
        local = {
          deleted: false,
          generation: state.active_generation,
          deploymentId: state.active_deployment_id || undefined,
          versionId: state.active_version_id || undefined,
          url: state.active_url || undefined,
        };
      }
    }

    if (this.configured && slug) {
      try {
        const res = await this.fetchImpl(`${this.hostApiUrl}/releases/${encodeURIComponent(slug)}/meta`, {
          method: 'GET',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const meta = (await res.json().catch(() => null)) as {
            state?: string;
            generation?: number;
            deploymentId?: string;
            versionId?: string;
          } | null;
          if (meta && typeof meta === 'object') {
            const hostGen =
              typeof meta.generation === 'number' && Number.isSafeInteger(meta.generation)
                ? meta.generation
                : undefined;
            if (meta.state === 'deleted') {
              return { deleted: true, generation: hostGen ?? local?.generation };
            }
            if (typeof meta.deploymentId === 'string' && meta.deploymentId) {
              if (
                !local ||
                local.deleted ||
                (hostGen !== undefined && local.generation !== undefined && hostGen >= local.generation) ||
                hostGen === undefined
              ) {
                return {
                  deleted: false,
                  generation: hostGen ?? local?.generation,
                  deploymentId: meta.deploymentId,
                  versionId: typeof meta.versionId === 'string' ? meta.versionId : local?.versionId,
                  url: `https://${slug}.${this.publicDomain}`,
                };
              }
            }
          }
        } else if (res.status === 404) {
          const meta = (await res.json().catch(() => null)) as { state?: string; generation?: number } | null;
          if (meta?.state === 'deleted') {
            const hostGen =
              typeof meta.generation === 'number' && Number.isSafeInteger(meta.generation)
                ? meta.generation
                : undefined;
            return { deleted: true, generation: hostGen ?? local?.generation };
          }
        }
      } catch {
        // Fall back to durable local generation state on transient /meta read errors.
      }
    }

    return local;
  }

  private async publishOnce(
    ownerDid: string,
    artifact: AppArtifact,
    key: string,
    signal?: AbortSignal,
  ): Promise<AppPublication> {
    let row = this.db.prepare('SELECT * FROM app_publications WHERE request_id=?').get(key) as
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
    if (row?.receipt_json) {
      const parsed = JSON.parse(String(row.receipt_json)) as AppPublication;
      const rowGen = typeof row.generation === 'number' && row.generation > 0 ? row.generation : undefined;
      return rowGen !== undefined && parsed.generation === undefined ? { ...parsed, generation: rowGen } : parsed;
    }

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
    const publicFiles = [];
    for (const file of artifact.files) {
      if (
        !/^[a-zA-Z0-9_.-]+$/.test(file.path) ||
        file.path.startsWith('.') ||
        file.path === '_worker.js' ||
        file.path === '_routes.json'
      ) {
        throw new JobExecutionError('INVALID_STATIC_ARTIFACT', 'Only verified static assets may be published.', false);
      }
      const bytes = Buffer.from(file.data, 'base64');
      total += bytes.length;
      if (
        bytes.length !== file.size ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256 ||
        total > MAX_RELEASE_BYTES
      ) {
        throw new JobExecutionError('INVALID_STATIC_ARTIFACT', 'App artifact integrity validation failed.', false);
      }
      publicFiles.push(
        releaseFile(file.path, file.path === '_headers' ? Buffer.from(hostedHeaders(bytes.toString('utf8'))) : bytes),
      );
    }
    if (!publicFiles.some(file => file.path === '_headers')) {
      publicFiles.push(releaseFile('_headers', Buffer.from(hostedHeaders(''))));
    }

    const legacyShell =
      !publicFiles.some(file => file.path === 'sw.js') &&
      publicFiles
        .find(file => file.path === 'index.html')!
        .data.toString('utf8')
        .includes('<script src="./host.js" defer>');
    const hostedFiles = legacyShell ? await upgradeHostedShell(publicFiles) : publicFiles;
    const hostingDigest = releaseDigest(hostedFiles);
    const headersFile = hostedFiles.find(file => file.path === '_headers');
    const headersText = headersFile ? headersFile.data.toString('utf8') : hostedHeaders('');
    const uploadFiles = hostedFiles
      .filter(file => file.path !== '_headers')
      .map(file => ({
        path: file.path,
        contentType: contentTypeForPath(file.path),
        sha256: file.sha256,
        size: file.size,
        base64: file.data.toString('base64'),
      }));

    signal?.throwIfAborted();
    const slug =
      row?.slug && isValidAppSlug(String(row.slug))
        ? String(row.slug)
        : await this.resolveOrClaimSlug(ownerDid, artifact.appId, signal);

    const nowIso = new Date().toISOString();
    let generation: number;
    if (row && typeof row.generation === 'number' && row.generation > 0) {
      generation = row.generation;
      this.db
        .prepare("UPDATE app_publications SET state='uploading', hosting_digest=?, slug=? WHERE request_id=?")
        .run(hostingDigest, slug, key);
    } else {
      const latestGen = this.getGenerationState(ownerDid, artifact.appId);
      generation = (latestGen?.generation ?? 0) + 1;
      this.db
        .prepare(`
        INSERT INTO app_generations(owner_did, app_id, generation, deleted_generation, last_slug, active_generation, active_deployment_id, active_version_id, active_url, updated_at)
        VALUES(?, ?, ?, 0, ?, 0, '', '', '', ?)
        ON CONFLICT(owner_did, app_id) DO UPDATE SET
          generation = MAX(app_generations.generation, excluded.generation),
          last_slug = excluded.last_slug,
          updated_at = excluded.updated_at
      `)
        .run(ownerDid, artifact.appId, generation, slug, nowIso);
      if (!row) {
        this.db
          .prepare(
            "INSERT INTO app_publications(request_id, owner_did, app_id, version_id, artifact_digest, hosting_digest, slug, state, generation, created_at) VALUES(?,?,?,?,?,?,?,'uploading',?,?)",
          )
          .run(
            key,
            ownerDid,
            artifact.appId,
            artifact.versionId,
            artifact.digest,
            hostingDigest,
            slug,
            generation,
            nowIso,
          );
      } else {
        this.db
          .prepare(
            "UPDATE app_publications SET state='uploading', hosting_digest=?, slug=?, generation=? WHERE request_id=?",
          )
          .run(hostingDigest, slug, generation, key);
      }
      this.options.onStateDirty?.();
    }

    const publishedAt = new Date().toISOString();
    const res = await this.fetchImpl(`${this.hostApiUrl}/releases/${encodeURIComponent(slug)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        appId: artifact.appId,
        versionId: artifact.versionId,
        artifactDigest: artifact.digest,
        hostingDigest,
        publishedAt,
        generation,
        headersText,
        files: uploadFiles,
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let errCode: string | undefined;
      try {
        errCode = (JSON.parse(text) as { code?: string })?.code;
      } catch {
        /* ignore */
      }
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
      ok?: boolean;
      deploymentId?: string;
      publishedAt?: string;
      generation?: number;
    };
    const receiptGen =
      typeof payload.generation === 'number' && payload.generation > 0 ? payload.generation : generation;
    const receipt: AppPublication = {
      url: `https://${slug}.${this.publicDomain}`,
      deploymentId: payload.deploymentId || `${slug}-g${receiptGen}-${hostingDigest.slice(0, 12)}`,
      publishedAt: payload.publishedAt || publishedAt,
      generation: receiptGen,
    };

    this.db
      .prepare("UPDATE app_publications SET state='published', receipt_json=?, generation=? WHERE request_id=?")
      .run(JSON.stringify(receipt), receiptGen, key);
    this.db
      .prepare(`
      UPDATE app_generations
      SET active_generation = CASE WHEN ? >= active_generation AND ? > deleted_generation THEN ? ELSE active_generation END,
          active_deployment_id = CASE WHEN ? >= active_generation AND ? > deleted_generation THEN ? ELSE active_deployment_id END,
          active_version_id = CASE WHEN ? >= active_generation AND ? > deleted_generation THEN ? ELSE active_version_id END,
          active_url = CASE WHEN ? >= active_generation AND ? > deleted_generation THEN ? ELSE active_url END,
          last_slug = ?,
          updated_at = ?
      WHERE owner_did = ? AND app_id = ?
    `)
      .run(
        receiptGen,
        receiptGen,
        receiptGen,
        receiptGen,
        receiptGen,
        receipt.deploymentId,
        receiptGen,
        receiptGen,
        artifact.versionId,
        receiptGen,
        receiptGen,
        receipt.url,
        slug,
        new Date().toISOString(),
        ownerDid,
        artifact.appId,
      );
    this.options.onStateDirty?.();
    await this.options.onStateFlush?.().catch(() => {});
    return receipt;
  }

  async unpublish(ownerDid: string, appId: string, signal?: AbortSignal): Promise<void> {
    if (this.options.readOnly) {
      throw new Error('A read-only publisher cannot unpublish apps.');
    }
    await this.withApp(ownerDid, appId, async () => {
      const slugRows = this.db
        .prepare('SELECT slug FROM app_slugs WHERE owner_did=? AND app_id=?')
        .all(ownerDid, appId) as Array<{ slug: string }>;
      const pubSlugRows = this.db
        .prepare("SELECT DISTINCT slug FROM app_publications WHERE owner_did=? AND app_id=? AND slug != ''")
        .all(ownerDid, appId) as Array<{ slug: string }>;
      const genState = this.getGenerationState(ownerDid, appId);
      const slugs = [
        ...new Set([
          ...slugRows.map(r => r.slug),
          ...pubSlugRows.map(r => r.slug),
          ...(genState?.last_slug ? [genState.last_slug] : []),
        ]),
      ].filter(isValidAppSlug);

      // Advance generation and record durable deletion fence + last_slug BEFORE issuing DELETE,
      // so any in-flight earlier PUT is fenced out and repeated Deletes/restarts stay retryable.
      const nextGen = (genState?.generation ?? 0) + 1;
      const retainedSlug = slugs[0] ?? genState?.last_slug ?? '';
      const nowIso = new Date().toISOString();
      this.db
        .prepare(`
        INSERT INTO app_generations(owner_did, app_id, generation, deleted_generation, last_slug, active_generation, active_deployment_id, active_version_id, active_url, updated_at)
        VALUES(?, ?, ?, ?, ?, 0, '', '', '', ?)
        ON CONFLICT(owner_did, app_id) DO UPDATE SET
          generation = MAX(app_generations.generation + 1, excluded.generation),
          deleted_generation = MAX(app_generations.generation + 1, excluded.deleted_generation),
          last_slug = CASE WHEN excluded.last_slug != '' THEN excluded.last_slug ELSE app_generations.last_slug END,
          active_generation = 0,
          active_deployment_id = '',
          active_version_id = '',
          active_url = '',
          updated_at = excluded.updated_at
      `)
        .run(ownerDid, appId, nextGen, nextGen, retainedSlug, nowIso);
      const persisted = this.getGenerationState(ownerDid, appId);
      const deleteGen = persisted?.deleted_generation ?? nextGen;
      this.options.onStateDirty?.();
      await this.options.onStateFlush?.().catch(() => {});

      if (this.configured) {
        for (const slug of slugs) {
          signal?.throwIfAborted();
          const res = await this.fetchImpl(
            `${this.hostApiUrl}/releases/${encodeURIComponent(slug)}?generation=${encodeURIComponent(String(deleteGen))}`,
            {
              method: 'DELETE',
              signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
            },
          );
          if (!res.ok && res.status !== 404) {
            throw new JobExecutionError(
              'APP_UNPUBLISH_FAILED',
              `Could not take down published app (${res.status}).`,
              res.status >= 500,
            );
          }
        }
      }

      this.db.prepare('DELETE FROM app_publications WHERE owner_did=? AND app_id=?').run(ownerDid, appId);
      this.db.prepare('DELETE FROM app_slugs WHERE owner_did=? AND app_id=?').run(ownerDid, appId);
      this.options.onStateDirty?.();
      await this.options.onStateFlush?.().catch(() => {});
    });
  }

  close(): void {
    this.db.close();
  }
}
