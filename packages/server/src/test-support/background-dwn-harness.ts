import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { defineApplicationManifest, Enbox, getApplicationModuleRequests } from '@enbox/api';
import { normalizeModuleRequests, type ModulePermissionRequest } from '@enbox/auth';
import type { EnboxRpc, DwnRpcResponse } from '@enbox/dwn-clients';
import { DataStream, type GenericMessage } from '@enbox/dwn-sdk-js';
import { AssistantProtocol } from '@briand/shared/protocol';
import { BACKGROUND_CONTEXT_ID } from '@briand/shared/workspace-protocol';
import { findStarterModulePack, starterPackToBundle, STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { typedProtocol } from '../protocols.js';
import { DelegatedDwnSessionPool } from '../mcp/delegated-dwn-store.js';
import { createDefaultLocalConnectorEntry } from '../mcp/mcp-server.js';

/** A real DWN, real wallet approval and real SDK crypto, with only HTTP replaced
 * by in-process delivery. Useful for testing persistence rather than fake IDs. */
export async function createBackgroundDwnHarness(
  options: { startWithoutStock?: boolean; canonicalStock?: boolean } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'enbox-background-dwn-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: dir,
  });
  await harness.createAgentDid({ publish: false });
  let dropWriteAck = false;
  let failBeforeWrite = false;
  const endpoint = 'https://owner-selected.storage.test/dwn';
  const rpc: EnboxRpc = {
    transportProtocols: ['http:', 'https:'],
    async sendDwnRequest(request) {
      const raw = JSON.parse(JSON.stringify(request.message)) as GenericMessage;
      let dataStream: ReadableStream<Uint8Array> | undefined;
      if (request.data instanceof Uint8Array) dataStream = DataStream.fromBytes(request.data);
      else if (typeof request.data === 'string')
        dataStream = DataStream.fromBytes(new TextEncoder().encode(request.data));
      else if (request.data && typeof (request.data as ReadableStream<Uint8Array>).getReader === 'function')
        dataStream = DataStream.fromBytes(await DataStream.toBytes(request.data as ReadableStream<Uint8Array>));
      if (
        failBeforeWrite &&
        raw.descriptor.interface === 'Records' &&
        raw.descriptor.method === 'Write' &&
        (raw.descriptor as any).module ===
          (options.canonicalStock ? 'https://enbox.id/modules/stock-watchlists/v1' : STOCKS_PROTOCOL_URI)
      ) {
        failBeforeWrite = false;
        throw new Error('Simulated loss before remote admission.');
      }
      const result = await harness.dwn.processMessage(request.targetDid, raw, dataStream ? { dataStream } : undefined);
      if (
        dropWriteAck &&
        !(raw.descriptor as any).modulePath?.startsWith('$') &&
        raw.descriptor.interface === 'Records' &&
        raw.descriptor.method === 'Write' &&
        (raw.descriptor as any).module ===
          (options.canonicalStock ? 'https://enbox.id/modules/stock-watchlists/v1' : STOCKS_PROTOCOL_URI)
      ) {
        dropWriteAck = false;
        throw new Error('Simulated connection loss AFTER remote write admission.');
      }
      return result as DwnRpcResponse;
    },
    async applyReplicatedMessage(request) {
      return harness.dwn.applyReplicatedMessage(request.targetDid, structuredClone(request.message) as GenericMessage);
    },
    async sendDidRequest() {
      return { ok: false, status: { code: 501, message: 'Not used' } };
    },
    async getServerInfo(url) {
      return {
        maxFileSize: 10 * 1024 * 1024,
        registrationRequirements: [],
        server: 'test-dwn',
        sdkVersion: 'test',
        url,
        version: 'test',
        webSocketSupport: false,
      };
    },
    async close() {},
  };
  harness.agent.rpc = rpc;
  const owner = await harness.createIdentity({
    name: 'Background test owner',
    publish: false,
    testDwnUrls: [endpoint],
  });
  const stockBundle = options.canonicalStock
    ? PROTOCOL_CATALOG.find(bundle => bundle.id === 'stock-watchlists')!
    : starterPackToBundle(findStarterModulePack(STOCKS_PROTOCOL_URI)!);
  const baseModules = [{ module: AssistantProtocol, permissions: ['read', 'write'] as const }];
  const requestedModules = [
    ...baseModules,
    ...(!options.startWithoutStock
      ? [{ module: typedProtocol(stockBundle), permissions: ['read', 'write', 'delete'] as const }]
      : []),
  ];
  const approval = await executeConnectApproval({
    agent: harness.agent,
    providerDid: owner.did.uri,
    transport: 'relay',
    verifiedRequesterOrigin: 'https://briand.pages.dev',
    request: { appName: 'Background test', permissionRequests: normalizeModuleRequests(requestedModules) },
  });
  const allowedModules = requestedModules.map(item => item.module.definition.module);
  const approvedRequests = new Map<string, ModulePermissionRequest>(
    requestedModules.map(item => [
      item.module.definition.module,
      { module: item.module.definition, permissions: [...item.permissions] },
    ]),
  );
  let hasCustomModule = false;
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid: owner.did.uri,
    clientId: BACKGROUND_CONTEXT_ID,
    allowedProtocols: allowedModules,
  });
  entry.entryId = BACKGROUND_CONTEXT_ID;
  const pool = new DelegatedDwnSessionPool({
    didResolver: harness.agent.did,
    rpcClient: rpc,
    backgroundWrites: true,
    additionalModules: baseModules,
  });
  let generation = 1;
  let sessionPayload = {
    ownerDid: owner.did.uri,
    providerDid: owner.did.uri,
    delegatePortableDid: approval.delegatePortableDid!,
    delegateGrants: approval.delegateGrants!,
    sessionRevocations: approval.sessionRevocations ?? [],
    dwnEndpoints: [endpoint],
    scopeProtocols: allowedModules,
    createdAt: new Date().toISOString(),
  };
  return {
    dir,
    harness,
    owner,
    rpc,
    endpoint,
    allowedModules,
    stockBundle,
    get sessionPayload() {
      return sessionPayload;
    },
    ownerEnbox: new Enbox({ agent: harness.agent, connectedDid: owner.did.uri }),
    loseNextWriteAcknowledgement: () => {
      dropWriteAck = true;
    },
    loseNextWriteBeforeAdmission: () => {
      failBeforeWrite = true;
    },
    approveModule: async (
      bundle: ReturnType<typeof starterPackToBundle>,
      writeOrAccess: boolean | 'read' | 'write' | 'delete' = true,
    ) => {
      const module = bundle.definition.module;
      const permissions =
        writeOrAccess === 'delete'
          ? (['read', 'write', 'delete'] as const)
          : writeOrAccess === false || writeOrAccess === 'read'
            ? (['read'] as const)
            : (['read', 'write'] as const);
      const request = { module: typedProtocol(bundle), permissions };
      const next = await executeConnectApproval({
        agent: harness.agent,
        providerDid: owner.did.uri,
        transport: 'relay',
        verifiedRequesterOrigin: 'https://briand.pages.dev',
        request: {
          appName: 'Module permission test',
          delegateDid: sessionPayload.delegatePortableDid.uri,
          permissionRequests: normalizeModuleRequests(
            getApplicationModuleRequests(defineApplicationManifest({ modules: [request] })),
          ),
        },
      });
      await pool.evictForConnector(owner.did.uri, entry.entryId);
      generation++;
      if (!allowedModules.includes(module)) allowedModules.push(module);
      const prevReq = approvedRequests.get(module);
      approvedRequests.set(module, {
        module: bundle.definition,
        permissions: [...new Set([...(prevReq?.permissions ?? []), ...permissions])],
      });
      if (!PROTOCOL_CATALOG.some(entry => entry.definition.module === module)) hasCustomModule = true;
      sessionPayload = {
        ...sessionPayload,
        delegateGrants: [...sessionPayload.delegateGrants, ...next.delegateGrants!],
        sessionRevocations: [...sessionPayload.sessionRevocations, ...(next.sessionRevocations ?? [])],
        scopeProtocols: [...allowedModules],
        createdAt: new Date().toISOString(),
      };
    },
    renew: async () => {
      const next = await executeConnectApproval({
        agent: harness.agent,
        providerDid: owner.did.uri,
        transport: 'relay',
        verifiedRequesterOrigin: 'https://briand.pages.dev',
        request: { appName: 'Background test renewal', permissionRequests: normalizeModuleRequests(requestedModules) },
      });
      await pool.evictForConnector(owner.did.uri, entry.entryId);
      generation++;
      sessionPayload = {
        ...sessionPayload,
        delegatePortableDid: next.delegatePortableDid!,
        delegateGrants: next.delegateGrants!,
        sessionRevocations: next.sessionRevocations ?? [],
        createdAt: new Date().toISOString(),
      };
    },
    acquire: async () => {
      const handle = await pool.acquireHandle(entry, {
        ...sessionPayload,
        entryId: entry.entryId,
        clientId: entry.clientId,
        grantGeneration: generation,
        allowedProtocols: allowedModules,
        allowedMemoryScopes: entry.allowedMemoryScopes,
        sealedAt: new Date().toISOString(),
        ...(hasCustomModule
          ? { delegatedSession: { ...sessionPayload, moduleRequests: [...approvedRequests.values()] } }
          : {}),
      });
      return { enbox: handle.enbox, allowedModules };
    },
    close: async () => {
      await pool.close();
      await harness.clearStorage();
      await harness.closeStorage();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
