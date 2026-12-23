import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MICROAPP_TEMPLATE_DIR } from '@briand/microapp-runtime';
import {
  MAX_APP_BUILD_BYTES,
  hasCompleteAppVerification,
  sanitizeAppVerificationChecks,
  sanitizeAppVerificationSummary,
  type AppArtifact,
  type AppBuildPackage,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import { stripModuleAgentGuidance } from '@briand/shared/module-directory';
import { appPathParent, type PersonalAppManifest } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { generateAppFixtures, resolveFixtureDateAnchor } from './microapp-fixtures.js';
import {
  captureAppPreviewsWithReport,
  formatRuntimeIssuesForRepair,
  sanitizePreviewScreenshots,
  type AppRuntimeIssue,
} from './microapps/screenshots/index.js';
import { WorkerSandboxManager } from './worker-sandbox.js';
import { buildStoredZip } from './zip-archive.js';

export class MicroAppBuildError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 422,
    readonly verification?: AppVerificationSummary,
  ) {
    super(message);
  }
}

const publicAssets = [
  'index.html',
  'host.js',
  'app.js',
  'validator.js',
  'manifest.json',
  'modules.json',
  'fixtures.json',
  'styles.css',
  'icon.svg',
];
const distFiles = [...publicAssets, 'sw.js', '_headers'];
/** Immediate predecessor 12-file production layout (SVG + PNG icon) accepted when reading stored artifacts. */
const predecessorIconDistFiles = [...publicAssets, 'icon-192.png', 'sw.js', '_headers'];
const acceptedStoredDistLayouts: readonly (readonly string[])[] = [distFiles, predecessorIconDistFiles];
const templateFiles = [
  '.npmrc',
  'build.mjs',
  'build-host.mjs',
  'app-branding.mjs',
  'serve.mjs',
  'src/assets.d.ts',
  'src/runtime.ts',
  'src/runtime-types.ts',
  'src/runtime-modules.ts',
  'src/runtime-collections.ts',
  'src/runtime-store.ts',
  'src/demo-application.ts',
  'src/data-parsers.ts',
  'src/app-entry.tsx',
  'src/preview-records.ts',
  'src/record-normalize.ts',
  'src/bootstrap.ts',
  'src/sw.ts',
  'src/validator.ts',
];

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const identifier = (value: string) => /^[a-z0-9][a-z0-9-]{8,79}$/.test(value);
const appVersionId = (input: AppBuildPackage, runtimeFingerprint: string, fixtureDigest: string) =>
  `v-${sha(canonicalJson({ input, runtimeFingerprint, fixtureDigest })).slice(0, 40)}`;

interface SourceExportInput {
  manifest: PersonalAppManifest;
  modules: AppBuildPackage['modules'];
  source: { tsx: string; css: string };
  fixtureDate?: string;
}

interface CoalescedBuild {
  promise: Promise<AppArtifact>;
  controller: AbortController;
  callers: number;
}

async function writeArtifactAtomically(root: string, artifact: AppArtifact): Promise<void> {
  const pending = join(root, `artifact-${randomUUID()}.tmp`);
  try {
    await writeFile(pending, JSON.stringify(artifact), { mode: 0o600 });
    await rename(pending, join(root, 'artifact.json'));
  } catch (error) {
    await rm(pending, { force: true }).catch(() => {});
    throw error;
  }
}

function normalizeRuntimeModules(modules: AppBuildPackage['modules']): AppBuildPackage['modules'] {
  return modules.map(module => ({
    ...module,
    definition: stripModuleAgentGuidance(module.definition),
    // The host and validator both resolve schemas by URI from module.schemas.
    paths: module.paths.map(({ schema: _inlineSchema, ...path }) => {
      const parent = appPathParent(module, path.path);
      return parent ? { ...path, parentModule: parent.module, parentPath: parent.path } : path;
    }),
  }));
}

/**
 * Shared verification gate used by local Playwright capture, remote builder responses,
 * and post-coordinator verification in `microapps/verify-phase.ts`.
 * Always classifies infrastructure/timeout interruptions BEFORE source blocking defects
 * so partial runs never consume source-repair budget.
 */
export function assertArtifactVerification(
  raw: unknown,
  expectedCheckIds: readonly string[],
  options: {
    requireWalletUi?: boolean;
    allowSkipped?: boolean;
    rejectFailedStatus?: boolean;
    checkCompleteness?: boolean;
    blockingIssues?: readonly AppRuntimeIssue[];
    sourceLabel?: string;
  } = {},
): AppVerificationSummary {
  const label = options.sourceLabel ?? 'App';
  const verification = sanitizeAppVerificationSummary(raw);
  if (!verification) {
    throw new MicroAppBuildError(
      `${label} verification did not return a verification summary.`,
      'APP_VERIFIER_UNAVAILABLE',
      503,
    );
  }
  if (verification.status === 'unavailable' || verification.timedOut) {
    const code =
      verification.infrastructureError?.code ||
      (verification.timedOut ? 'APP_VERIFICATION_TIMEOUT' : 'APP_VERIFIER_UNAVAILABLE');
    const status = code === 'APP_VERIFICATION_TIMEOUT' || verification.timedOut ? 504 : 503;
    throw new MicroAppBuildError(
      verification.infrastructureError?.message || `${label} verification did not complete.`,
      code,
      status,
      verification,
    );
  }
  if (verification.status === 'skipped') {
    if (options.allowSkipped) return verification;
    throw new MicroAppBuildError(
      `${label} skipped required runtime verification.`,
      'APP_VERIFIER_UNAVAILABLE',
      503,
      verification,
    );
  }
  if (options.blockingIssues && options.blockingIssues.length > 0) {
    throw new MicroAppBuildError(
      formatRuntimeIssuesForRepair(options.blockingIssues),
      'APP_RUNTIME_INVALID',
      422,
      verification,
    );
  }
  if (
    options.rejectFailedStatus &&
    (verification.status === 'failed' || verification.status === 'workflow_unverified')
  ) {
    throw new MicroAppBuildError(
      verification.failedChecks[0]?.summary || `${label} verification failed.`,
      'APP_RUNTIME_INVALID',
      422,
      verification,
    );
  }
  const shouldCheckCompleteness =
    options.checkCompleteness !== false && (verification.status === 'verified' || options.rejectFailedStatus === true);
  if (
    shouldCheckCompleteness &&
    !hasCompleteAppVerification(verification, expectedCheckIds, { requireWalletUi: options.requireWalletUi })
  ) {
    throw new MicroAppBuildError(
      `${label} verification returned an incomplete or mismatched verification report.`,
      'APP_VERIFIER_UNAVAILABLE',
      503,
      verification,
    );
  }
  return verification;
}

/** Assembles the complete standalone source repository files for building or on-demand ZIP export. */
export async function buildSourceFiles(
  input: SourceExportInput,
  options?: { templateDir?: string; now?: () => number; fixtureJson?: string; alreadyNormalized?: boolean },
): Promise<Record<string, string>> {
  const modules = options?.alreadyNormalized ? input.modules : normalizeRuntimeModules(input.modules);
  const fixtureJson =
    options?.fixtureJson ??
    JSON.stringify(
      generateAppFixtures(
        { manifest: input.manifest, modules },
        resolveFixtureDateAnchor(input.fixtureDate, (options?.now ?? Date.now)()).anchorMs,
      ),
      null,
      2,
    );
  const templateDir = options?.templateDir ?? MICROAPP_TEMPLATE_DIR;
  const sourceFiles: Record<string, string> = {};
  for (const name of templateFiles) sourceFiles[name] = await readFile(join(templateDir, name), 'utf8');
  const rootPackage = JSON.parse(
    await readFile(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8'),
  );
  const lock = JSON.parse(await readFile(join(templateDir, 'package-lock.json'), 'utf8'));
  const version = (name: string) => lock.packages?.[`node_modules/${name}`]?.version ?? 'latest';
  const packageJson = {
    name: `briand-${input.manifest.appId}`,
    version: '1.0.0',
    private: true,
    type: 'module',
    scripts: { build: 'node build.mjs', preview: 'node serve.mjs' },
    dependencies: Object.fromEntries(
      [
        '@enbox/react',
        '@enbox/api',
        '@enbox/browser',
        'react',
        'react-dom',
        'react-is',
        'recharts',
        'ajv',
        'ajv-formats',
        'leaflet',
        'lucide-react',
      ].map(name => [name, version(name)]),
    ),
    devDependencies: Object.fromEntries(
      ['esbuild', 'typescript', '@types/react', '@types/react-dom', '@types/leaflet'].map(name => [
        name,
        version(name),
      ]),
    ),
    ...(rootPackage.overrides ? { overrides: rootPackage.overrides } : {}),
  };
  lock.name = packageJson.name;
  lock.version = packageJson.version;
  lock.packages[''] = {
    name: packageJson.name,
    version: packageJson.version,
    dependencies: packageJson.dependencies,
    devDependencies: packageJson.devDependencies,
  };
  sourceFiles['package.json'] = JSON.stringify(packageJson, null, 2);
  sourceFiles['package-lock.json'] = JSON.stringify(lock, null, 2);
  // `types: []` keeps every @types package that happens to be installed (Node's process, require, Buffer) out of a browser app's check.
  sourceFiles['tsconfig.json'] = JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      types: [],
      module: 'ESNext',
      moduleResolution: 'Bundler',
      jsx: 'react-jsx',
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      noEmit: true,
    },
    include: ['src'],
  });
  sourceFiles['src/App.tsx'] = input.source.tsx;
  sourceFiles['styles.css'] = input.source.css;
  sourceFiles['manifest.json'] = JSON.stringify(input.manifest, null, 2);
  sourceFiles['modules.json'] = JSON.stringify(modules, null, 2);
  sourceFiles['fixtures.json'] = fixtureJson;
  sourceFiles['README.md'] = [
    '# Personal Briand app',
    '',
    'Run `npm ci`, then `npm run build`. Serve the complete `dist/` directory over HTTPS on the app’s own origin. For local development, `npm run preview` serves it on loopback HTTP.',
    'The published app connects to Enbox Wallet and reads the connected user’s authorized DWN. Open `?demo=1` for synthetic sample data.',
    '',
    '## Browser startup',
    '',
    '`src/bootstrap.ts` awaits `prepareBrowser(new URL("./sw.js", import.meta.url), { registrationOptions: { type: "module", updateViaCache: "none" } })` from `@enbox/browser` before loading the React application bundle (`app.js`). On a fresh visit the service worker takes control and the app starts in the same document.',
    '`src/sw.ts` calls `activatePolyfills()` for DRL fetch handling and first-page control. Its versioned offline cache contains only the fixed public build files. Wallet traffic and private DWN records stay out of Cache Storage. The page owns the wallet session and `@enbox/react` + `ModuleStore` record views.',
    '`app.js` is the standalone `@enbox/react` + `@enbox/api` application bundle mounted by `host.js`. The Enbox service worker is `sw.js`. Deploy all files in `dist/` and preserve the security headers in `_headers`, including `Referrer-Policy: strict-origin` for wallet popups.',
    '',
    'Validate with a fresh browser profile: open the app, approve the wallet, and check that records or an empty collection appear without refreshing.',
    '',
  ].join('\n');
  return sourceFiles;
}

/** Assembles a downloadable standalone source ZIP archive on demand (without persisting it in DWN records). */
export async function buildSourceZip(
  input: SourceExportInput,
  options?: { templateDir?: string; now?: () => number },
): Promise<Buffer> {
  return buildStoredZip(await buildSourceFiles(input, options));
}

/** Only maintained build scripts execute, inside the existing air-gapped
 * per-account sandbox. The model supplies bounded TSX and CSS, never commands. */
export class MicroAppArtifactStore {
  private readonly active = new Map<string, CoalescedBuild>();
  private fingerprint?: Promise<string>;
  constructor(
    private readonly options: {
      rootDir: string;
      sandbox: WorkerSandboxManager;
      templateDir?: string;
      dependencyDir?: string;
      remoteBuilderUrl?: string;
      remoteBuilderFetch?: typeof fetch;
      /** Total outer deadline for remote builder attempts (defaults to 210s so retries stay under the 240s coordinator timeout). */
      remoteBuilderTimeoutMs?: number;
      capturePreviews?: boolean;
      /** When capturePreviews is enabled, reject builds that fail headless runtime checks (default: true). */
      verifyRuntime?: boolean;
      /** Optional clock override for deterministic fixtureDate tests. */
      now?: () => number;
      /** When true (used by the stateless remote builder), do not retain completed artifact copies on disk. */
      ephemeralArtifacts?: boolean;
    },
  ) {}

  buildSourceFiles(input: SourceExportInput): Promise<Record<string, string>> {
    return buildSourceFiles(input, { templateDir: this.options.templateDir, now: this.options.now });
  }

  buildSourceZip(input: SourceExportInput): Promise<Buffer> {
    return buildSourceZip(input, { templateDir: this.options.templateDir, now: this.options.now });
  }

  async build(
    input: AppBuildPackage,
    buildOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AppArtifact> {
    buildOptions?.signal?.throwIfAborted();
    if (
      !isRecord(input) ||
      !isRecord(input.manifest) ||
      !identifier(input.manifest.appId) ||
      input.manifest.runtimeVersion !== 1 ||
      !Array.isArray(input.modules) ||
      !input.modules.length ||
      !isRecord(input.source) ||
      typeof input.source.tsx !== 'string' ||
      input.source.tsx.length > 128_000 ||
      typeof input.source.css !== 'string' ||
      input.source.css.length > 60_000 ||
      Buffer.byteLength(JSON.stringify(input)) > MAX_APP_BUILD_BYTES
    )
      throw new MicroAppBuildError('Invalid or oversized app source package.', 'INVALID_APP_PACKAGE');
    const unsafeCss = /expression\s*\(|(?<![\w-])behavior\s*:|url\s*\(\s*["']?\s*javascript:/i.exec(input.source.css);
    if (unsafeCss)
      throw new MicroAppBuildError(`App styles cannot use ${unsafeCss[0].replace(/\s+/g, '')}.`, 'APP_EXTERNAL_CSS');
    const { verificationChecks: rawChecks, ...restInput } = input;
    const sanitizedChecks = sanitizeAppVerificationChecks(rawChecks);
    const { fixtureDate: pinnedFixtureDate, anchorMs } = resolveFixtureDateAnchor(
      restInput.fixtureDate,
      (this.options.now ?? Date.now)(),
    );
    input = {
      ...restInput,
      fixtureDate: pinnedFixtureDate,
      ...(sanitizedChecks.length ? { verificationChecks: sanitizedChecks } : {}),
      modules: normalizeRuntimeModules(input.modules),
    };
    this.fingerprint ??= (async () => {
      const templateDir = this.options.templateDir ?? MICROAPP_TEMPLATE_DIR;
      const texts = await Promise.all(templateFiles.map(name => readFile(join(templateDir, name), 'utf8')));
      return sha(
        canonicalJson({ templates: texts, lock: await readFile(join(templateDir, 'package-lock.json'), 'utf8') }),
      );
    })();
    const fixtureJson = JSON.stringify(generateAppFixtures(input, anchorMs), null, 2);
    const versionId = appVersionId(input, await this.fingerprint, sha(fixtureJson));
    const key = `${input.manifest.appId}/${versionId}`;
    let entry = this.active.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const created: CoalescedBuild = {
        controller,
        callers: 0,
        promise: undefined!,
      };
      created.promise = this.buildOnce(input, versionId, fixtureJson, {
        timeoutMs: buildOptions?.timeoutMs,
        signal: controller.signal,
      }).finally(() => {
        if (this.active.get(key) === created) this.active.delete(key);
      });
      created.promise.catch(() => {});
      this.active.set(key, created);
      entry = created;
    }
    entry.callers += 1;
    const callerSignal = buildOptions?.signal;
    let released = false;
    const releaseCaller = (aborted: boolean) => {
      if (released) return;
      released = true;
      entry.callers -= 1;
      if (aborted && entry.callers === 0) {
        if (this.active.get(key) === entry) this.active.delete(key);
        entry.controller.abort(callerSignal?.reason);
      }
    };
    if (!callerSignal) {
      try {
        return await entry.promise;
      } finally {
        releaseCaller(false);
      }
    }
    return await new Promise<AppArtifact>((resolve, reject) => {
      const cleanup = () => {
        callerSignal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        releaseCaller(true);
        reject(callerSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      };
      if (callerSignal.aborted) {
        onAbort();
        return;
      }
      callerSignal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        value => {
          cleanup();
          releaseCaller(false);
          resolve(value);
        },
        error => {
          cleanup();
          releaseCaller(false);
          reject(error);
        },
      );
    });
  }

  private async buildOnce(
    input: AppBuildPackage,
    versionId: string,
    fixtureJson: string,
    buildOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AppArtifact> {
    const expectedCheckIds = (input.verificationChecks ?? []).map(check => check.id);
    const needsVerification = Boolean(this.options.capturePreviews || this.options.remoteBuilderUrl);
    const ephemeral = this.options.ephemeralArtifacts === true;
    if (!ephemeral) {
      try {
        const cached = await this.read(input.manifest.appId, versionId);
        const cachedPaths = new Set(cached.files.map(file => file.path));
        if (
          cached.files.length === distFiles.length &&
          distFiles.every(path => cachedPaths.has(path)) &&
          (!needsVerification ||
            hasCompleteAppVerification(cached.verification, expectedCheckIds, {
              requireWalletUi: input.requireWalletUi,
            }))
        ) {
          return cached;
        }
      } catch (error) {
        if (!(error instanceof MicroAppBuildError) || error.code !== 'APP_ARTIFACT_NOT_FOUND') throw error;
      }
    }
    const root = ephemeral ? this.options.rootDir : join(this.options.rootDir, input.manifest.appId, versionId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (this.options.remoteBuilderUrl) {
      return this.buildRemotely(input, versionId, expectedCheckIds, root, buildOptions);
    }
    const layout = this.options.sandbox.resolveLotLayout(99, 'did:jwk:generic-app-builder');
    // Each build gets an isolated workspace instead of persistent worker persona state.
    const buildRoot = join(root, `build-${randomUUID()}`);
    const workDir = join(buildRoot, 'work');
    const isolated = {
      ...layout,
      lotRootDir: buildRoot,
      workDir,
      vaultDir: join(buildRoot, 'vault'),
    };
    try {
      await mkdir(join(workDir, 'src'), { recursive: true, mode: 0o700 });
      const dependencyDir =
        this.options.dependencyDir ?? fileURLToPath(new URL('../../../node_modules/', import.meta.url));
      const sourceFiles = await buildSourceFiles(input, {
        templateDir: this.options.templateDir,
        now: this.options.now,
        fixtureJson,
        alreadyNormalized: true,
      });
      for (const [path, content] of Object.entries(sourceFiles))
        await writeFile(join(workDir, path), content, { mode: 0o600 });
      const buildArgs = [process.execPath, '--max-old-space-size=512', 'build.mjs'];
      if (input.requiredWrites?.length) {
        await writeFile(join(workDir, 'required-writes.json'), JSON.stringify(input.requiredWrites), { mode: 0o600 });
        buildArgs.push('--check-planned-writes');
      }
      if (input.requireWalletUi) buildArgs.push('--check-wallet-ui');
      await symlink(dependencyDir, join(workDir, 'node_modules'), 'dir');
      const result = await this.options.sandbox.runLotCommand(isolated, buildArgs, {
        timeoutMs: 60_000,
        maxOutputBytes: 32_000,
        strictMaxOutput: true,
        extraReadOnlyPaths: [dependencyDir],
        signal: buildOptions?.signal,
      });
      if (result.exitCode !== 0)
        throw new MicroAppBuildError(
          `The generated app failed validation:\n${(result.stderr || result.stdout).slice(0, 12000)}`,
          'APP_BUILD_INVALID',
        );
      const files: AppArtifact['files'] = [];
      let total = 0;
      for (const name of distFiles) {
        const bytes = await readFile(join(workDir, 'dist', name));
        total += bytes.length;
        if (bytes.length > 8 * 1024 * 1024 || total > 20 * 1024 * 1024)
          throw new MicroAppBuildError('App artifacts exceed their size limit.', 'APP_ARTIFACT_TOO_LARGE');
        files.push({ path: name, sha256: sha(bytes), size: bytes.length, data: bytes.toString('base64') });
      }
      const digest = sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size }))));
      let previews: AppArtifact['previews'] = [];
      let verification: AppVerificationSummary;
      if (this.options.capturePreviews) {
        const report = await captureAppPreviewsWithReport(join(workDir, 'dist'), {
          requireWalletUi: input.requireWalletUi,
          ...(input.verificationChecks?.length ? { verificationChecks: input.verificationChecks } : {}),
        });
        const blocking = report.issues.filter(issue => issue.severity === 'error');
        const enforceRuntime = this.options.verifyRuntime !== false;
        verification = assertArtifactVerification(report.verification, expectedCheckIds, {
          requireWalletUi: input.requireWalletUi,
          allowSkipped: false,
          rejectFailedStatus: enforceRuntime,
          checkCompleteness: enforceRuntime,
          blockingIssues: enforceRuntime ? blocking : undefined,
          sourceLabel: 'Headless app',
        });
        previews = sanitizePreviewScreenshots(report.previews);
      } else {
        verification = {
          status: 'skipped',
          structuralPassed: false,
          requiredViews: [],
          requestedCheckIds: expectedCheckIds,
          executedCheckIds: [],
          passedCheckIds: [],
          failedChecks: [],
          timedOut: false,
        };
      }
      const artifact: AppArtifact = {
        appId: input.manifest.appId,
        versionId,
        digest,
        files,
        ...(previews.length ? { previews } : {}),
        verification,
      };
      if (!ephemeral) {
        await writeArtifactAtomically(root, artifact);
      }
      return artifact;
    } finally {
      await rm(buildRoot, { recursive: true, force: true });
    }
  }

  private async buildRemotely(
    input: AppBuildPackage,
    versionId: string,
    expectedCheckIds: readonly string[],
    root: string,
    buildOptions?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<AppArtifact> {
    const fetchFn = this.options.remoteBuilderFetch ?? fetch;
    const bodyStr = JSON.stringify(input);
    const totalBudgetMs = Math.max(5_000, buildOptions?.timeoutMs ?? this.options.remoteBuilderTimeoutMs ?? 210_000);
    const deadlineAt = Date.now() + totalBudgetMs;
    const retryDelayMs = Math.min(1_500, Math.floor(totalBudgetMs / 10));
    let res!: Response;
    for (let attempt = 1; attempt <= 2; attempt++) {
      buildOptions?.signal?.throwIfAborted();
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 500) {
        throw new MicroAppBuildError(
          'The remote app builder timed out before completing verification.',
          'APP_VERIFICATION_TIMEOUT',
          504,
        );
      }
      const perAttemptMs =
        attempt === 1 ? Math.min(Math.max(2_000, Math.floor(totalBudgetMs * 0.55)), remainingMs) : remainingMs;
      const attemptTimeout = AbortSignal.timeout(perAttemptMs);
      const attemptSignal = buildOptions?.signal
        ? AbortSignal.any([buildOptions.signal, attemptTimeout])
        : attemptTimeout;
      try {
        res = await fetchFn(this.options.remoteBuilderUrl!, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
          signal: attemptSignal,
        });
      } catch (error) {
        if (buildOptions?.signal?.aborted) throw error;
        const isTimeout = attemptTimeout.aborted || (error instanceof Error && error.name === 'TimeoutError');
        const transient = isTimeout || error instanceof TypeError;
        if (attempt === 1 && transient && deadlineAt - Date.now() > retryDelayMs + 2_000) {
          await new Promise(resolve => setTimeout(resolve, retryDelayMs));
          continue;
        }
        if (isTimeout) {
          throw new MicroAppBuildError(
            'The remote app builder did not answer in time.',
            'APP_VERIFICATION_TIMEOUT',
            504,
          );
        }
        throw new MicroAppBuildError('The remote app builder could not be reached.', 'APP_BUILDER_UNAVAILABLE', 503);
      }
      if (attempt === 1 && [500, 502, 503].includes(res.status) && deadlineAt - Date.now() > retryDelayMs + 2_000) {
        await res.body?.cancel().catch(() => {});
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        continue;
      }
      break;
    }
    const payload = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      code?: string;
      verification?: AppVerificationSummary;
      artifact?: AppArtifact;
    };
    const remoteVerification = sanitizeAppVerificationSummary(payload.verification);
    if (!res.ok || payload.ok === false || !payload.artifact) {
      if (res.status === 422 && payload.code) {
        throw new MicroAppBuildError(payload.error || 'App build failed.', payload.code, 422, remoteVerification);
      }
      if (res.status >= 500) {
        const code =
          typeof payload.code === 'string' && payload.code && payload.code !== 'APP_BUILD_INVALID'
            ? payload.code
            : res.status === 504
              ? 'APP_VERIFICATION_TIMEOUT'
              : 'APP_BUILDER_UNAVAILABLE';
        throw new MicroAppBuildError(
          payload.error || `Remote app builder unavailable (${res.status}).`,
          code,
          res.status,
          remoteVerification,
        );
      }
      throw new MicroAppBuildError(
        payload.error || `Remote app builder failed (${res.status}).`,
        payload.code || 'APP_BUILD_INVALID',
        res.status >= 400 && res.status < 500 ? res.status : 502,
        remoteVerification,
      );
    }
    const artifact = payload.artifact;
    const storedPaths = new Set((artifact.files ?? []).map(f => (isRecord(f) ? f.path : undefined)));
    if (
      artifact.appId !== input.manifest.appId ||
      artifact.versionId !== versionId ||
      !Array.isArray(artifact.files) ||
      artifact.files.length !== distFiles.length ||
      !distFiles.every(path => storedPaths.has(path))
    ) {
      throw new MicroAppBuildError(
        'Remote builder returned an invalid or mismatched artifact.',
        'APP_ARTIFACT_CORRUPT',
        502,
      );
    }
    let remoteTotal = 0;
    for (const file of artifact.files) {
      if (!isRecord(file) || typeof file.data !== 'string' || typeof file.path !== 'string') {
        throw new MicroAppBuildError(
          'Remote builder artifact failed integrity validation.',
          'APP_ARTIFACT_CORRUPT',
          502,
        );
      }
      const bytes = Buffer.from(file.data, 'base64');
      remoteTotal += bytes.length;
      if (
        bytes.length > 8 * 1024 * 1024 ||
        remoteTotal > 20 * 1024 * 1024 ||
        bytes.length !== file.size ||
        sha(bytes) !== file.sha256
      ) {
        throw new MicroAppBuildError(
          'Remote builder artifact failed integrity validation.',
          'APP_ARTIFACT_CORRUPT',
          502,
        );
      }
    }
    if (
      sha(canonicalJson(artifact.files.map(({ path, sha256, size }) => ({ path, sha256, size })))) !== artifact.digest
    ) {
      throw new MicroAppBuildError('Remote builder artifact digest mismatch.', 'APP_ARTIFACT_CORRUPT', 502);
    }
    const sanitizedPreviews = sanitizePreviewScreenshots(artifact.previews);
    const artifactVerification = assertArtifactVerification(artifact.verification, expectedCheckIds, {
      requireWalletUi: input.requireWalletUi,
      allowSkipped: false,
      rejectFailedStatus: true,
      sourceLabel: 'Remote app',
    });
    const validatedArtifact: AppArtifact = {
      appId: artifact.appId,
      versionId: artifact.versionId,
      digest: artifact.digest,
      files: artifact.files,
      ...(sanitizedPreviews.length ? { previews: sanitizedPreviews } : {}),
      verification: artifactVerification,
    };
    await writeArtifactAtomically(root, validatedArtifact);
    return validatedArtifact;
  }

  async read(appId: string, versionId: string): Promise<AppArtifact> {
    if (!identifier(appId) || !/^v-[a-f0-9]{40}$/.test(versionId))
      throw new MicroAppBuildError('App artifact not found.', 'APP_ARTIFACT_NOT_FOUND', 404);
    let artifact: AppArtifact;
    try {
      artifact = JSON.parse(await readFile(join(this.options.rootDir, appId, versionId, 'artifact.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new MicroAppBuildError('App artifact not found.', 'APP_ARTIFACT_NOT_FOUND', 404);
      throw error;
    }
    if (
      !isRecord(artifact) ||
      !Array.isArray(artifact.files) ||
      artifact.appId !== appId ||
      artifact.versionId !== versionId
    )
      throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    const storedPaths = new Set(artifact.files.map(file => (isRecord(file) ? file.path : undefined)));
    const expectedFiles = acceptedStoredDistLayouts.find(
      layout =>
        artifact.files.length === layout.length &&
        storedPaths.size === layout.length &&
        layout.every(path => storedPaths.has(path)),
    );
    if (!expectedFiles)
      throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    for (const file of artifact.files) {
      if (!isRecord(file) || typeof file.data !== 'string' || typeof file.path !== 'string')
        throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
      const bytes = Buffer.from(file.data, 'base64');
      if (!expectedFiles.includes(file.path) || bytes.length !== file.size || sha(bytes) !== file.sha256)
        throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    }
    if (
      sha(canonicalJson(artifact.files.map(({ path, sha256, size }) => ({ path, sha256, size })))) !== artifact.digest
    )
      throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    if (artifact.previews !== undefined) {
      const sanitizedPreviews = sanitizePreviewScreenshots(artifact.previews);
      if (sanitizedPreviews.length) artifact.previews = sanitizedPreviews;
      else delete artifact.previews;
    }
    if (artifact.verification !== undefined) {
      const sanitizedVerification = sanitizeAppVerificationSummary(artifact.verification);
      if (sanitizedVerification) artifact.verification = sanitizedVerification;
      else delete artifact.verification;
    }
    return artifact;
  }

  async deleteApp(appId: string): Promise<void> {
    if (!identifier(appId)) throw new MicroAppBuildError('Invalid app ID.', 'INVALID_APP_ID', 400);
    await rm(join(this.options.rootDir, appId), { recursive: true, force: true });
  }
}
