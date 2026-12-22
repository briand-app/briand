import type { Enbox, Record as DwnRecord } from '@enbox/api';
import { DwnInterface } from '@enbox/agent';
import { sha256Hex as browserHash } from '@briand/shared/capability-contract';
import { updateRemoteRecord } from '@briand/shared/remote-records';
import { authoredModuleDefinitionsEqual, DateSort, ModulesQuery, Time, type ModuleDefinition } from '@enbox/dwn-sdk-js';
import { DataProtocol, type BrowserMetadata } from '@briand/shared/data-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import {
  MAX_DIRECTORY_MODULES,
  moduleDescription,
  moduleDirectory,
  moduleTitle,
  sanitizeModuleMetadata,
  validateCaptureHints,
  type ModuleCaptureHints,
} from '@briand/shared/module-directory';
import { appModuleParentOptions } from '@briand/shared/personal-apps';
import { isStrictlyAdditiveUpgrade } from '@briand/shared/module-upgrade';
import { legacyReadBundle } from '@briand/shared/legacy-module-read';
import { createTypedProtocol, findDirectoryBundle, iterateRecordPage } from '@briand/shared/typed-module';
import { PREFERENCES_PROTOCOL_URI, PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import {
  canonicalJson as browserCanonical,
  isRecord as isObject,
  orderBySchema as ordered,
  protocolPaths,
  type FieldIssue,
  type JsonSchema,
  type ModuleAccess,
  type PreparedRecord,
  type ProtocolBundle,
  type ProtocolDetail,
  type ProtocolPathDescriptor,
  type ProtocolRecord,
  type ProtocolRecordInput,
  type ProtocolSummary,
} from '@briand/shared/record-schema';
import { validateBrowserSchema, type SchemaValidator } from './browser-schema-validation';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { withBrowserLock } from './browser-lock';
import { mapWithConcurrency } from './dwn-client-pacing';
import { errorStatusOf } from './error-text';

export { browserCanonical, browserHash, findDirectoryBundle };

export class BrowserProtocolError extends Error {
  constructor(
    message: string,
    public status = 400,
    public issues: FieldIssue[] = [],
    public code?: string,
  ) {
    super(message);
  }
}
const isAuthOrConflictError = (error: unknown): boolean =>
  [401, 403, 404, 409, 410].includes(errorStatusOf(error) ?? 0);
const bytes = (value: string) => new TextEncoder().encode(value);
const byteLength = (value: string) => bytes(value).byteLength;
function bounded(value: unknown, label: string, max = 131072) {
  const text = JSON.stringify(value);
  if (text === undefined || byteLength(text) > max)
    throw new BrowserProtocolError(`${label} exceeds its supported size.`);
  let nodes = 0;
  const inspect = (item: unknown, depth: number) => {
    if (++nodes > 10000 || depth > 24) throw new BrowserProtocolError(`${label} is too deeply nested or complex.`);
    if (item && typeof item === 'object') for (const child of Object.values(item)) inspect(child, depth + 1);
  };
  inspect(value, 0);
}
export async function encodeBrowserRecord(
  bundle: ProtocolBundle,
  path: ProtocolPathDescriptor,
  data: unknown,
  key: string,
) {
  if (bundle.storage !== 'broker-catalog-v1') return data;
  const normalized = ordered(path.schema, data);
  return {
    schemaVersion: 1,
    importId: (await browserHash(key)).slice(0, 32),
    inputDigest: await browserHash(bundle.id + '\0' + JSON.stringify(normalized)),
    data: normalized,
  };
}
async function inner(bundle: ProtocolBundle, path: ProtocolPathDescriptor, value: any): Promise<unknown> {
  if (bundle.storage !== 'broker-catalog-v1') return value;
  if (
    !isObject(value) ||
    value.schemaVersion !== 1 ||
    !/^[a-f0-9]{32}$/.test(value.importId) ||
    value.inputDigest !== (await browserHash(bundle.id + '\0' + JSON.stringify(ordered(path.schema, value.data))))
  )
    throw new BrowserProtocolError('The stored catalog envelope is invalid.');
  return value.data;
}

/** Browser-native codec factory. Never imports server code or Node crypto. */
export function browserTypedProtocol(
  bundle: ProtocolBundle,
  selected?: { path: string; dataFormat?: string },
  extraBundles: readonly ProtocolBundle[] = [],
) {
  return createTypedProtocol(bundle, {
    selected,
    extraBundles,
    strictDependencies: true,
    decodeBinary: 'blob',
    createError: message => new BrowserProtocolError(message),
  });
}
export interface BrowserProtocolOptions {
  getEnbox(): Promise<Enbox>;
  getLocalEnbox?(): Promise<Enbox>;
  approvedProtocols?(): Promise<string[]>;
  authorizeProtocol(bundle: ProtocolBundle, access?: ModuleAccess): Promise<void>;
  isAuthorized?(protocolUri: string, access?: ModuleAccess): Promise<boolean>;
  onRecordChanged?(event: { owner: string; protocol: string; record: ProtocolRecord }): Promise<void> | void;
  /** Test seam; the normal browser uses a bounded disposable validation Worker. */
  validateSchema?: SchemaValidator;
}
type Receipt = {
  digest: string;
  state: 'submitted' | 'committed' | 'rejected';
  timestamp: string;
  recordId?: string;
  path: string;
};
export type BrowserSaveResult =
  | { committed: true; record: ProtocolRecord }
  | { committed: false; status: 'pending'; message: string; idempotencyKey: string };
type RecordQuery = {
  path: string;
  limit?: number;
  cursor?: string;
  parentContextId?: string;
  protocolRole?: string;
  query?: string;
};

/** All record and library traffic goes directly from this browser to the user's
 * DWN. The assistant server has no role in these reads, saves or receipts. */
export class BrowserProtocolService {
  private readonly validate: SchemaValidator;
  private readonly cursors = new Map<
    string,
    { owner: string; selection: string; cursor: unknown; expiresAt: number }
  >();
  private listInFlight?: { api: Enbox; promise: Promise<ProtocolSummary[]> };
  constructor(private readonly options: BrowserProtocolOptions) {
    this.validate = options.validateSchema ?? validateBrowserSchema;
  }

  private async errors(
    schema: JsonSchema | undefined,
    value: unknown,
    schemas: Record<string, JsonSchema>,
    prefix = '',
  ): Promise<FieldIssue[]> {
    if (schema === undefined) return [];
    const result = await this.validate(schema, schemas, value);
    return result.valid
      ? []
      : result.errors.map(issue => ({
          path:
            prefix +
            (issue.instancePath || '') +
            (issue.keyword === 'required' ? '/' + issue.params.missingProperty : ''),
          message: issue.message || 'Invalid value.',
        }));
  }
  private async authorized(api: Enbox, uri: string, access: ModuleAccess = 'read') {
    if (this.options.isAuthorized) return this.options.isAuthorized(uri, access);
    if (!api.delegateDid) return true;
    try {
      const methods = [DwnInterface.RecordsRead, DwnInterface.RecordsQuery];
      if (access !== 'read') methods.push(DwnInterface.RecordsWrite);
      if (access === 'delete') methods.push(DwnInterface.RecordsDelete);
      const checked = new Set<string>();
      for (const messageType of methods) {
        const { grant } = await api.agent.permissions.getPermissionForRequest({
          connectedDid: api.connectedDid,
          delegateDid: api.delegateDid,
          delegate: true,
          messageType,
          module: uri,
        });
        if (
          !checked.has(grant.id) &&
          (await api.agent.permissions.isGrantRevoked({
            author: api.delegateDid,
            target: api.connectedDid,
            grantRecordId: grant.id,
            remote: true,
          }))
        )
          return false;
        checked.add(grant.id);
      }
      return true;
    } catch {
      return false;
    }
  }
  private async access(uri?: string, expected?: Enbox, access: ModuleAccess = 'read') {
    const api = await this.options.getEnbox();
    if (expected && (api.connectedDid !== expected.connectedDid || api.delegateDid !== expected.delegateDid))
      throw new BrowserProtocolError('The connected wallet changed. Reload before continuing this operation.', 409);
    if (uri && !(await this.authorized(api, uri, access)))
      throw new BrowserProtocolError('Approve this browser’s access to the protocol in Enbox Wallet.', 403);
    return api;
  }
  private sameCatalogContract(a: ProtocolBundle, b: ProtocolBundle): boolean {
    return (
      authoredModuleDefinitionsEqual(a.definition, b.definition) &&
      browserCanonical(a.schemas) === browserCanonical(b.schemas) &&
      (a.workflow ?? null) === (b.workflow ?? null) &&
      browserCanonical(a.capture ?? null) === browserCanonical(b.capture ?? null)
    );
  }
  private async metadata<T>(kind: 'catalog' | 'opReceipt', key: string, expected?: Enbox) {
    const api = await this.access(DataProtocol.definition.module, expected);
    const hashed = await browserHash(key);
    const page = await api.using(DataProtocol).records.query(kind, {
      from: api.connectedDid,
      filter: { tags: { key: hashed } },
      pagination: { limit: kind === 'catalog' ? 20 : 2 },
    });
    if (page.records.length > 1) {
      if (kind === 'catalog') {
        const loaded: Array<{ record: (typeof page.records)[number]; data: BrowserMetadata; bundle: ProtocolBundle }> =
          [];
        for (const rec of page.records) {
          const data = await rec.value();
          if (data.key !== hashed) throw new BrowserProtocolError('The stored operation metadata is inconsistent.');
          const bundle = data.value as ProtocolBundle;
          if (!bundle || !isObject(bundle.definition) || !isObject(bundle.schemas)) {
            throw new BrowserProtocolError(
              'This operation has conflicting metadata. Refresh and reconcile before continuing.',
              409,
            );
          }
          loaded.push({ record: rec, data, bundle });
        }
        const baseline = loaded[0].bundle;
        if (!loaded.every(entry => this.sameCatalogContract(baseline, entry.bundle))) {
          throw new BrowserProtocolError(
            'This operation has conflicting metadata. Refresh and reconcile before continuing.',
            409,
          );
        }
        // Deterministic tie-break across concurrent tabs/importers: keep the canonical earliest record
        // and prune identical-contract duplicates so only ONE physical catalog entry remains.
        loaded.sort(
          (a, b) =>
            String((a.record as { dateCreated?: string }).dateCreated ?? '').localeCompare(
              String((b.record as { dateCreated?: string }).dateCreated ?? ''),
            ) || a.record.id.localeCompare(b.record.id),
        );
        const [winner, ...duplicates] = loaded;
        for (const dup of duplicates) {
          await api.dwn.records.delete({ from: api.connectedDid, recordId: dup.record.id }).catch(() => {});
        }
        return { record: winner.record, value: winner.data.value as T };
      }
      throw new BrowserProtocolError(
        'This operation has conflicting metadata. Refresh and reconcile before continuing.',
        409,
      );
    }
    const record = page.records[0];
    if (!record) return undefined;
    const data = await record.value();
    if (data.key !== hashed) throw new BrowserProtocolError('The stored operation metadata is inconsistent.');
    return { record, value: data.value as T };
  }
  private async putMetadata(kind: 'catalog' | 'opReceipt', key: string, value: unknown, expected?: Enbox) {
    const api = await this.access(DataProtocol.definition.module, expected);
    const existing = await this.metadata(kind, key, api);
    const hashed = await browserHash(key);
    const data: BrowserMetadata = { key: hashed, value, updatedAt: new Date().toISOString() };
    bounded(data, 'Operation metadata', kind === 'catalog' ? 262144 : 65536);
    if (existing)
      await updateRemoteRecord(api, existing.record, new Blob([JSON.stringify(data)], { type: 'application/json' }));
    else await api.using(DataProtocol).records.create(kind, { from: api.connectedDid, data, tags: { key: hashed } });
    let confirmed = await this.metadata(kind, key, api);
    if (
      kind === 'catalog' &&
      confirmed &&
      browserCanonical(confirmed.value) !== browserCanonical(value) &&
      isObject(confirmed.value) &&
      isObject(value) &&
      this.sameCatalogContract(confirmed.value as unknown as ProtocolBundle, value as unknown as ProtocolBundle)
    ) {
      await updateRemoteRecord(api, confirmed.record, new Blob([JSON.stringify(data)], { type: 'application/json' }));
      confirmed = await this.metadata(kind, key, api);
    }
    if (!confirmed || browserCanonical(confirmed.value) !== browserCanonical(value))
      throw new BrowserProtocolError('The DWN did not confirm operation metadata. Retry before saving.', 503);
  }
  private async imports(expected?: Enbox): Promise<ProtocolBundle[]> {
    const api = await this.access(DataProtocol.definition.module, expected);
    const all: ProtocolBundle[] = [];
    const page = await api
      .using(DataProtocol)
      .records.query('catalog', { from: api.connectedDid, pagination: { limit: 50 } });
    for await (const record of iterateRecordPage(page)) {
      const stored = await record.value();
      const bundle = stored.value as ProtocolBundle;
      if (
        !bundle ||
        bundle.source !== 'imported' ||
        typeof bundle.id !== 'string' ||
        !isObject(bundle.definition) ||
        !isObject(bundle.schemas)
      )
        throw new BrowserProtocolError('The stored protocol library is invalid.');
      bounded(bundle, 'Stored protocol bundle');
      if (isReservedModule(bundle.definition.module)) continue;
      if (!all.some(item => item.id === bundle.id)) all.push(bundle);
      if (all.length > MAX_DIRECTORY_MODULES)
        throw new BrowserProtocolError(`This browser supports at most ${MAX_DIRECTORY_MODULES} imported modules.`);
    }
    return all;
  }
  private mergeDirectoryBundles(imported: readonly ProtocolBundle[] = []): ProtocolBundle[] {
    return moduleDirectory(imported).map(item => item.bundle);
  }
  async bundle(id: string, expected?: Enbox): Promise<ProtocolBundle> {
    const fromCatalog = PROTOCOL_CATALOG.find(item => item.id === id || item.definition.module === id);
    if (fromCatalog && !isReservedModule(fromCatalog.definition.module)) return fromCatalog;
    const imported = await this.imports(expected);
    const fromImported = imported.find(item => item.id === id || item.definition.module === id);
    if (fromImported) return fromImported;
    const legacy = legacyReadBundle(id);
    if (legacy) return legacy;
    throw new BrowserProtocolError('Protocol not found.', 404);
  }
  private async publishedInstalledModules(api: Enbox): Promise<Set<string> | null> {
    try {
      const agent = (
        api as unknown as {
          agent?: {
            dwn?: { getRemoteDwnEndpointUrls?: (did: string) => Promise<string[]> };
            rpc?: {
              sendDwnRequest?: (req: { dwnUrl: string; targetDid: string; message: unknown }) => Promise<{
                status?: { code?: number };
                entries?: Array<{ descriptor?: { definition?: { module?: string; published?: boolean } } }>;
              }>;
            };
          };
        }
      ).agent;
      if (
        typeof agent?.dwn?.getRemoteDwnEndpointUrls !== 'function' ||
        typeof agent?.rpc?.sendDwnRequest !== 'function'
      ) {
        return null;
      }
      const endpoints = await agent.dwn.getRemoteDwnEndpointUrls(api.connectedDid);
      if (!Array.isArray(endpoints) || !endpoints.length) return null;
      // Unsigned query: only discovers published modules and never leaks ungranted private modules.
      const { message } = await ModulesQuery.create({});
      for (const dwnUrl of endpoints) {
        try {
          const reply = await agent.rpc.sendDwnRequest({ dwnUrl, targetDid: api.connectedDid, message });
          if (reply?.status?.code === 200) {
            const installed = new Set<string>();
            for (const entry of reply.entries ?? []) {
              const def = entry?.descriptor?.definition;
              if (def?.published === true && typeof def.module === 'string' && def.module) {
                installed.add(def.module);
              }
            }
            return installed;
          }
        } catch {
          /* Try next remote endpoint. */
        }
      }
      return null;
    } catch {
      return null;
    }
  }
  private async installation(
    api: Enbox,
    uri: string,
    readable: boolean,
    published?: boolean,
    publishedInstalled?: Set<string> | null,
  ): Promise<boolean | null> {
    if (!readable && published === true && publishedInstalled) {
      return publishedInstalled.has(uri);
    }
    // A private definition is invisible until the wallet grants access.
    if (!readable && api.delegateDid) return null;
    const found = await api.dwn.modules.query({ from: api.connectedDid, filter: { module: uri } });
    if (found.status.code === 403 || found.status.code === 401) return null;
    if (found.status.code !== 200)
      throw new BrowserProtocolError('Your data server could not check this module.', found.status.code);
    return found.modules?.some(module => module.definition.module === uri) ?? false;
  }
  /** Discover buildable collections without inspecting each collection's grants or rows. */
  async appModules(): Promise<
    Array<{
      protocol: string;
      label: string;
      description?: string;
      parentOptions?: string[][];
      authorized?: boolean;
      installed?: boolean;
    }>
  > {
    let imported: ProtocolBundle[] = [];
    let publishedInstalled: Set<string> | null = null;
    try {
      const api = await this.options.getEnbox();
      [imported, publishedInstalled] = await Promise.all([this.imports(api), this.publishedInstalledModules(api)]);
    } catch {
      /* The packaged directory remains usable if offline, unauthenticated, or imported catalog read fails. */
    }
    const approved = new Set<string>();
    if (this.options.approvedProtocols) {
      try {
        for (const uri of await this.options.approvedProtocols()) approved.add(uri);
      } catch {
        /* Wallet prioritization is optional and non-fatal. */
      }
    }
    const bundles = this.mergeDirectoryBundles(imported);
    return bundles.flatMap(bundle => {
      const alternatives = appModuleParentOptions(bundle, bundles);
      if (!alternatives.length) return [];
      const protocol = bundle.definition.module;
      return [
        {
          protocol,
          label: bundle.label,
          ...(bundle.description ? { description: bundle.description } : {}),
          ...(alternatives.some(parents => parents.length === 0) ? {} : { parentOptions: alternatives }),
          ...(approved.has(protocol) ? { authorized: true } : {}),
          ...(publishedInstalled?.has(protocol) ? { installed: true } : {}),
        },
      ];
    });
  }

  async list(): Promise<ProtocolSummary[]> {
    let api: Enbox;
    try {
      api = await this.options.getEnbox();
    } catch {
      return this.mergeDirectoryBundles().map(bundle => ({
        id: bundle.id,
        label: moduleTitle(bundle),
        description: moduleDescription(bundle),
        workflow: bundle.workflow,
        protocol: bundle.definition.module,
        source: bundle.source,
        authorized: false,
        installed: null,
        paths: protocolPaths(bundle).map(path => path.path),
      }));
    }
    if (this.listInFlight?.api === api) return this.listInFlight.promise;
    const promise = (async () => {
      const [imported, publishedInstalled] = await Promise.all([
        this.imports(api),
        this.publishedInstalledModules(api),
      ]);
      const bundles = this.mergeDirectoryBundles(imported);
      return mapWithConcurrency(bundles, 4, async bundle => {
        const protocol = bundle.definition.module;
        const authorized = await this.authorized(api, protocol);
        const [installed, lastWrite] = await Promise.all([
          this.installation(api, protocol, authorized, bundle.definition.published === true, publishedInstalled),
          authorized ? this.lastWrite(api, protocol) : undefined,
        ]);
        return {
          id: bundle.id,
          label: moduleTitle(bundle),
          description: moduleDescription(bundle),
          workflow: bundle.workflow,
          protocol,
          source: bundle.source,
          authorized,
          installed,
          ...(lastWrite ? { lastWrite } : {}),
          paths: protocolPaths(bundle).map(path => path.path),
        };
      });
    })();
    const entry = { api, promise };
    this.listInFlight = entry;
    try {
      return await promise;
    } finally {
      if (this.listInFlight === entry) this.listInFlight = undefined;
    }
  }
  /** When the module last received a write (its newest record), used to order the directory. */
  private async lastWrite(api: Enbox, module: string): Promise<string | undefined> {
    try {
      const page = await api.dwn.records.query({
        from: api.connectedDid,
        filter: { module },
        dateSort: DateSort.UpdatedDescending,
        pagination: { limit: 1 },
      });
      return page.status.code < 300 ? page.records[0]?.timestamp : undefined;
    } catch {
      return undefined;
    }
  }
  async describe(id: string): Promise<ProtocolDetail> {
    const api = await this.options.getEnbox();
    const bundle = await this.bundle(id, api);
    const protocol = bundle.definition.module;
    const authorized = await this.authorized(api, protocol);
    const publishedInstalled =
      !authorized && bundle.definition.published === true ? await this.publishedInstalledModules(api) : null;
    const installed = await this.installation(
      api,
      protocol,
      authorized,
      bundle.definition.published === true,
      publishedInstalled,
    );
    const writable = authorized && (await this.authorized(api, protocol, 'write'));
    return {
      id,
      label: moduleTitle(bundle),
      description: moduleDescription(bundle),
      workflow: bundle.workflow,
      protocol,
      source: bundle.source,
      authorized,
      writable,
      installed,
      definition: bundle.definition,
      schemas: bundle.schemas,
      paths: protocolPaths(bundle),
    };
  }
  async authorize(id: string, access: ModuleAccess = 'write'): Promise<void> {
    await this.options.authorizeProtocol(await this.bundle(id), access);
  }

  async import(input: {
    definition: ModuleDefinition;
    schemas?: Record<string, JsonSchema>;
    label?: string;
    description?: string;
    capture?: ModuleCaptureHints;
    workflow?: string;
    /** Explicit owner-confirmed in-place upgrade; allowed only when strictly additive. */
    allowAdditiveUpgrade?: boolean;
  }): Promise<ProtocolDetail> {
    if (!isObject(input) || !isObject(input.definition))
      throw new BrowserProtocolError('Provide a protocol definition and its bundled JSON schemas.');
    bounded(input, 'Protocol bundle');
    if (isReservedModule(input.definition.module))
      throw new BrowserProtocolError('This module is managed by the workspace and cannot be imported.');
    const api = await this.access(DataProtocol.definition.module);
    const authored = structuredClone(input.definition);
    const rejectTenantKeys = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      for (const [key, child] of Object.entries(node)) {
        if (key === '$keyAgreement' || key === '$encryption')
          throw new BrowserProtocolError('Import an authored definition without tenant-specific encryption keys.');
        rejectTenantKeys(child);
      }
    };
    rejectTenantKeys(authored);
    // Agent preparation adds the encryption controls needed by SDK validation,
    // but store:false does not install a protocol or request owner authority.
    const configured = await api.agent.processDwnRequest({
      author: api.agent.agentDid.uri,
      target: api.agent.agentDid.uri,
      messageType: DwnInterface.ModulesConfigure,
      messageParams: { definition: authored },
      store: false,
    });
    const definition = structuredClone((configured.message as any).descriptor.definition) as ModuleDefinition;
    if (isReservedModule(definition.module))
      throw new BrowserProtocolError('This module is managed by the workspace and cannot be imported.');
    const stripTenantKeys = (node: any) => {
      if (!node || typeof node !== 'object') return;
      delete node.$keyAgreement;
      delete node.$encryption;
      Object.values(node).forEach(stripTenantKeys);
    };
    stripTenantKeys(definition);
    if (Object.keys(definition.types).length > 64)
      throw new BrowserProtocolError('A protocol can expose at most 64 record types.');
    const schemas = input.schemas ?? {};
    if (!isObject(schemas) || Object.keys(schemas).length > 64)
      throw new BrowserProtocolError('Schemas must map their URIs to JSON schema documents.');
    for (const [uri, schema] of Object.entries(schemas)) {
      if (!/^https?:\/\//.test(uri) || (typeof schema !== 'boolean' && !isObject(schema)))
        throw new BrowserProtocolError('Schema keys must be HTTP(S) identifiers.');
      await this.validate(schema, schemas, undefined, true);
    }
    let workflow: string | undefined;
    if (input.workflow !== undefined) {
      if (typeof input.workflow !== 'string') throw new BrowserProtocolError('Workflow guidance must be text.');
      const cleanedWorkflow = input.workflow
        .replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 500);
      if (cleanedWorkflow) workflow = cleanedWorkflow;
    }
    const meta = sanitizeModuleMetadata(definition.metadata);
    const explicitLabel = typeof input.label === 'string' ? input.label.trim().slice(0, 100) : '';
    const explicitDescription = typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '';
    const validatedCapture = input.capture !== undefined ? validateCaptureHints(input.capture) : undefined;
    const bundle: ProtocolBundle = {
      id: 'custom_' + (await browserHash(definition.module)).slice(0, 20),
      label: explicitLabel || meta?.title || definition.module,
      description: explicitDescription || meta?.description || 'Imported protocol definition.',
      definition,
      schemas,
      source: 'imported',
      ...(workflow !== undefined ? { workflow } : {}),
      ...(validatedCapture ? { capture: validatedCapture } : {}),
    };
    try {
      browserTypedProtocol(bundle);
    } catch {
      throw new BrowserProtocolError('Cross-protocol attachment structures require a dedicated application.');
    }
    const lockName = `briand:catalog-import:${api.connectedDid}:${await browserHash(definition.module)}`;
    return withBrowserLock(lockName, async () => {
      await this.access(DataProtocol.definition.module, api);
      const all = [...PROTOCOL_CATALOG, ...(await this.imports(api))];
      const existing = all.find(item => item.definition.module === definition.module);
      if (existing) {
        const contractSame = this.sameCatalogContract(existing, bundle);
        if (!contractSame) {
          if (existing.source === 'imported' && input.allowAdditiveUpgrade === true) {
            const check = isStrictlyAdditiveUpgrade(existing, bundle);
            if (!check.additive) {
              throw new BrowserProtocolError(
                `Breaking schema changes cannot upgrade in place (${check.reasons[0] ?? 'incompatible change'}). Use a versioned URI.`,
                409,
              );
            }
          } else {
            throw new BrowserProtocolError(
              'This URI already identifies a different definition. Use a versioned URI.',
              409,
            );
          }
        }
        if (existing.source === 'imported') {
          const updated: ProtocolBundle = {
            ...existing,
            definition,
            schemas: contractSame ? existing.schemas : bundle.schemas,
            label: bundle.label,
            description: bundle.description,
            ...(bundle.workflow !== undefined ? { workflow: bundle.workflow } : {}),
            ...(bundle.capture ? { capture: bundle.capture } : {}),
          };
          if (bundle.workflow === undefined) delete updated.workflow;
          if (!bundle.capture) delete updated.capture;
          if (browserCanonical(existing) !== browserCanonical(updated))
            await this.putMetadata('catalog', 'import:' + definition.module, updated, api);
        }
        return this.describe(existing.id);
      }
      if (all.filter(item => item.source === 'imported').length >= MAX_DIRECTORY_MODULES)
        throw new BrowserProtocolError(`This workspace already contains ${MAX_DIRECTORY_MODULES} imported modules.`);
      await this.putMetadata('catalog', 'import:' + definition.module, bundle, api);
      return this.describe(bundle.id);
    });
  }
  private path(bundle: ProtocolBundle, path: string) {
    const descriptor = typeof path === 'string' ? protocolPaths(bundle).find(item => item.path === path) : undefined;
    if (!descriptor) throw new BrowserProtocolError('Choose a record path declared by the protocol.');
    return descriptor;
  }
  async prepare(id: string, input: ProtocolRecordInput): Promise<PreparedRecord> {
    const bundle = await this.bundle(id);
    const path = this.path(bundle, input.path);
    const issues: FieldIssue[] = [];
    if (!path.supported) issues.push({ path: '/path', message: path.reason! });
    const format = input.dataFormat ?? path.dataFormats.find(item => ['application/json', 'text/plain'].includes(item));
    if (!format || !path.dataFormats.includes(format))
      issues.push({ path: '/dataFormat', message: 'Choose a format allowed by the protocol.' });
    if (format === 'text/plain' && typeof input.data !== 'string')
      issues.push({ path: '/data', message: 'Plain-text records require text.' });
    try {
      bounded(input.data, 'Record data');
    } catch (error) {
      issues.push({ path: '/data', message: (error as Error).message });
    }
    issues.push(...(await this.errors(path.schema, input.data, bundle.schemas, '/data')));
    if (path.parentPath && !input.parentContextId && !input.recordId)
      issues.push({ path: '/parentContextId', message: 'Choose the existing parent record for this nested record.' });
    if (!path.parentPath && input.parentContextId)
      issues.push({ path: '/parentContextId', message: 'A root record cannot have a parent.' });
    if (
      input.parentContextId &&
      (typeof input.parentContextId !== 'string' ||
        input.parentContextId.length > 600 ||
        !/^[a-zA-Z0-9]+(?:\/[a-zA-Z0-9]+)*$/.test(input.parentContextId))
    )
      issues.push({ path: '/parentContextId', message: 'Choose a valid Enbox parent context.' });
    if (input.recordId && (typeof input.recordId !== 'string' || input.recordId.length > 200))
      issues.push({ path: '/recordId', message: 'Invalid record ID.' });
    if (path.role && !input.recipient)
      issues.push({ path: '/recipient', message: 'A role assignment requires a recipient DID.' });
    if (
      input.recipient &&
      (typeof input.recipient !== 'string' ||
        input.recipient.length > 2048 ||
        !/^did:[a-z0-9]+:.+/.test(input.recipient))
    )
      issues.push({ path: '/recipient', message: 'Enter a recipient DID.' });
    if (input.protocolRole && !path.roles.includes(input.protocolRole))
      issues.push({ path: '/protocolRole', message: 'This role is not declared by the path.' });
    if (input.recordId && path.immutable) issues.push({ path: '/recordId', message: 'This record path is immutable.' });
    issues.push(...(await this.errors(path.tagsSchema, input.tags ?? {}, {}, '/tags')));
    if (input.tags && !isObject(input.tags)) issues.push({ path: '/tags', message: 'Tags must be an object.' });
    if (
      bundle.id === 'appointment_v1' &&
      isObject(input.data) &&
      input.data.endAt &&
      Date.parse(input.data.endAt) < Date.parse(input.data.startAt)
    )
      issues.push({ path: '/data/endAt', message: 'End time cannot precede start time.' });
    const encoded = await encodeBrowserRecord(bundle, path, input.data, input.idempotencyKey || 'preview');
    const size = byteLength(
      format === 'text/plain' && typeof input.data === 'string' ? input.data : (JSON.stringify(encoded) ?? ''),
    );
    const maximum = Math.min((path.rules.$size as any)?.max ?? 131072, bundle.storage ? 16384 : 131072);
    const minimum = (path.rules.$size as any)?.min ?? 0;
    if (size < minimum || size > maximum)
      issues.push({ path: '/data', message: `Encoded record must contain ${minimum}–${maximum} bytes.` });
    if (bundle.storage && byteLength(JSON.stringify(input.data) ?? '') > 14336)
      issues.push({ path: '/data', message: 'Catalog data must fit within 14,336 bytes.' });
    return {
      valid: issues.length === 0,
      issues,
      protocolId: id,
      path: input.path,
      data: input.data,
      metadata: {
        recordId: input.recordId,
        parentContextId: input.parentContextId,
        recipient: input.recipient,
        protocolRole: input.protocolRole,
        tags: input.tags,
        dataFormat: format,
      },
      immutable: path.immutable,
      encrypted: path.encrypted,
    };
  }
  private async dto(
    bundle: ProtocolBundle,
    path: ProtocolPathDescriptor,
    record: DwnRecord<any>,
  ): Promise<ProtocolRecord> {
    const raw = record.dataFormat === 'text/plain' ? await record.data.text() : await record.data.json();
    const data = await inner(bundle, path, raw);
    const issues = await this.errors(path.schema, data, bundle.schemas);
    if (issues.length)
      throw new BrowserProtocolError('The stored record does not match its declared schema.', 400, issues);
    return {
      id: record.id,
      path: path.path,
      data,
      createdAt: record.dateCreated,
      updatedAt: record.timestamp,
      contextId: record.contextId,
      ...(record.contextId?.includes('/')
        ? { parentContextId: record.contextId.split('/').slice(0, -1).join('/') }
        : {}),
      recipient: record.recipient,
      tags: record.tags,
      protocolRole: record.moduleRole,
      dataFormat: record.dataFormat || '',
      encrypted: !!record.encryption,
      immutable: path.immutable,
    };
  }
  private async localAuthorized(api: Enbox, uri: string): Promise<boolean> {
    if (!api.delegateDid) return true;
    try {
      const checked = new Set<string>();
      for (const messageType of [DwnInterface.RecordsRead, DwnInterface.RecordsQuery]) {
        const { grant } = await api.agent.permissions.getPermissionForRequest({
          connectedDid: api.connectedDid,
          delegateDid: api.delegateDid,
          delegate: true,
          messageType,
          module: uri,
        });
        if (
          !checked.has(grant.id) &&
          (await api.agent.permissions.isGrantRevoked({
            author: api.delegateDid,
            target: api.connectedDid,
            grantRecordId: grant.id,
            remote: false,
          }))
        )
          return false;
        checked.add(grant.id);
      }
      return true;
    } catch {
      return false;
    }
  }
  async records(id: string, input: RecordQuery) {
    const bundle = await this.bundle(id);
    const path = this.path(bundle, input.path);
    if (!path.supported) throw new BrowserProtocolError(path.reason!);
    const limit = Math.max(1, Math.min(100, Number(input.limit) || 30));
    const selection = await browserHash(
      browserCanonical({
        id,
        path: input.path,
        limit,
        parentContextId: input.parentContextId,
        protocolRole: input.protocolRole,
        query: input.query,
      }),
    );
    const queryFilter = {
      module: bundle.definition.module,
      modulePath: path.path,
      ...(path.schemaUri ? { schema: path.schemaUri } : {}),
      ...(input.parentContextId ? { contextId: input.parentContextId } : {}),
    };
    const buildPage = async (targetApi: Enbox, localOnly: boolean) => {
      let cursor: any;
      if (input.cursor) {
        const stored = this.cursors.get(input.cursor);
        if (
          !stored ||
          stored.owner !== targetApi.connectedDid ||
          stored.expiresAt < Date.now() ||
          stored.selection !== selection
        )
          throw new BrowserProtocolError('The record continuation expired. Reload the list.', 410);
        cursor = stored.cursor;
      }
      const page = await targetApi.dwn.records.query({
        ...(localOnly ? {} : { from: targetApi.connectedDid }),
        filter: queryFilter,
        pagination: { limit, ...(cursor ? { cursor } : {}) },
        ...(input.protocolRole ? { moduleRole: input.protocolRole } : {}),
      });
      if (page.status.code >= 300)
        throw new BrowserProtocolError(
          'The DWN could not complete the query. Check wallet access or retry.',
          page.status.code,
        );
      const records: ProtocolRecord[] = [];
      for (const record of page.records) records.push(await this.dto(bundle, path, record));
      let nextCursor: string | undefined;
      if (page.cursor) {
        for (const [key, value] of this.cursors) if (value.expiresAt < Date.now()) this.cursors.delete(key);
        if (this.cursors.size > 100) this.cursors.clear();
        nextCursor = crypto.randomUUID();
        this.cursors.set(nextCursor, {
          owner: targetApi.connectedDid,
          selection,
          cursor: page.cursor,
          expiresAt: Date.now() + 600000,
        });
      }
      const query = input.query?.trim().toLocaleLowerCase();
      return {
        records: query
          ? records.filter(record => JSON.stringify(record.data).toLocaleLowerCase().includes(query))
          : records,
        incomplete: !!page.cursor,
        ...(nextCursor ? { nextCursor } : {}),
      };
    };
    try {
      const api = await this.access(bundle.definition.module);
      return await buildPage(api, false);
    } catch (error) {
      if (!this.options.getLocalEnbox || isAuthOrConflictError(error)) throw error;
      const localApi = await this.options.getLocalEnbox();
      if (!(await this.localAuthorized(localApi, bundle.definition.module))) throw error;
      return buildPage(localApi, true);
    }
  }
  async getRecord(
    id: string,
    selection: { recordId: string; path: string; protocolRole?: string; parentContextId?: string },
  ) {
    const bundle = await this.bundle(id);
    const path = this.path(bundle, selection.path);
    const readFrom = async (targetApi: Enbox, localOnly: boolean) => {
      const record = await (targetApi.using(browserTypedProtocol(bundle)).records.read as any)(path.path, {
        ...(localOnly ? {} : { from: targetApi.connectedDid }),
        filter: { recordId: selection.recordId },
        moduleRole: selection.protocolRole,
        within: selection.parentContextId,
      });
      if (!record) throw new BrowserProtocolError('Record not found.', 404);
      return this.dto(bundle, path, record);
    };
    try {
      const api = await this.access(bundle.definition.module);
      return await readFrom(api, false);
    } catch (error) {
      if (!this.options.getLocalEnbox || isAuthOrConflictError(error)) throw error;
      const localApi = await this.options.getLocalEnbox();
      if (!(await this.localAuthorized(localApi, bundle.definition.module))) throw error;
      return readFrom(localApi, true);
    }
  }
  async save(id: string, input: ProtocolRecordInput): Promise<BrowserSaveResult> {
    const api = await this.options.getEnbox();
    const key = api.connectedDid + ':' + (input.idempotencyKey || 'missing');
    return withBrowserLock('enbox-record:' + key, () => this.saveOnce(id, input, api));
  }
  private async saveOnce(id: string, input: ProtocolRecordInput, expected: Enbox): Promise<BrowserSaveResult> {
    const api = await this.access(undefined, expected);
    const preview = await this.prepare(id, input);
    if (!preview.valid) throw new BrowserProtocolError('Correct the highlighted record fields.', 400, preview.issues);
    if (typeof input.idempotencyKey !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(input.idempotencyKey))
      throw new BrowserProtocolError('A stable idempotency key is required.');
    const bundle = await this.bundle(id, api);
    const path = this.path(bundle, input.path);
    await this.access(bundle.definition.module, api, 'write');
    const committed = async (record: ProtocolRecord): Promise<BrowserSaveResult> => {
      // Search is a rebuildable cache. A cache failure must not turn an
      // already-confirmed DWN write into a retry that could duplicate it.
      try {
        await this.options.onRecordChanged?.({ owner: api.connectedDid, protocol: bundle.definition.module, record });
      } catch {}
      return { committed: true, record };
    };
    const typed = api.using(
      browserTypedProtocol(bundle, { path: input.path, dataFormat: preview.metadata.dataFormat }),
    );
    const digest = await browserHash(browserCanonical({ id, ...input, idempotencyKey: undefined }));
    const receiptKey = 'write:' + input.idempotencyKey;
    let receipt = (await this.metadata<Receipt>('opReceipt', receiptKey, api))?.value;
    if (receipt?.state === 'rejected') receipt = undefined;
    if (receipt && receipt.digest !== digest)
      throw new BrowserProtocolError('This save key belongs to a different draft.', 409);
    const pending = (): BrowserSaveResult => ({
      committed: false,
      status: 'pending',
      idempotencyKey: input.idempotencyKey!,
      message:
        'The remote write is not confirmed. Retry this same draft to reconcile it without creating another record.',
    });
    const match = async (record: DwnRecord<any>) => {
      const dto = await this.dto(bundle, path, record);
      if (
        browserCanonical(dto.data) !== browserCanonical(bundle.storage ? ordered(path.schema, input.data) : input.data)
      )
        return undefined;
      if (input.tags !== undefined && browserCanonical(dto.tags ?? {}) !== browserCanonical(input.tags))
        return undefined;
      if (input.recipient !== undefined && dto.recipient !== input.recipient) return undefined;
      if (input.parentContextId !== undefined && dto.parentContextId !== input.parentContextId) return undefined;
      if (preview.metadata.dataFormat !== dto.dataFormat) return undefined;
      return dto;
    };
    if (receipt) {
      if (receipt.recordId) {
        const found = await (typed.records.read as any)(path.path, {
          from: api.connectedDid,
          filter: { recordId: receipt.recordId },
          moduleRole: input.protocolRole,
          within: input.parentContextId,
        });
        if (found) {
          const record = await match(found);
          if (record) return committed(record);
        }
      } else {
        const page = await (typed.records.query as any)(path.path, {
          from: api.connectedDid,
          filter: {
            dateCreated: {
              from: receipt.timestamp,
              to: new Date(Date.parse(receipt.timestamp) + 1).toISOString().replace('Z', '000Z'),
            },
          },
          pagination: { limit: 2 },
          moduleRole: input.protocolRole,
          within: input.parentContextId,
        });
        const matches: ProtocolRecord[] = [];
        for (const record of page.records)
          if (record.dateCreated === receipt.timestamp) {
            const found = await match(record);
            if (found) matches.push(found);
          }
        if (matches.length === 1) {
          await this.putMetadata(
            'opReceipt',
            receiptKey,
            { ...receipt, state: 'committed', recordId: matches[0].id },
            api,
          );
          return committed(matches[0]);
        }
      }
      return pending();
    }
    if (!input.recordId && path.parentPath && input.parentContextId) {
      const segments = input.parentContextId.split('/');
      const parent = await (typed.records.read as any)(path.parentPath, {
        from: api.connectedDid,
        filter: { recordId: segments.at(-1) },
        ...(segments.length > 1 ? { within: segments.slice(0, -1).join('/') } : {}),
      });
      if (!parent || parent.contextId !== input.parentContextId)
        throw new BrowserProtocolError('Choose a parent record at the required protocol path.', 400, [
          { path: '/parentContextId', message: 'The parent record was not found.' },
        ]);
    }
    let existing: any;
    const isProfileOrPrefsSingleton =
      (path.rules.$recordLimit as any)?.max === 1 &&
      (bundle.definition.module === PROFILE_PROTOCOL_URI || bundle.definition.module === PREFERENCES_PROTOCOL_URI);
    if (isProfileOrPrefsSingleton) {
      const singletonPage = await (typed.records.query as any)(path.path, {
        from: api.connectedDid,
        within: input.parentContextId,
        pagination: { limit: 1 },
      });
      if (singletonPage.records.length) {
        existing = singletonPage.records[0];
      }
    } else if (!input.recordId && (path.rules.$recordLimit as any)?.max === 1) {
      const singletonPage = await (typed.records.query as any)(path.path, {
        from: api.connectedDid,
        within: input.parentContextId,
        pagination: { limit: 1 },
      });
      if (singletonPage.records.length) {
        throw new BrowserProtocolError('This path allows one visible record per parent. Edit the existing record.');
      }
    }
    if (!existing && input.recordId) {
      existing = await (typed.records.read as any)(path.path, {
        from: api.connectedDid,
        filter: { recordId: input.recordId },
        moduleRole: input.protocolRole,
        within: input.parentContextId,
      });
      if (!existing) throw new BrowserProtocolError('Record not found.', 404);
    }
    if (existing) {
      if (input.parentContextId && input.parentContextId !== existing.contextId?.split('/').slice(0, -1).join('/'))
        throw new BrowserProtocolError('The record parent cannot change.');
      if (input.recipient && input.recipient !== existing.recipient)
        throw new BrowserProtocolError('The record recipient cannot change.');
      if (preview.metadata.dataFormat !== existing.dataFormat)
        throw new BrowserProtocolError('The record data format cannot change.');
    }
    receipt = {
      digest,
      timestamp: Time.getCurrentTimestamp(),
      path: input.path,
      state: 'submitted',
      recordId: existing?.id || input.recordId,
    };
    await this.putMetadata('opReceipt', receiptKey, receipt, api);
    try {
      await this.access(bundle.definition.module, api);
      const data = await encodeBrowserRecord(bundle, path, input.data, input.idempotencyKey);
      const shouldPublish = bundle.definition.module === PROFILE_PROTOCOL_URI && path.path === 'profile';
      const saved = existing
        ? await updateRemoteRecord(
            api,
            existing,
            new Blob([preview.metadata.dataFormat === 'text/plain' ? (data as string) : JSON.stringify(data)], {
              type: preview.metadata.dataFormat,
            }),
            { tags: input.tags, protocolRole: input.protocolRole, ...(shouldPublish ? { published: true } : {}) },
          )
        : await (typed.records.create as any)(path.path, {
            from: api.connectedDid,
            data,
            dateCreated: receipt.timestamp,
            messageTimestamp: receipt.timestamp,
            ...(shouldPublish ? { published: true } : {}),
            parentContextId: input.parentContextId,
            recipient: input.recipient,
            tags: input.tags,
            moduleRole: input.protocolRole,
          });
      if (isProfileOrPrefsSingleton && input.recordId && existing && input.recordId !== existing.id) {
        await api.dwn.records.delete({ from: api.connectedDid, recordId: input.recordId }).catch(() => {});
      }
      receipt.recordId = saved.id;
      await this.putMetadata('opReceipt', receiptKey, receipt, api);
      const confirmed = await (typed.records.read as any)(path.path, {
        from: api.connectedDid,
        filter: { recordId: saved.id },
        moduleRole: input.protocolRole,
        within: input.parentContextId,
      });
      const record = confirmed ? await match(confirmed) : undefined;
      if (!record) return pending();
      await this.putMetadata('opReceipt', receiptKey, { ...receipt, state: 'committed' }, api);
      return committed(record);
    } catch (error) {
      const status = Number((error as any).status?.code ?? (error as any).status);
      if (status === 413) {
        await this.putMetadata('opReceipt', receiptKey, { ...receipt, state: 'rejected' }, api);
        throw new BrowserProtocolError(
          'This record is too large to save to your Enbox Node.',
          413,
          [],
          'DWN_PAYLOAD_TOO_LARGE',
        );
      }
      if (status === 507 || status === 402) {
        await this.putMetadata('opReceipt', receiptKey, { ...receipt, state: 'rejected' }, api);
        throw new BrowserProtocolError(
          'Your Enbox Node storage is full. Add more storage in Enbox Wallet and retry.',
          status,
          [],
          'DWN_STORAGE_FULL',
        );
      }
      if (status >= 400 && status < 500) {
        await this.putMetadata('opReceipt', receiptKey, { ...receipt, state: 'rejected' }, api);
        throw new BrowserProtocolError(
          'Your Enbox Node rejected this save. Check your wallet access and the record fields.',
          status,
        );
      }
      return pending();
    }
  }
}
