import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, symlink, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { MAX_APP_BUILD_BYTES, sanitizeAppVerificationChecks, type AppArtifact, type AppBuildPackage } from '@briand/shared/app-artifacts';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { MICROAPP_TEMPLATE_DIR } from '@briand/microapp-runtime';
import { WorkerSandboxManager } from './worker-sandbox.js';
import { captureAppPreviewsWithReport, formatRuntimeIssuesForRepair, sanitizePreviewScreenshots } from './microapp-screenshots.js';

export class MicroAppBuildError extends Error {
  constructor(message: string, readonly code: string, readonly status = 422) { super(message); }
}
const publicAssets = ['index.html', 'host.js', 'app.js', 'validator.js', 'manifest.json', 'modules.json', 'fixtures.json', 'styles.css', 'icon.svg', 'icon-192.png'];
const distFiles = [...publicAssets, 'sw.js', '_headers'];
const legacyAppDistFiles = ['index.html', 'host.js', 'app.js', 'validator.js', 'manifest.json', 'modules.json', 'fixtures.json', 'styles.css', 'sw.js', '_headers'];
const legacySwPublicAssets = ['index.html', 'host.js', 'frame.js', 'worker.js', 'validator.js', 'manifest.json', 'modules.json', 'fixtures.json', 'styles.css'];
const legacySwDistFiles = [...legacySwPublicAssets, 'sw.js', '_headers'];
const legacyDistFiles = [...legacySwPublicAssets, '_headers'];
const templateFiles = ['build.mjs', 'build-host.mjs', 'app-branding.mjs', 'serve.mjs', 'src/assets.d.ts', 'src/bridge.ts', 'src/app-entry.tsx', 'src/host.ts', 'src/preview-records.ts', 'src/record-normalize.ts', 'src/bootstrap.ts', 'src/sw.ts', 'src/validator.ts'];
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const identifier = (value: string) => /^[a-z0-9][a-z0-9-]{8,79}$/.test(value);
export const appVersionId = (input: AppBuildPackage, runtimeFingerprint: string, fixtureDigest: string) => `v-${sha(canonicalJson({ input, runtimeFingerprint, fixtureDigest })).slice(0, 40)}`;

// Only schemas and examples shipped with the application enter this validator.
// Private imports may contain personal examples and untrusted validation rules.
const catalogByModule = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle]));
const exampleEngines = new WeakMap<object, Map<boolean, Ajv | Ajv2020>>();
const SAMPLE_DEMO_LOCATIONS = [
  'Downtown Arts District, 200 E Flagler St, Miami, FL',
  'Waterfront Pavilion, 1901 Convention Center Dr, Miami Beach, FL',
  'Wynwood Walls Plaza, 2516 NW 2nd Ave, Miami, FL',
] as const;

function shiftIsoCalendarString(value: string, dayOffset: number): string | undefined {
  if (dayOffset === 0) return value;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const dt = new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]) + dayOffset));
    if (Number.isNaN(dt.getTime())) return undefined;
    return dt.toISOString().slice(0, 10);
  }
  const dateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(.*)$/.exec(value);
  if (dateTime) {
    const dt = new Date(Date.UTC(
      Number(dateTime[1]),
      Number(dateTime[2]) - 1,
      Number(dateTime[3]) + dayOffset,
      (Number(dateTime[4]) + dayOffset * 2) % 24,
      Number(dateTime[5]),
      Number(dateTime[6]),
    ));
    if (Number.isNaN(dt.getTime())) return undefined;
    return `${dt.toISOString().slice(0, 19)}${dateTime[7] || 'Z'}`;
  }
  return undefined;
}

function exampleRows(module: AppBuildPackage['modules'][number], schemaUri?: string): Record<string, unknown>[] | undefined {
  if (module.source !== 'catalog' || !schemaUri) return;
  const bundle = catalogByModule.get(module.definition.module);
  const schema = bundle?.schemas[schemaUri];
  if (!bundle || !isRecord(schema) || !Array.isArray(schema.examples) || !schema.examples.length ||
    canonicalJson(schema) !== canonicalJson(module.schemas[schemaUri])) return;
  const engines = exampleEngines.get(bundle) ?? new Map<boolean, Ajv | Ajv2020>();
  const modern = schema.$schema?.includes('2020-12') === true;
  let engine = engines.get(modern);
  if (!engine) {
    engine = modern ? new Ajv2020({ strict: false }) : new Ajv({ strict: false });
    addFormats(engine);
    for (const [id, entry] of Object.entries(bundle.schemas)) engine.addSchema(entry, id);
    engines.set(modern, engine);
    exampleEngines.set(bundle, engines);
  }
  const validate = engine.getSchema(schemaUri)!;
  const examples = schema.examples.filter(value => isRecord(value) && validate(value));
  if (!examples.length) return;
  return Array.from({ length: 3 }, (_, i) => {
    const example = examples[i % examples.length];
    let row = structuredClone(example);
    // Several views group by state. Validate each variation against the full
    // authored schema, including conditional branches and nested references.
    for (const key of ['status', 'state']) {
      const values = schema.properties?.[key]?.enum;
      if (Array.isArray(values) && values.length) {
        const variant = { ...row, [key]: values[i % values.length] };
        if (validate(variant)) row = variant;
      }
    }
    const variant = structuredClone(row);
    const label = ['title', 'name', 'headline', 'label'].find(key => typeof variant[key] === 'string');
    if (label && i > 0) variant[label] += ' ' + (i + 1);
    if (typeof variant.symbol === 'string') variant.symbol = `DEMO${i + 1}`;
    if (isRecord(variant.instrument) && typeof variant.instrument.symbol === 'string') variant.instrument.symbol = `DEMO${i + 1}`;
    // Stagger dates, venues, and coordinates across demo items so calendars, schedules, and maps show realistic spread.
    if (i > 0) {
      for (const [key, value] of Object.entries(variant)) {
        if (typeof value === 'string') {
          if (/^(?:starts|ends|due|occurred|scheduled|published|start|end|date)/i.test(key) || /(?:At|On|Date)$/.test(key)) {
            const shifted = shiftIsoCalendarString(value, i);
            if (shifted) variant[key] = shifted;
          } else if (/^(?:location|venue|placeName)$/i.test(key)) {
            variant[key] = SAMPLE_DEMO_LOCATIONS[i % SAMPLE_DEMO_LOCATIONS.length];
          }
        } else if (
          key === 'coordinates' &&
          isRecord(value) &&
          typeof value.latitude === 'number' &&
          typeof value.longitude === 'number'
        ) {
          variant[key] = {
            ...value,
            latitude: Math.round(Math.max(-90, Math.min(90, value.latitude + i * 0.014)) * 1_000_000) / 1_000_000,
            longitude: Math.round(Math.max(-180, Math.min(180, value.longitude + i * 0.018)) * 1_000_000) / 1_000_000,
          };
        }
      }
    }
    if (validate(variant)) return variant;
    // If staggered date/location fields broke a strict rule, still preserve distinct titles/symbols.
    const fallback = structuredClone(row);
    if (label && i > 0) fallback[label] += ' ' + (i + 1);
    if (typeof fallback.symbol === 'string') fallback.symbol = `DEMO${i + 1}`;
    if (isRecord(fallback.instrument) && typeof fallback.instrument.symbol === 'string') fallback.instrument.symbol = `DEMO${i + 1}`;
    return validate(fallback) ? fallback : row;
  });
}

function fixtureValue(schema: any, field = 'value', depth = 0, rowIndex = 0): unknown {
  if (!schema || depth > 8) return null;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[rowIndex % schema.enum.length];
  if (schema.anyOf || schema.oneOf) return fixtureValue((schema.anyOf ?? schema.oneOf)[0], field, depth + 1, rowIndex);
  if (schema.type === 'object' || schema.properties) return Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([key]) => (schema.required ?? []).includes(key) || !/password|secret|license|passport|number|address/i.test(key)).slice(0, 16).map(([key, value]) => [key, fixtureValue(value, key, depth + 1, rowIndex)]));
  if (schema.type === 'array') return [fixtureValue(schema.items, field, depth + 1, rowIndex)];
  if (schema.type === 'boolean') return rowIndex % 2 === 1;
  if (schema.type === 'number' || schema.type === 'integer') {
    const base = Math.max(schema.minimum ?? 0, 3);
    const candidate = base + rowIndex * 2;
    return typeof schema.maximum === 'number' ? Math.min(candidate, schema.maximum) : candidate;
  }
  if (schema.format === 'date' || /date$/i.test(field)) return shiftIsoCalendarString('2026-06-10', rowIndex) ?? '2026-06-10';
  if (schema.format === 'date-time') return shiftIsoCalendarString('2026-06-10T10:00:00Z', rowIndex) ?? '2026-06-10T10:00:00Z';
  if (schema.format === 'email') return `sample${rowIndex + 1}@example.com`;
  if (schema.format === 'uri' || /url|website/i.test(field)) return `https://example.com/item-${rowIndex + 1}`;
  if (/symbol|ticker/i.test(field)) return `DEMO${rowIndex + 1}`;
  if (/currency|country/i.test(field)) return field.toLowerCase().includes('country') ? 'US' : 'USD';
  if (/location|venue/i.test(field)) return SAMPLE_DEMO_LOCATIONS[rowIndex % SAMPLE_DEMO_LOCATIONS.length].slice(0, Math.max(1, schema.maxLength ?? 100));
  const value = `Sample ${field} ${rowIndex + 1}`;
  return value.slice(0, Math.max(1, schema.maxLength ?? 100));
}
function fixtures(input: AppBuildPackage): Record<string, unknown[]> {
  const selected = input.modules.flatMap(module => module.paths
    .filter(path => input.manifest.bindings.some(binding => binding.module === module.definition.module && binding.paths.includes(path.path)))
    .map(path => ({ module, path, key: `${module.definition.module}#${path.path}` })));
  const byKey = new Map(selected.map(item => [item.key, item]));
  // Follow actual records across module references. A structural alias can
  // point to a nested record with a different name and a longer context ID.
  function lineage(key: string): string[] {
    const parts: string[] = [];
    const seen = new Set<string>();
    let item = byKey.get(key);
    while (item && !seen.has(item.key)) {
      seen.add(item.key);
      parts.unshift('demo-' + sha(item.key).slice(0, 16));
      if (!item.path.parentPath) return parts;
      item = byKey.get(`${item.path.parentModule ?? item.module.definition.module}#${item.path.parentPath}`);
    }
    return [];
  }
  return Object.fromEntries(selected.map(({module, path, key}) => {
    const parentsAndSelf = lineage(key);
    if (!parentsAndSelf.length) return [key, []];
    const schema = path.schemaUri ? module.schemas[path.schemaUri] : undefined;
    const examples = exampleRows(module, path.schemaUri);
    return [key, Array.from({ length: 3 }, (_, i) => {
      const parts = parentsAndSelf.map(prefix => `${prefix}-${i + 1}`);
      const synthetic = examples ? undefined : fixtureValue(schema, 'value', 0, i);
      return { id: parts.at(-1), contextId: parts.join('/'), ...(parts.length > 1 ? { parentContextId: parts.slice(0,-1).join('/') } : {}),
        data: examples?.[i] ?? (isRecord(synthetic) ? { ...synthetic, ...('symbol' in synthetic ? { symbol: `DEMO${i + 1}` } : {}), ...('title' in synthetic ? { title: `Sample item ${i + 1}` } : {}) } : {}),
        dataCid: 'demo', createdAt: shiftIsoCalendarString('2026-06-10T10:00:00Z', i) ?? '2026-06-10T10:00:00Z', updatedAt: shiftIsoCalendarString('2026-06-10T10:00:00Z', i) ?? '2026-06-10T10:00:00Z' };
    })];
  }));
}

/** Only maintained build scripts execute, inside the existing air-gapped
 * per-account sandbox. The model supplies bounded TSX and CSS, never commands. */
function stripModuleAgentGuidance<T extends { metadata?: unknown }>(definition: T): T {
  if (!isRecord(definition.metadata) || !Object.hasOwn(definition.metadata, 'agentGuidance')) {
    return definition;
  }
  const { agentGuidance: _agentGuidance, ...restMetadata } = definition.metadata;
  const { metadata: _metadata, ...restDefinition } = definition;
  return (Object.keys(restMetadata).length > 0
    ? { ...restDefinition, metadata: restMetadata }
    : restDefinition) as T;
}

export class MicroAppArtifactStore {
  private readonly active = new Map<string, Promise<AppArtifact>>();
  private fingerprint?: Promise<string>;
  constructor(private readonly options: {
    rootDir: string;
    sandbox: WorkerSandboxManager;
    templateDir?: string;
    dependencyDir?: string;
    remoteBuilderUrl?: string;
    remoteBuilderFetch?: typeof fetch;
    capturePreviews?: boolean;
    /** When capturePreviews is enabled, reject builds that fail headless runtime checks (default: true). */
    verifyRuntime?: boolean;
  }) {}
  async build(input: AppBuildPackage): Promise<AppArtifact> {
    if (!isRecord(input) || !isRecord(input.manifest) || !identifier(input.manifest.appId) || input.manifest.runtimeVersion !== 1 || !Array.isArray(input.modules) || !input.modules.length || !isRecord(input.source) || typeof input.source.tsx !== 'string' || input.source.tsx.length > 128_000 || typeof input.source.css !== 'string' || input.source.css.length > 60_000 || Buffer.byteLength(JSON.stringify(input)) > MAX_APP_BUILD_BYTES) throw new MicroAppBuildError('Invalid or oversized app source package.', 'INVALID_APP_PACKAGE');
    const unsafeCss = /expression\s*\(|(?<![\w-])behavior\s*:|url\s*\(\s*["']?\s*javascript:/i.exec(input.source.css);
    if (unsafeCss) throw new MicroAppBuildError(`App styles cannot use ${unsafeCss[0].replace(/\s+/g, '')}.`, 'APP_EXTERNAL_CSS');
    const { verificationChecks: rawChecks, ...restInput } = input;
    const sanitizedChecks = sanitizeAppVerificationChecks(rawChecks);
    input = {
      ...restInput,
      ...(sanitizedChecks.length ? { verificationChecks: sanitizedChecks } : {}),
      modules: input.modules.map(module => ({
        ...module,
        definition: stripModuleAgentGuidance(module.definition),
        // The host and validator both resolve schemas by URI from module.schemas.
        paths: module.paths.map(({ schema: _inlineSchema, ...path }) => {
          const parent = appPathParent(module, path.path);
          return parent ? { ...path, parentModule: parent.module, parentPath: parent.path } : path;
        }),
      })),
    };
    this.fingerprint ??= (async () => {
      const templateDir = this.options.templateDir ?? MICROAPP_TEMPLATE_DIR;
      const texts = await Promise.all(templateFiles.map(name => readFile(join(templateDir, name), 'utf8')));
      return sha(canonicalJson({ templates: texts, lock: await readFile(join(templateDir, 'package-lock.json'), 'utf8') }));
    })();
    const fixtureJson = JSON.stringify(fixtures(input), null, 2);
    const versionId = appVersionId(input, await this.fingerprint, sha(fixtureJson));
    const key = `${input.manifest.appId}/${versionId}`;
    const existing = this.active.get(key); if (existing) return existing;
    const promise = this.buildOnce(input, versionId, fixtureJson);
    this.active.set(key, promise);
    try { return await promise; } finally { if (this.active.get(key) === promise) this.active.delete(key); }
  }
  private async buildOnce(input: AppBuildPackage, versionId: string, fixtureJson: string): Promise<AppArtifact> {
    try { return await this.read(input.manifest.appId, versionId); }
    catch (error) { if (!(error instanceof MicroAppBuildError) || error.code !== 'APP_ARTIFACT_NOT_FOUND') throw error; }
    const root = join(this.options.rootDir, input.manifest.appId, versionId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (this.options.remoteBuilderUrl) {
      const fetchFn = this.options.remoteBuilderFetch ?? fetch;
      const bodyStr = JSON.stringify(input);
      let res!: Response;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          res = await fetchFn(this.options.remoteBuilderUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: bodyStr,
            signal: AbortSignal.timeout(120_000),
          });
        } catch (error) {
          const transient = error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
          if (attempt === 1 && transient) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            continue;
          }
          throw error;
        }
        if (attempt === 1 && [500, 502, 503, 504].includes(res.status)) {
          await res.body?.cancel().catch(() => {});
          await new Promise(resolve => setTimeout(resolve, 1500));
          continue;
        }
        break;
      }
      const payload = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; code?: string; artifact?: AppArtifact };
      if (!res.ok || payload.ok === false || !payload.artifact) {
        if (res.status === 422 && payload.code) {
          throw new MicroAppBuildError(payload.error || 'App build failed.', payload.code, 422);
        }
        throw new MicroAppBuildError(
          payload.error || `Remote app builder failed (${res.status}).`,
          payload.code || 'APP_BUILD_INVALID',
          res.status >= 400 && res.status < 500 ? res.status : 502,
        );
      }
      const artifact = payload.artifact;
      const storedPaths = new Set((artifact.files ?? []).map(f => f.path));
      if (
        artifact.appId !== input.manifest.appId ||
        artifact.versionId !== versionId ||
        !Array.isArray(artifact.files) ||
        artifact.files.length !== distFiles.length ||
        !distFiles.every(path => storedPaths.has(path))
      ) {
        throw new MicroAppBuildError('Remote builder returned an invalid or mismatched artifact.', 'APP_ARTIFACT_CORRUPT', 502);
      }
      let remoteTotal = 0;
      for (const file of artifact.files) {
        const bytes = Buffer.from(file.data, 'base64');
        remoteTotal += bytes.length;
        if (bytes.length > 8 * 1024 * 1024 || remoteTotal > 20 * 1024 * 1024 || bytes.length !== file.size || sha(bytes) !== file.sha256) {
          throw new MicroAppBuildError('Remote builder artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 502);
        }
      }
      if (sha(canonicalJson(artifact.files.map(({ path, sha256, size }) => ({ path, sha256, size })))) !== artifact.digest) {
        throw new MicroAppBuildError('Remote builder artifact digest mismatch.', 'APP_ARTIFACT_CORRUPT', 502);
      }
      if (typeof artifact.sourceArchive !== 'string' || artifact.sourceArchive.length > 400_000) {
        throw new MicroAppBuildError('Remote builder source archive exceeds limits.', 'APP_SOURCE_TOO_LARGE');
      }
      const sanitizedPreviews = sanitizePreviewScreenshots(artifact.previews);
      const validatedArtifact: AppArtifact = {
        appId: artifact.appId,
        versionId: artifact.versionId,
        digest: artifact.digest,
        files: artifact.files,
        sourceArchive: artifact.sourceArchive,
        ...(sanitizedPreviews.length ? { previews: sanitizedPreviews } : {}),
      };
      const pending = join(root, `artifact-${randomUUID()}.tmp`);
      await writeFile(pending, JSON.stringify(validatedArtifact), { mode: 0o600 });
      await rename(pending, join(root, 'artifact.json'));
      return validatedArtifact;
    }
    const layout = this.options.sandbox.resolveLotLayout(99, 'did:jwk:generic-app-builder');
    // Each build gets an isolated workspace instead of persistent worker persona state.
    const buildRoot = join(root, `build-${randomUUID()}`);
    const workDir = join(buildRoot, 'work');
    const isolated = { ...layout, lotRootDir: buildRoot, workDir, vaultDir: join(buildRoot, 'vault'), socketDir: join(buildRoot, 'sockets'), coordinatorSocketPath: join(buildRoot, 'sockets', 'coordinator.sock'), dwnSocketPath: join(buildRoot, 'sockets', 'dwn.sock'), capabilitySocketPath: join(buildRoot, 'sockets', 'capability.sock') };
    await mkdir(join(workDir, 'src'), { recursive: true, mode: 0o700 });
    const templateDir = this.options.templateDir ?? MICROAPP_TEMPLATE_DIR;
    const dependencyDir = this.options.dependencyDir ?? fileURLToPath(new URL('../../../node_modules/', import.meta.url));
    const sourceFiles: Record<string, string> = {};
    for (const name of templateFiles) sourceFiles[name] = await readFile(join(templateDir, name), 'utf8');
    const rootPackage = JSON.parse(await readFile(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8'));
    const lock = JSON.parse(await readFile(join(templateDir, 'package-lock.json'), 'utf8'));
    const version = (name: string) => lock.packages?.[`node_modules/${name}`]?.version ?? 'latest';
    const packageJson = { name: `briand-${input.manifest.appId}`, version: '1.0.0', private: true, type: 'module', scripts: { build: 'node build.mjs', preview: 'node serve.mjs' }, dependencies: Object.fromEntries(['@enbox/browser', 'react', 'react-dom', 'ajv', 'ajv-formats', 'leaflet', 'lucide-react'].map(name => [name, version(name)])), devDependencies: Object.fromEntries(['esbuild', 'typescript', '@types/react', '@types/react-dom', '@types/leaflet'].map(name => [name, version(name)])), ...(rootPackage.overrides ? { overrides: rootPackage.overrides } : {}) };
    lock.name = packageJson.name; lock.version = packageJson.version;
    lock.packages[''] = { name: packageJson.name, version: packageJson.version, dependencies: packageJson.dependencies, devDependencies: packageJson.devDependencies };
    sourceFiles['package.json'] = JSON.stringify(packageJson, null, 2);
    sourceFiles['package-lock.json'] = JSON.stringify(lock, null, 2);
    // `types: []` keeps every @types package that happens to be installed (Node's process, require, Buffer) out of a browser app's check.
    sourceFiles['tsconfig.json'] = JSON.stringify({ compilerOptions: { target: 'ES2022', lib: ['ES2022', 'DOM', 'DOM.Iterable'], types: [], module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx', strict: true, skipLibCheck: true, esModuleInterop: true, noEmit: true }, include: ['src'] });
    sourceFiles['src/App.tsx'] = input.source.tsx;
    sourceFiles['styles.css'] = input.source.css;
    sourceFiles['manifest.json'] = JSON.stringify(input.manifest, null, 2);
    sourceFiles['modules.json'] = JSON.stringify(input.modules, null, 2);
    sourceFiles['fixtures.json'] = fixtureJson;
    sourceFiles['README.md'] = [
      '# Personal Briand app', '',
      'Run `npm ci`, then `npm run build`. Serve the complete `dist/` directory over HTTPS on the app’s own origin. For local development, `npm run preview` serves it on loopback HTTP.',
      'The published app connects to Enbox Wallet and reads the connected user’s authorized DWN. Open `?demo=1` for synthetic sample data.', '',
      '## Browser startup', '',
      '`src/bootstrap.ts` awaits `prepareBrowser(new URL("./sw.js", import.meta.url), { registrationOptions: { type: "module", updateViaCache: "none" } })` from `@enbox/browser` before loading the wallet host. On a fresh visit the service worker takes control and the app starts in the same document.',
      '`src/sw.ts` calls `activatePolyfills()` for DRL fetch handling and first-page control. Its versioned offline cache contains only the fixed public build files. Wallet traffic and private DWN records stay out of Cache Storage. The page owns the wallet session and record views.',
      '`app.js` is the standalone React application bundle mounted by `host.js`. The Enbox service worker is `sw.js`. Deploy all files in `dist/` and preserve the security headers in `_headers`, including `Referrer-Policy: strict-origin` for wallet popups.', '',
      'Validate with a fresh browser profile: open the app, approve the wallet, and check that records or an empty collection appear without refreshing.', '',
    ].join('\n');
    for (const [path, content] of Object.entries(sourceFiles)) await writeFile(join(workDir, path), content, { mode: 0o600 });
    const buildArgs = [process.execPath, '--max-old-space-size=512', 'build.mjs'];
    if (input.requiredWrites?.length) {
      await writeFile(join(workDir, 'required-writes.json'), JSON.stringify(input.requiredWrites), { mode: 0o600 });
      buildArgs.push('--check-planned-writes');
    }
    if (input.requireWalletUi) buildArgs.push('--check-wallet-ui');
    await symlink(dependencyDir, join(workDir, 'node_modules'), 'dir');
    try {
      const result = await this.options.sandbox.runLotCommand(isolated, buildArgs, { timeoutMs: 60_000, maxOutputBytes: 32_000, strictMaxOutput: true, extraReadOnlyPaths: [dependencyDir] });
      if (result.exitCode !== 0) throw new MicroAppBuildError(`The generated app failed validation:\n${(result.stderr || result.stdout).slice(0, 12000)}`, 'APP_BUILD_INVALID');
      const files: AppArtifact['files'] = [];
      let total = 0;
      for (const name of distFiles) {
        const bytes = await readFile(join(workDir, 'dist', name)); total += bytes.length;
        if (bytes.length > 8 * 1024 * 1024 || total > 20 * 1024 * 1024) throw new MicroAppBuildError('App artifacts exceed their size limit.', 'APP_ARTIFACT_TOO_LARGE');
        files.push({ path: name, sha256: sha(bytes), size: bytes.length, data: bytes.toString('base64') });
      }
      const sourceArchive = gzipSync(Buffer.from(JSON.stringify(sourceFiles))).toString('base64');
      if (sourceArchive.length > 400_000) throw new MicroAppBuildError('The app source archive exceeds DWN storage limits.', 'APP_SOURCE_TOO_LARGE');
      const digest = sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size }))));
      let previews: AppArtifact['previews'] = [];
      if (this.options.capturePreviews) {
        const report = await captureAppPreviewsWithReport(join(workDir, 'dist'), {
          manifest: input.manifest,
          requireWalletUi: input.requireWalletUi,
          ...(input.verificationChecks?.length ? { verificationChecks: input.verificationChecks } : {}),
        }).catch(() => undefined);
        if (report) {
          const blocking = report.issues.filter(issue => issue.severity === 'error');
          if (this.options.verifyRuntime !== false && blocking.length > 0) {
            throw new MicroAppBuildError(formatRuntimeIssuesForRepair(blocking), 'APP_RUNTIME_INVALID', 422);
          }
          previews = sanitizePreviewScreenshots(report.previews);
        }
      }
      const artifact: AppArtifact = {
        appId: input.manifest.appId,
        versionId,
        digest,
        files,
        sourceArchive,
        ...(previews.length ? { previews } : {}),
      };
      const pending = join(root, `artifact-${randomUUID()}.tmp`);
      await writeFile(pending, JSON.stringify(artifact), { mode: 0o600 });
      await rename(pending, join(root, 'artifact.json'));
      return artifact;
    } finally { await rm(buildRoot, { recursive: true, force: true }); }
  }
  async read(appId: string, versionId: string): Promise<AppArtifact> {
    if (!identifier(appId) || !/^v-[a-f0-9]{40}$/.test(versionId)) throw new MicroAppBuildError('App artifact not found.', 'APP_ARTIFACT_NOT_FOUND', 404);
    let artifact: AppArtifact;
    try { artifact = JSON.parse(await readFile(join(this.options.rootDir, appId, versionId, 'artifact.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new MicroAppBuildError('App artifact not found.', 'APP_ARTIFACT_NOT_FOUND', 404); throw error; }
    // Older signed receipts predate generated app icons or used frame.js + worker.js (with or without sw.js).
    const storedPaths = new Set(artifact.files.map(file => file.path));
    const expectedFiles = storedPaths.has('icon.svg')
      ? distFiles
      : storedPaths.has('app.js')
        ? legacyAppDistFiles
        : storedPaths.has('sw.js')
          ? legacySwDistFiles
          : legacyDistFiles;
    if (artifact.appId !== appId || artifact.versionId !== versionId || artifact.files.length !== expectedFiles.length || !expectedFiles.every(path => storedPaths.has(path))) throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    for (const file of artifact.files) {
      const bytes = Buffer.from(file.data, 'base64');
      if (!expectedFiles.includes(file.path) || bytes.length !== file.size || sha(bytes) !== file.sha256) throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    }
    if (sha(canonicalJson(artifact.files.map(({ path, sha256, size }) => ({ path, sha256, size })))) !== artifact.digest) throw new MicroAppBuildError('Stored app artifact failed integrity validation.', 'APP_ARTIFACT_CORRUPT', 500);
    if (artifact.previews !== undefined) {
      const sanitizedPreviews = sanitizePreviewScreenshots(artifact.previews);
      if (sanitizedPreviews.length) artifact.previews = sanitizedPreviews;
      else delete artifact.previews;
    }
    return artifact;
  }
  async deleteApp(appId: string): Promise<void> {
    if (!identifier(appId)) throw new MicroAppBuildError('Invalid app ID.', 'INVALID_APP_ID', 400);
    await rm(join(this.options.rootDir, appId), { recursive: true, force: true });
  }
}
