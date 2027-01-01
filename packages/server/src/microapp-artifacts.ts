import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MICROAPP_TEMPLATE_DIR } from '@briand/microapp-runtime';
import {
  MAX_APP_BUILD_BYTES,
  hasCompleteAppVerification,
  sanitizeAppPreviewScreenshots,
  sanitizeAppVerificationSummary,
  type AppArtifact,
  type AppBuildPackage,
  type AppPreviewScreenshot,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import { stripModuleAgentGuidance } from '@briand/shared/module-directory';
import { appPathParent, type PersonalAppManifest } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { generateAppFixtures, resolveFixtureDateAnchor } from './microapp-fixtures.js';
import {
  captureAppPreviewsWithReport,
  formatRuntimeIssuesForRepair,
  type AppPreviewCaptureReport,
  type AppRuntimeIssue,
} from './microapps/screenshots/index.js';
import { appIdPattern, versionIdPattern } from './microapps/validation.js';
import { coalesceAbortable, type CoalescedEntry } from './app-data-sources.js';
import {
  WorkerSandboxSecurityError,
  assertDirInsideNoFollow,
  executeHardenedSandbox,
  executeSandboxedCommand,
  readRegularFileInsideDirNoFollow,
  type SandboxExecutionResult,
} from './worker-sandbox.js';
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
  'manifest.json',
  'modules.json',
  'fixtures.json',
  'styles.css',
  'icon.svg',
];
const distFiles = [...publicAssets, 'sw.js', '_headers'];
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
  'src/record-normalize.ts',
  'src/bootstrap.ts',
  'src/sw.ts',
];

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const appVersionId = (input: AppBuildPackage, runtimeFingerprint: string, fixtureDigest: string) =>
  `v-${sha(canonicalJson({ input, runtimeFingerprint, fixtureDigest })).slice(0, 40)}`;

export const MAX_ARTIFACT_FILE_BYTES = 12 * 1024 * 1024;
export const MAX_ARTIFACT_TOTAL_BYTES = 16 * 1024 * 1024 - 16 * 1024;

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function artifactTooLargeError(
  measuredBytes: number,
  oversizedFile?: { path: string; size: number },
): MicroAppBuildError {
  const parts: string[] = [];
  if (oversizedFile) {
    parts.push(
      `Built asset ${oversizedFile.path} is ${formatMiB(oversizedFile.size)} (${oversizedFile.size.toLocaleString('en-US')} bytes, max ${formatMiB(MAX_ARTIFACT_FILE_BYTES)} per file)`,
    );
  }
  if (measuredBytes > MAX_ARTIFACT_TOTAL_BYTES) {
    parts.push(
      `built app artifact is ${formatMiB(measuredBytes)} (${measuredBytes.toLocaleString('en-US')} bytes), exceeding the 16 MiB hosting limit (${formatMiB(MAX_ARTIFACT_TOTAL_BYTES)} max before hosting headers)`,
    );
  }
  const reason = parts.join(', and the ');
  return new MicroAppBuildError(
    `${reason[0]!.toUpperCase()}${reason.slice(1)}. Reduce the number of writable modules or simplify the app and try again.`,
    'APP_ARTIFACT_TOO_LARGE',
  );
}

function verifyArtifactIntegrity(
  raw: unknown,
  expected: { appId: string; versionId: string; status: number; label: string; checkSizeLimits?: boolean },
): AppArtifact {
  const fail = (message = `${expected.label} failed integrity validation.`): never => {
    throw new MicroAppBuildError(message, 'APP_ARTIFACT_CORRUPT', expected.status);
  };
  if (
    !isRecord(raw) ||
    !Array.isArray(raw.files) ||
    raw.appId !== expected.appId ||
    raw.versionId !== expected.versionId
  ) {
    fail(`${expected.label} is invalid or mismatched.`);
  }
  const artifact = raw as unknown as AppArtifact;
  const storedPaths = new Set(artifact.files.map(file => (isRecord(file) ? file.path : undefined)));
  if (
    artifact.files.length !== distFiles.length ||
    storedPaths.size !== distFiles.length ||
    !distFiles.every(path => storedPaths.has(path))
  ) {
    fail();
  }
  let totalBytes = 0;
  let oversizedFile: { path: string; size: number } | undefined;
  for (const file of artifact.files) {
    if (!isRecord(file) || typeof file.data !== 'string' || typeof file.path !== 'string') fail();
    const bytes = Buffer.from(file.data, 'base64');
    totalBytes += bytes.length;
    if (bytes.length !== file.size || sha(bytes) !== file.sha256) {
      fail();
    }
    if (expected.checkSizeLimits && !oversizedFile && bytes.length > MAX_ARTIFACT_FILE_BYTES) {
      oversizedFile = { path: file.path, size: bytes.length };
    }
  }
  if (
    sha(canonicalJson(artifact.files.map(({ path, sha256, size }) => ({ path, sha256, size })))) !== artifact.digest
  ) {
    fail(`${expected.label} digest mismatch.`);
  }
  if (expected.checkSizeLimits && (oversizedFile || totalBytes > MAX_ARTIFACT_TOTAL_BYTES)) {
    throw artifactTooLargeError(totalBytes, oversizedFile);
  }
  return artifact;
}

interface SourceExportInput {
  manifest: PersonalAppManifest;
  modules: AppBuildPackage['modules'];
  source: { tsx: string; css: string };
  fixtureDate?: string;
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
  if (options.rejectFailedStatus && verification.status === 'failed') {
    throw new MicroAppBuildError(`${label} verification failed.`, 'APP_RUNTIME_INVALID', 422, verification);
  }
  const shouldCheckCompleteness =
    options.checkCompleteness !== false && (verification.status === 'verified' || options.rejectFailedStatus === true);
  if (
    shouldCheckCompleteness &&
    !hasCompleteAppVerification(verification, { requireWalletUi: options.requireWalletUi })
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
  private readonly active = new Map<string, CoalescedEntry<AppArtifact>>();
  private fingerprint?: Promise<string>;
  constructor(
    private readonly options: {
      rootDir: string;
      activeChildrenSink?: Set<ChildProcess>;
      templateDir?: string;
      dependencyDir?: string;
      remoteBuilderUrl?: string;
      remoteBuilderFetch?: typeof fetch;
      /** Total outer deadline for remote builder attempts (defaults to 210s so retries stay under the 240s coordinator timeout). */
      remoteBuilderTimeoutMs?: number;
      capturePreviews?: boolean;
      /** Capture static desktop/mobile JPEG screenshots alongside Playwright verification (confidential mode). */
      capturePreviewImages?: boolean;
      /** Optional clock override for deterministic fixtureDate tests. */
      now?: () => number;
      /** When true (used by the stateless remote builder), do not retain completed artifact copies on disk. */
      ephemeralArtifacts?: boolean;
      /** Optional hardened sandbox executor override for deterministic unit tests. */
      sandboxExecutor?: typeof executeHardenedSandbox;
    },
  ) {}

  async build(
    input: AppBuildPackage,
    buildOptions?: { signal?: AbortSignal; timeoutMs?: number; cacheVersionId?: string; expectedDigest?: string },
  ): Promise<AppArtifact> {
    buildOptions?.signal?.throwIfAborted();
    if (
      !isRecord(input) ||
      !isRecord(input.manifest) ||
      !appIdPattern.test(input.manifest.appId) ||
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
    const { fixtureDate: pinnedFixtureDate, anchorMs } = resolveFixtureDateAnchor(
      input.fixtureDate,
      (this.options.now ?? Date.now)(),
    );
    input = {
      ...input,
      fixtureDate: pinnedFixtureDate,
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
    let versionId = appVersionId(input, await this.fingerprint, sha(fixtureJson));
    if (buildOptions?.cacheVersionId) {
      if (!versionIdPattern.test(buildOptions.cacheVersionId)) {
        throw new MicroAppBuildError('Invalid app version id.', 'INVALID_APP_VERSION', 400);
      }
      versionId = buildOptions.cacheVersionId;
    }
    return coalesceAbortable(
      this.active,
      `${input.manifest.appId}/${versionId}`,
      signal =>
        this.buildOnce(input, versionId, fixtureJson, {
          timeoutMs: buildOptions?.timeoutMs,
          expectedDigest: buildOptions?.expectedDigest,
          signal,
        }),
      buildOptions?.signal,
    );
  }

  private async buildOnce(
    input: AppBuildPackage,
    versionId: string,
    fixtureJson: string,
    buildOptions?: { signal?: AbortSignal; timeoutMs?: number; expectedDigest?: string },
  ): Promise<AppArtifact> {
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
            hasCompleteAppVerification(cached.verification, {
              requireWalletUi: input.requireWalletUi,
            })) &&
          (!this.options.capturePreviewImages ||
            (Boolean(cached.previews?.some(p => p.viewport === 'desktop')) &&
              Boolean(cached.previews?.some(p => p.viewport === 'mobile'))))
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
      return this.buildRemotely(input, versionId, root, buildOptions);
    }
    // Each build gets an isolated workspace instead of persistent worker persona state.
    const buildRoot = join(root, `build-${randomUUID()}`);
    const workDir = join(buildRoot, 'work');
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
      const requireStrong = process.env.BRIAND_REQUIRE_STRONG_SANDBOX === '1';
      await symlink(requireStrong ? '/deps/node_modules' : dependencyDir, join(workDir, 'node_modules'), 'dir');
      const buildOpts = {
        timeoutMs: 60_000,
        maxOutputBytes: 32_000,
        strictMaxOutput: true,
        activeChildrenSink: this.options.activeChildrenSink,
        signal: buildOptions?.signal,
      };
      const sandboxExecutor = this.options.sandboxExecutor ?? executeHardenedSandbox;
      let result: SandboxExecutionResult;
      try {
        result =
          requireStrong || this.options.sandboxExecutor
            ? await sandboxExecutor(workDir, buildArgs, {
                ...buildOpts,
                profile: 'build_mjs',
                requireStrongIsolation: true,
                memoryLimitMb: 1536,
                maxPids: 128,
                maxOpenFiles: 512,
                roBinds: [{ source: dependencyDir, destination: '/deps/node_modules' }],
              })
            : await executeSandboxedCommand(workDir, buildArgs, buildOpts);
      } catch (error) {
        if (buildOptions?.signal?.aborted) throw error;
        if (error instanceof WorkerSandboxSecurityError && error.code === 'SANDBOX_TIMEOUT') {
          throw new MicroAppBuildError('Sandboxed app build timed out.', 'APP_VERIFICATION_TIMEOUT', 504);
        }
        if (error instanceof WorkerSandboxSecurityError) {
          throw new MicroAppBuildError(
            'Sandboxed app builder is temporarily unavailable.',
            'APP_BUILDER_UNAVAILABLE',
            503,
          );
        }
        throw error;
      }
      if (result.exitCode === 128) {
        throw new MicroAppBuildError('Sandboxed app builder failed to start.', 'APP_BUILDER_UNAVAILABLE', 503);
      }
      if (result.exitCode !== 0)
        throw new MicroAppBuildError(
          `The generated app failed validation:\n${(result.stderr || result.stdout).slice(0, 12000)}`,
          'APP_BUILD_INVALID',
        );
      const rawFiles: Array<{ path: string; bytes: Buffer }> = [];
      let total = 0;
      for (const name of distFiles) {
        let bytes: Buffer;
        try {
          bytes = await readRegularFileInsideDirNoFollow(
            workDir,
            ['dist', ...name.split('/').filter(Boolean)],
            MAX_ARTIFACT_FILE_BYTES,
          );
        } catch (err) {
          if (err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_OUTPUT_OVERFLOW') {
            throw artifactTooLargeError(total + MAX_ARTIFACT_FILE_BYTES + 1, {
              path: name,
              size: MAX_ARTIFACT_FILE_BYTES + 1,
            });
          }
          throw err;
        }
        total += bytes.length;
        if (total > MAX_ARTIFACT_TOTAL_BYTES) {
          throw artifactTooLargeError(total);
        }
        rawFiles.push({ path: name, bytes });
      }
      const files: AppArtifact['files'] = rawFiles.map(({ path, bytes }) => ({
        path,
        sha256: sha(bytes),
        size: bytes.length,
        data: bytes.toString('base64'),
      }));
      const digest = sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size }))));
      if (buildOptions?.expectedDigest && digest !== buildOptions.expectedDigest) {
        throw new MicroAppBuildError(
          'This app version was built with an older runtime template and needs to be rebuilt.',
          'APP_ARTIFACT_MISMATCH',
          409,
        );
      }
      let verification: AppVerificationSummary;
      let previews: AppPreviewScreenshot[] | undefined;
      if (this.options.capturePreviews) {
        await assertDirInsideNoFollow(workDir, ['dist']);
        let report: AppPreviewCaptureReport;
        if (requireStrong) {
          const packagesDir = fileURLToPath(new URL('../../', import.meta.url));
          try {
            const shotRes = await sandboxExecutor(
              workDir,
              [
                process.execPath,
                '--import',
                '/deps/node_modules/tsx/dist/loader.mjs',
                '/deps/packages/server/src/microapps/screenshots/sandbox-runner.mjs',
                '/work/dist',
                '/work/screenshot-report.json',
                input.requireWalletUi ? '1' : '0',
              ],
              {
                profile: 'screenshot',
                requireStrongIsolation: true,
                timeoutMs: 90_000,
                maxOutputBytes: 32_000,
                memoryLimitMb: 1536,
                maxPids: 256,
                maxOpenFiles: 2048,
                roBinds: [
                  { source: dependencyDir, destination: '/deps/node_modules' },
                  { source: packagesDir, destination: '/deps/packages' },
                ],
                signal: buildOptions?.signal,
              },
            );
            if (shotRes.exitCode !== 0) {
              throw new MicroAppBuildError(
                'Sandboxed app screenshot verification failed to complete.',
                'APP_VERIFIER_UNAVAILABLE',
                503,
              );
            }
            const reportBytes = await readRegularFileInsideDirNoFollow(
              workDir,
              ['screenshot-report.json'],
              6 * 1024 * 1024,
            );
            const parsed = JSON.parse(reportBytes.toString('utf8')) as unknown;
            if (!isRecord(parsed) || !Array.isArray(parsed.issues)) {
              throw new MicroAppBuildError(
                'Sandboxed app screenshot verification returned an invalid report.',
                'APP_VERIFIER_UNAVAILABLE',
                503,
              );
            }
            report = parsed as unknown as AppPreviewCaptureReport;
          } catch (error) {
            if (buildOptions?.signal?.aborted) throw error;
            if (error instanceof MicroAppBuildError) throw error;
            if (error instanceof WorkerSandboxSecurityError && error.code === 'SANDBOX_TIMEOUT') {
              throw new MicroAppBuildError(
                'Sandboxed app screenshot verification timed out.',
                'APP_VERIFICATION_TIMEOUT',
                504,
              );
            }
            throw new MicroAppBuildError(
              'Sandboxed app screenshot verification failed to complete.',
              'APP_VERIFIER_UNAVAILABLE',
              503,
            );
          }
        } else {
          report = await captureAppPreviewsWithReport(join(workDir, 'dist'), {
            requireWalletUi: input.requireWalletUi,
            includeScreenshots: Boolean(this.options.capturePreviewImages),
          });
        }
        const blocking = report.issues.filter(issue => issue.severity === 'error');
        verification = assertArtifactVerification(report.verification, {
          requireWalletUi: input.requireWalletUi,
          allowSkipped: false,
          rejectFailedStatus: true,
          checkCompleteness: true,
          blockingIssues: blocking,
          sourceLabel: 'Headless app',
        });
        previews = sanitizeAppPreviewScreenshots(report.previews);
      } else {
        verification = {
          status: 'skipped',
          structuralPassed: false,
          requiredViews: [],
          timedOut: false,
        };
      }
      const artifact: AppArtifact = {
        appId: input.manifest.appId,
        versionId,
        digest,
        files,
        verification,
        ...(previews?.length ? { previews } : {}),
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
    root: string,
    buildOptions?: { signal?: AbortSignal; timeoutMs?: number; expectedDigest?: string },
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
    const artifact = verifyArtifactIntegrity(payload.artifact, {
      appId: input.manifest.appId,
      versionId,
      status: 502,
      label: 'Remote builder artifact',
      checkSizeLimits: true,
    });
    const artifactVerification = assertArtifactVerification(artifact.verification, {
      requireWalletUi: input.requireWalletUi,
      allowSkipped: false,
      rejectFailedStatus: true,
      sourceLabel: 'Remote app',
    });
    const validatedPreviews = sanitizeAppPreviewScreenshots(artifact.previews);
    const validatedArtifact: AppArtifact = {
      appId: artifact.appId,
      versionId: artifact.versionId,
      digest: artifact.digest,
      files: artifact.files,
      verification: artifactVerification,
      ...(validatedPreviews?.length ? { previews: validatedPreviews } : {}),
    };
    if (buildOptions?.expectedDigest && validatedArtifact.digest !== buildOptions.expectedDigest) {
      throw new MicroAppBuildError(
        'This app version was built with an older runtime template and needs to be rebuilt.',
        'APP_ARTIFACT_MISMATCH',
        409,
      );
    }
    await writeArtifactAtomically(root, validatedArtifact);
    return validatedArtifact;
  }

  async read(appId: string, versionId: string): Promise<AppArtifact> {
    if (!appIdPattern.test(appId) || !versionIdPattern.test(versionId))
      throw new MicroAppBuildError('App artifact not found.', 'APP_ARTIFACT_NOT_FOUND', 404);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(this.options.rootDir, appId, versionId, 'artifact.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new MicroAppBuildError('App artifact not found.', 'APP_ARTIFACT_NOT_FOUND', 404);
      throw error;
    }
    const artifact = verifyArtifactIntegrity(raw, {
      appId,
      versionId,
      status: 500,
      label: 'Stored app artifact',
    });
    if (artifact.verification !== undefined) {
      const sanitizedVerification = sanitizeAppVerificationSummary(artifact.verification);
      if (sanitizedVerification) artifact.verification = sanitizedVerification;
      else delete artifact.verification;
    }
    if (artifact.previews !== undefined) {
      const sanitizedPreviews = sanitizeAppPreviewScreenshots(artifact.previews);
      if (sanitizedPreviews) artifact.previews = sanitizedPreviews;
      else delete artifact.previews;
    }
    return artifact;
  }

  async deleteApp(appId: string): Promise<void> {
    if (!appIdPattern.test(appId)) throw new MicroAppBuildError('Invalid app ID.', 'INVALID_APP_ID', 400);
    await rm(join(this.options.rootDir, appId), { recursive: true, force: true });
  }
}
