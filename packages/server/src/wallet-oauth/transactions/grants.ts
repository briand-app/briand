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
import { BRIAND_PROTOCOL_URI, BriandProtocol } from '@briand/shared/briand-protocol';
import { resolveOwnerDwnEndpoints } from '../../dwn-endpoints.js';
import type { EncryptedTransactionPayload, VerifiedWalletSession } from './types.js';

export const CORE_DELEGATED_PROTOCOLS = [BRIAND_PROTOCOL_URI, PROFILE_PROTOCOL_URI] as const;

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

/** OAuth connect delegates only core Briand + Profile read access; personal collection grants live on `entry.moduleAccess`. */
export function buildReadOnlyConnectPermissionRequests(): {
  permissionRequests: ConnectPermissionRequest[];
  scopeProtocols: string[];
} {
  const permissionRequests = [
    buildReadOnlyPermissionRequest(BriandProtocol.definition),
    buildReadOnlyPermissionRequest(ProfileDefinition as unknown as ModuleDefinition),
  ];
  assertConnectPermissionRequests(permissionRequests);
  return {
    permissionRequests,
    scopeProtocols: [...CORE_DELEGATED_PROTOCOLS],
  };
}

export function assertReadOnlyGrants(
  grants: DataEncodedRecordsWriteMessage[],
  sessionRevocations: readonly SessionRevocation[],
  allowedModules: ReadonlySet<string>,
  expectedOwnerDid: string,
  expectedDelegateDid: string,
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
    if (parsed.grantee !== expectedDelegateDid) throw new Error('Permission grant grantee mismatch.');
    if (parsed.grantor !== expectedOwnerDid) throw new Error('Permission grant grantor mismatch.');
    const scope = parsed.scope as { interface: string; method: string; module?: string; contextId?: string };
    if (scope.interface === DwnInterfaceName.Messages) {
      throw new Error('MessagesRead grants are forbidden on delegated MCP sessions.');
    }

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
    if (!scope.module || !allowedModules.has(scope.module)) {
      throw new Error(`Grant scope module "${String(scope.module)}" was not requested.`);
    }
    if (scope.interface === DwnInterfaceName.Records) hasRecordReadGrant = true;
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
  const connectRes = await openResponse({
    jwe: responseJwe,
    recipientPrivateKey: responsePrivateKey,
    expected: {
      clientDid: activeRequest.clientDid,
      nonce: activeRequest.nonce,
      state: activeRequest.state,
      ...(walletEpk ? { handshakeKey: walletEpk } : {}),
      ...(payload.expectedOwnerDid ? { providerDid: payload.expectedOwnerDid } : {}),
    },
  });
  if (!connectRes.authenticationProof) {
    throw new Error('Missing mandatory authenticationProof in delegated connect response.');
  }
  const verifiedProof = await verifyOwnerAuthenticationProof({
    proof: connectRes.authenticationProof,
    request: activeRequest,
    providerDid: connectRes.providerDid,
    expected: { audience: payload.audience, challenge: payload.challenge },
    resolver: params.didResolver,
  });
  if (!connectRes.delegatePortableDid || !isPortableDid(connectRes.delegatePortableDid)) {
    throw new Error('Missing valid delegatePortableDid in connect response.');
  }
  if (connectRes.delegatePortableDid.uri !== connectRes.delegateDid) {
    throw new Error('delegatePortableDid URI mismatch.');
  }
  const { portableDid: augmentedDelegateDid } = await ensureDelegateX25519PrivateKey(connectRes.delegatePortableDid);
  assertReadOnlyGrants(
    connectRes.delegateGrants,
    connectRes.sessionRevocations ?? [],
    new Set(payload.scopeProtocols),
    verifiedProof.subject,
    augmentedDelegateDid.uri,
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
