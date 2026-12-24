import type { Enbox, Record as DwnRecord } from '@enbox/api';
import { DwnInterface } from '@enbox/agent';
import { sha256Hex as browserHash } from '@briand/shared/capability-contract';
import { DateSort, ModulesQuery } from '@enbox/dwn-sdk-js';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { moduleDescription, moduleDirectory, moduleTitle } from '@briand/shared/module-directory';
import { appModuleParentOptions } from '@briand/shared/personal-apps';
import { createTypedProtocol, findDirectoryBundle } from '@briand/shared/typed-module';
import {
  canonicalJson as browserCanonical,
  protocolPaths,
  type FieldIssue,
  type ModuleAccess,
  type ProtocolBundle,
  type ProtocolDetail,
  type ProtocolPathDescriptor,
  type ProtocolRecord,
  type ProtocolSummary,
} from '@briand/shared/record-schema';
import { isReservedModule } from '@briand/shared/reserved-modules';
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

export const ACCESS_PERMISSIONS: Record<ModuleAccess, readonly ModuleAccess[]> = {
  read: ['read'],
  write: ['read', 'write'],
  delete: ['read', 'write', 'delete'],
};

const DELEGATED_RECORD_METHODS: Record<ModuleAccess, readonly DwnInterface[]> = {
  read: [DwnInterface.RecordsRead, DwnInterface.RecordsQuery],
  write: [DwnInterface.RecordsWrite],
  delete: [DwnInterface.RecordsDelete],
};

/**
 * Checks whether `api`'s delegate holds (optionally unrevoked) permissions for the
 * given DWN record operations on `module`.
 */
export async function hasDelegatedModuleGrants(
  api: Enbox,
  module: string,
  permissions: readonly ModuleAccess[],
  options: { revocation?: 'none' | 'local' | 'remote'; onUnexpectedError?: (error: unknown) => never } = {},
): Promise<boolean> {
  if (!api.delegateDid) return true;
  const revocation = options.revocation ?? 'none';
  try {
    const checked = new Set<string>();
    for (const permission of permissions) {
      for (const messageType of DELEGATED_RECORD_METHODS[permission]) {
        const { grant } = await api.agent.permissions.getPermissionForRequest({
          connectedDid: api.connectedDid,
          delegateDid: api.delegateDid,
          delegate: true,
          messageType,
          module,
        });
        if (revocation !== 'none' && !checked.has(grant.id)) {
          if (
            await api.agent.permissions.isGrantRevoked({
              author: api.delegateDid,
              target: api.connectedDid,
              grantRecordId: grant.id,
              remote: revocation === 'remote',
            })
          ) {
            return false;
          }
          checked.add(grant.id);
        }
      }
    }
    return true;
  } catch (error) {
    if (options.onUnexpectedError && !(error instanceof Error && error.name === 'PermissionGrantNotFoundError')) {
      options.onUnexpectedError(error);
    }
    return false;
  }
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
}

type RecordQuery = {
  path: string;
  limit?: number;
  cursor?: string;
  parentContextId?: string;
  protocolRole?: string;
  query?: string;
};

/** All record and library traffic goes directly from this browser to the user's
 * DWN. Built-in catalog modules only; the assistant server has no role in these reads. */
export class BrowserProtocolService {
  private readonly cursors = new Map<
    string,
    { owner: string; selection: string; cursor: unknown; expiresAt: number }
  >();
  private listInFlight?: { api: Enbox; promise: Promise<ProtocolSummary[]> };

  constructor(private readonly options: BrowserProtocolOptions) {}

  private async authorized(api: Enbox, uri: string, access: ModuleAccess = 'read') {
    if (this.options.isAuthorized) return this.options.isAuthorized(uri, access);
    return hasDelegatedModuleGrants(api, uri, ACCESS_PERMISSIONS[access], { revocation: 'remote' });
  }

  private async access(uri?: string, expected?: Enbox, access: ModuleAccess = 'read') {
    const api = await this.options.getEnbox();
    if (expected && (api.connectedDid !== expected.connectedDid || api.delegateDid !== expected.delegateDid))
      throw new BrowserProtocolError('The connected wallet changed. Reload before continuing this operation.', 409);
    if (uri && !(await this.authorized(api, uri, access)))
      throw new BrowserProtocolError('Approve this browser’s access to the protocol in Enbox Wallet.', 403);
    return api;
  }

  private catalogBundles(): ProtocolBundle[] {
    return moduleDirectory().map(item => item.bundle);
  }

  async bundle(id: string): Promise<ProtocolBundle> {
    const fromCatalog = PROTOCOL_CATALOG.find(item => item.id === id || item.definition.module === id);
    if (fromCatalog && !isReservedModule(fromCatalog.definition.module)) return fromCatalog;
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
    let publishedInstalled: Set<string> | null = null;
    try {
      const api = await this.options.getEnbox();
      publishedInstalled = await this.publishedInstalledModules(api);
    } catch {
      /* The packaged directory remains usable if offline or unauthenticated. */
    }
    const approved = new Set<string>();
    if (this.options.approvedProtocols) {
      try {
        for (const uri of await this.options.approvedProtocols()) approved.add(uri);
      } catch {
        /* Wallet prioritization is optional and non-fatal. */
      }
    }
    const bundles = this.catalogBundles();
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
    const bundles = this.catalogBundles();
    let api: Enbox;
    try {
      api = await this.options.getEnbox();
    } catch {
      return bundles.map(bundle => ({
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
      const publishedInstalled = await this.publishedInstalledModules(api);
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
    const bundle = await this.bundle(id);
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

  private path(bundle: ProtocolBundle, path: string) {
    const descriptor = typeof path === 'string' ? protocolPaths(bundle).find(item => item.path === path) : undefined;
    if (!descriptor) throw new BrowserProtocolError('Choose a record path declared by the protocol.');
    return descriptor;
  }

  private async dto(path: ProtocolPathDescriptor, record: DwnRecord<any>): Promise<ProtocolRecord> {
    const data = record.dataFormat === 'text/plain' ? await record.data.text() : await record.data.json();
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
    return hasDelegatedModuleGrants(api, uri, ['read'], { revocation: 'local' });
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
      for (const record of page.records) records.push(await this.dto(path, record));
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
      return this.dto(path, record);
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
}
