import type { EnboxRpc } from '@enbox/dwn-clients';
import { createDidDhtMethod, DidDht, DidJwk, UniversalResolver, type DidDhtNetworkConfig } from '@enbox/dids';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import { PermissionsModule, RecordsRead } from '@enbox/dwn-sdk-js';
import { DEFAULT_DWN_ENDPOINTS, DwnEndpointError, resolveOwnerDwnEndpoints } from './dwn-endpoints.js';
import { PublicDwnRpcClient } from './dwn-rpc-client.js';

export class WorkspacePermissionCheckError extends Error {
  constructor(
    public code: string,
    message: string,
    public endpointStatuses?: readonly (number | 'unreachable')[],
  ) {
    super(message);
  }
}

const TENANT_INACTIVE_PATTERN = /\b(?:not an active tenant|tenant\b[^.\n]*\bsuspended)\b/i;

/** Revocations are public permission records. This verifier reads only their
 * existence and requires no gateway DWN identity, private key or user delegate. */
export class WorkspaceManagementVerifier {
  private readonly rpc: EnboxRpc;
  private readonly resolver: ConnectAuthenticationResolver;
  private readonly endpoints: string[];
  private readonly retryDelaysMs: readonly number[];
  private readonly pending = new Map<string, Promise<boolean>>();
  constructor(
    private readonly options: {
      rpc?: EnboxRpc;
      didResolver?: ConnectAuthenticationResolver;
      didDhtNetwork?: DidDhtNetworkConfig;
      defaultDwnEndpoints?: readonly string[];
      production?: boolean;
      retryDelaysMs?: readonly number[];
    } = {},
  ) {
    this.rpc =
      options.rpc ??
      new PublicDwnRpcClient({
        allowLoopback: !(options.production ?? process.env.NODE_ENV === 'production'),
        maxResponseBytes: 1024 * 1024,
      });
    this.resolver =
      options.didResolver ??
      new UniversalResolver({
        didResolvers: [options.didDhtNetwork ? createDidDhtMethod(options.didDhtNetwork) : DidDht, DidJwk],
      });
    this.endpoints = [...(options.defaultDwnEndpoints ?? DEFAULT_DWN_ENDPOINTS)];
    this.retryDelaysMs = options.retryDelaysMs ?? [400, 1000];
  }
  async check(ownerDid: string, grantId: string): Promise<boolean> {
    const key = `${ownerDid}\0${grantId}`;
    const existing = this.pending.get(key);
    if (existing) return existing;
    if (this.pending.size >= 32)
      throw new WorkspacePermissionCheckError(
        'WORKSPACE_AUTH_BUSY',
        'Workspace permission checks are busy. Retry shortly.',
      );
    const operation = this.verify(ownerDid, grantId);
    this.pending.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.pending.get(key) === operation) this.pending.delete(key);
    }
  }
  private async verify(ownerDid: string, grantId: string): Promise<boolean> {
    const { message } = await RecordsRead.create({
      filter: { module: PermissionsModule.uri, modulePath: PermissionsModule.revocationPath, parentId: grantId },
    });
    for (let attempt = 0; ; attempt++) {
      let endpoints: string[];
      try {
        endpoints = await resolveOwnerDwnEndpoints(ownerDid, this.resolver, {
          fallback: this.endpoints.slice(0, 1),
          allowLoopback: !(this.options.production ?? process.env.NODE_ENV === 'production'),
        });
      } catch (error) {
        if (error instanceof DwnEndpointError && error.code !== 'DWN_IDENTITY_UNAVAILABLE')
          throw new WorkspacePermissionCheckError('WORKSPACE_DWN_INVALID', error.message);
        if (attempt < this.retryDelaysMs.length) {
          await new Promise(resolve => setTimeout(resolve, this.retryDelaysMs[attempt]));
          continue;
        }
        throw new WorkspacePermissionCheckError(
          'WORKSPACE_IDENTITY_UNAVAILABLE',
          'Your wallet’s public identity could not be resolved. Open your wallet and retry.',
        );
      }
      const results = await Promise.allSettled(
        endpoints.map(async dwnUrl => {
          const result = await this.rpc.sendDwnRequest({
            dwnUrl,
            targetDid: ownerDid,
            message,
            signal: AbortSignal.timeout(8000),
          });
          const stream = (result as any).entry?.data;
          if (stream && typeof stream.cancel === 'function') await stream.cancel().catch(() => {});
          return {
            code: result.status.code,
            detail: typeof result.status.detail === 'string' ? result.status.detail : '',
          };
        }),
      );
      if (results.some(result => result.status === 'fulfilled' && result.value.code === 200)) return false;
      if (results.every(result => result.status === 'fulfilled' && result.value.code === 404)) return true;
      const endpointStatuses = results.map(result =>
        result.status === 'fulfilled' ? result.value.code : ('unreachable' as const),
      );
      if (
        results.length > 0 &&
        results.every(
          result =>
            result.status === 'fulfilled' &&
            (result.value.code === 401 || result.value.code === 403) &&
            TENANT_INACTIVE_PATTERN.test(result.value.detail),
        )
      ) {
        throw new WorkspacePermissionCheckError(
          'WORKSPACE_TENANT_INACTIVE',
          'Your Enbox Node for this identity is not active. Activate storage in Enbox Wallet or sign in with an active identity.',
          endpointStatuses,
        );
      }
      if (attempt < this.retryDelaysMs.length) {
        await new Promise(resolve => setTimeout(resolve, this.retryDelaysMs[attempt]));
        continue;
      }
      throw new WorkspacePermissionCheckError(
        'WORKSPACE_DWN_UNAVAILABLE',
        'Your wallet’s data server could not confirm permission status. Retry when it is reachable.',
        endpointStatuses,
      );
    }
  }
  async close(): Promise<void> {
    if (!this.options.rpc) await this.rpc.close();
  }
}
