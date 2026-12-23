import { ensureDelegateX25519PrivateKey } from '@enbox/agent';
import {
  assertConnectPermissionRequests,
  openResponse,
  verifyOwnerAuthenticationProof,
  type ConnectAuthenticationResolver,
  type ConnectPermissionRequest,
  type ConnectRequest,
  type SessionRevocation,
} from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';
import { isPortableDid } from '@enbox/dids';
import {
  DwnInterfaceName,
  DwnMethodName,
  PermissionGrant,
  PermissionsModule,
  type DataEncodedRecordsWriteMessage,
  type ModuleDefinition,
} from '@enbox/dwn-sdk-js';
import { ProfileDefinition } from '@enbox/modules';
import { PROFILE_PROTOCOL_URI, stripModuleAgentGuidance } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { BRIAND_PROTOCOL_URI, BriandProtocol } from '@briand/shared/briand-protocol';
import { resolveOwnerDwnEndpoints } from '../../dwn-endpoints.js';
import type { EncryptedTransactionPayload, VerifiedWalletSession } from './types.js';

export function buildReadOnlyPermissionRequest(definition: ModuleDefinition): ConnectPermissionRequest {
  return {
    moduleDefinition: stripModuleAgentGuidance(definition),
    permissionScopes: [
      {
        module: definition.module,
        interface: DwnInterfaceName.Modules,
        method: DwnMethodName.Query,
      },
      {
        module: definition.module,
        interface: DwnInterfaceName.Records,
        method: DwnMethodName.Read,
      },
    ],
  };
}

export function buildReadOnlyConnectPermissionRequests(
  requestedProtocols: readonly string[] = [],
  extraDefinitions: readonly ModuleDefinition[] = [],
): { permissionRequests: ConnectPermissionRequest[]; scopeProtocols: string[] } {
  const byModuleUri = new Map<string, ModuleDefinition>();
  byModuleUri.set(BRIAND_PROTOCOL_URI, BriandProtocol.definition);
  byModuleUri.set(PROFILE_PROTOCOL_URI, ProfileDefinition as unknown as ModuleDefinition);

  const requested = new Set(requestedProtocols);
  const available = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle.definition]));
  for (const extra of extraDefinitions) if (!available.has(extra.module)) available.set(extra.module, extra);
  const direct = new Set([BRIAND_PROTOCOL_URI, PROFILE_PROTOCOL_URI]);
  const visit = (definition: ModuleDefinition, visiting = new Set<string>()) => {
    if (visiting.has(definition.module)) throw new Error('Cyclic module dependency.');
    if (byModuleUri.has(definition.module)) return;
    const next = new Set([...visiting, definition.module]);
    for (const uri of Object.values(definition.uses ?? {})) {
      const provider = available.get(uri);
      if (!provider) throw new Error('Missing module provider: ' + uri);
      visit(provider, next);
    }
    byModuleUri.set(definition.module, definition);
  };
  for (const bundle of PROTOCOL_CATALOG) if (requested.has(bundle.id)) requested.add(bundle.definition.module);
  for (const uri of requested) {
    const definition = available.get(uri);
    if (definition) {
      direct.add(uri);
      visit(definition);
    }
  }

  const permissionRequests: ConnectPermissionRequest[] = [];
  for (const def of byModuleUri.values()) {
    const request = buildReadOnlyPermissionRequest(def);
    if (!direct.has(def.module))
      request.permissionScopes = request.permissionScopes.filter(scope => scope.interface === DwnInterfaceName.Modules);
    permissionRequests.push(request);
  }
  assertConnectPermissionRequests(permissionRequests);
  return {
    permissionRequests,
    scopeProtocols: [...direct],
  };
}

export function assertReadOnlyGrants(
  grants: DataEncodedRecordsWriteMessage[],
  sessionRevocations: readonly SessionRevocation[],
  allowedModules: ReadonlySet<string>,
  expectedOwnerDid: string,
  expectedDelegateDid: string,
  transitiveQueryModules: ReadonlySet<string> = new Set(),
): void {
  if (!Array.isArray(grants) || grants.length === 0) {
    throw new Error('Delegated connect response contained no permission grants.');
  }
  const revocationGrantIds = new Map<string, string>();
  for (const rev of sessionRevocations ?? []) {
    revocationGrantIds.set(rev.revocationGrantId, rev.grantId);
  }
  const allGrantRecordIds = new Set(grants.map(g => g.recordId));

  let hasRecordReadGrant = false;
  for (const grantMsg of grants) {
    const parsed = PermissionGrant.parse(grantMsg);
    if (parsed.grantee !== expectedDelegateDid) {
      throw new Error('Permission grant grantee mismatch.');
    }
    if (parsed.grantor !== expectedOwnerDid) {
      throw new Error('Permission grant grantor mismatch.');
    }
    const scope = parsed.scope as {
      interface: string;
      method: string;
      module?: string;
      contextId?: string;
    };
    if (scope.interface === DwnInterfaceName.Messages) {
      throw new Error('MessagesRead grants are forbidden on delegated MCP sessions.');
    }

    // Per-grant contextId-scoped session-revocation grants minted by executeConnectApproval
    const revokedTargetId = revocationGrantIds.get(parsed.id);
    if (
      revokedTargetId !== undefined &&
      allGrantRecordIds.has(revokedTargetId) &&
      scope.interface === DwnInterfaceName.Records &&
      scope.method === DwnMethodName.Write &&
      scope.module === PermissionsModule.uri &&
      scope.contextId === revokedTargetId
    ) {
      continue;
    }

    if (
      scope.method === DwnMethodName.Write ||
      scope.method === DwnMethodName.Delete ||
      scope.method === DwnMethodName.Configure
    ) {
      throw new Error(`Mutating grant ${scope.interface}.${scope.method} is forbidden.`);
    }
    const isRecordsReadOrQuery =
      scope.interface === DwnInterfaceName.Records &&
      (scope.method === DwnMethodName.Read || scope.method === DwnMethodName.Query);
    const isModulesQuery = scope.interface === DwnInterfaceName.Modules && scope.method === DwnMethodName.Query;
    if (!isRecordsReadOrQuery && !isModulesQuery) {
      throw new Error(`Unsupported grant scope ${scope.interface}.${scope.method}.`);
    }
    const moduleUri = scope.module;
    const allowedDirect = Boolean(moduleUri && allowedModules.has(moduleUri));
    const allowedTransitiveQuery = Boolean(isModulesQuery && moduleUri && transitiveQueryModules.has(moduleUri));
    if (!allowedDirect && !allowedTransitiveQuery) {
      throw new Error(`Grant scope module "${String(scope.module)}" was not requested.`);
    }
    if (scope.interface === DwnInterfaceName.Records) {
      hasRecordReadGrant = true;
    }
  }
  if (!hasRecordReadGrant) {
    throw new Error('Delegated connect response lacked Records.Read grant.');
  }
}

export async function verifyConnectResponsePayload(params: {
  payload: EncryptedTransactionPayload;
  responseJwe: string;
  responsePrivateKey: Jwk;
  activeRequest: ConnectRequest;
  walletEpk: Jwk | undefined;
  didResolver: ConnectAuthenticationResolver;
  defaultDwnEndpoints: readonly string[];
  production: boolean;
}): Promise<{
  verifiedProof: Awaited<ReturnType<typeof verifyOwnerAuthenticationProof>>;
  verifiedSession: VerifiedWalletSession;
}> {
  const { payload, responseJwe, responsePrivateKey, activeRequest, walletEpk } = params;
  const expected = {
    clientDid: activeRequest.clientDid,
    nonce: activeRequest.nonce,
    state: activeRequest.state,
    ...(walletEpk ? { handshakeKey: walletEpk } : {}),
    ...(payload.expectedOwnerDid ? { providerDid: payload.expectedOwnerDid } : {}),
  };
  const connectRes = await openResponse({
    jwe: responseJwe,
    recipientPrivateKey: responsePrivateKey,
    expected,
  });
  if (!connectRes.authenticationProof) {
    throw new Error('Missing mandatory authenticationProof in delegated connect response.');
  }
  const verifiedProof = await verifyOwnerAuthenticationProof({
    proof: connectRes.authenticationProof,
    request: activeRequest,
    providerDid: connectRes.providerDid,
    expected: {
      audience: payload.audience,
      challenge: payload.challenge,
    },
    resolver: params.didResolver,
  });
  if (!connectRes.delegatePortableDid || !isPortableDid(connectRes.delegatePortableDid)) {
    throw new Error('Missing valid delegatePortableDid in connect response.');
  }
  if (connectRes.delegatePortableDid.uri !== connectRes.delegateDid) {
    throw new Error('delegatePortableDid URI mismatch.');
  }
  const { portableDid: augmentedDelegateDid } = await ensureDelegateX25519PrivateKey(connectRes.delegatePortableDid);
  const directModules = new Set(payload.scopeProtocols);
  const transitiveQueryModules = new Set<string>();
  for (const req of activeRequest.permissionRequests ?? []) {
    const uri = req.moduleDefinition?.module;
    if (!uri || directModules.has(uri)) continue;
    const onlyModulesQuery =
      req.permissionScopes.length > 0 &&
      req.permissionScopes.every(
        scope => scope.interface === DwnInterfaceName.Modules && scope.method === DwnMethodName.Query,
      );
    if (onlyModulesQuery) {
      transitiveQueryModules.add(uri);
    }
  }
  assertReadOnlyGrants(
    connectRes.delegateGrants,
    connectRes.sessionRevocations ?? [],
    directModules,
    verifiedProof.subject,
    augmentedDelegateDid.uri,
    transitiveQueryModules,
  );
  const dwnEndpoints = await resolveOwnerDwnEndpoints(verifiedProof.subject, params.didResolver, {
    fallback: [...params.defaultDwnEndpoints],
    allowLoopback: !params.production,
  });
  return {
    verifiedProof,
    verifiedSession: {
      mode: 'delegate-read',
      ownerDid: verifiedProof.subject,
      providerDid: connectRes.providerDid,
      authenticatedAt: verifiedProof.issuedAt,
      delegatePortableDid: augmentedDelegateDid,
      delegateGrants: connectRes.delegateGrants,
      sessionRevocations: connectRes.sessionRevocations,
      dwnEndpoints,
      scopeProtocols: [...payload.scopeProtocols],
    },
  };
}
