import { PermissionsModule, RecordsRead } from '@enbox/dwn-sdk-js';
import type { RevocationCheckContext, RevocationChecker, RevocationCheckResult } from './types.js';

/**
 * Maximum sentinel grants checked per wake/lease renewal to stay well inside Enbox DWN's
 * 50-request account burst limit (`extractBundleGrantRecordIds` prioritizes `briand-private/v1`
 * grants first so wallet disconnect / Key Locker revocation is always caught immediately).
 */
const DEFAULT_MAX_GRANTS_PER_CHECK = 16;
const DEFAULT_CONCURRENCY = 8;

export interface DwnRevocationRpcTransport {
  sendDwnRequest(request: {
    dwnUrl: string;
    targetDid: string;
    message: Record<string, unknown>;
  }): Promise<{ status: { code: number; detail?: string } }>;
}

export interface DwnRevocationCheckerOptions {
  transport: DwnRevocationRpcTransport;
  resolveEndpoints: (ownerDid: string, hintEndpoints?: readonly string[]) => Promise<string[]>;
  maxGrantsPerCheck?: number;
  concurrency?: number;
}

/**
 * Live fail-closed DWN revocation checker for Key Locker wake unwraps and lease renewals.
 *
 * Uses Enbox's public `PermissionsModule` `grant/revocation` read rule (`who: 'anyone', can: ['read']`)
 * so Key Locker never needs to hold or exercise the delegate's signing key while checking revocation:
 * - Returns `{ revoked: true, reason: 'revoked' }` if ANY reachable DWN endpoint reports a revocation (200).
 * - Returns `{ revoked: false }` only if EVERY resolved DWN endpoint confirms active (404) for every
 *   checked grant (matching `workspace-management.ts` fail-closed multi-mirror policy).
 * - Fails closed (`{ revoked: false, reason: 'unreachable' }`) if no grant IDs exist, endpoints cannot
 *   be resolved, or any DWN endpoint fails to answer cleanly (200/404).
 */
export function createDwnRevocationChecker(options: DwnRevocationCheckerOptions): RevocationChecker {
  const maxGrants = Math.max(1, options.maxGrantsPerCheck ?? DEFAULT_MAX_GRANTS_PER_CHECK);
  const concurrency = Math.max(1, Math.min(16, options.concurrency ?? DEFAULT_CONCURRENCY));

  return {
    async check(
      ownerDid: string,
      _grantGeneration: number,
      context?: RevocationCheckContext,
    ): Promise<RevocationCheckResult> {
      const rawIds = context?.grantRecordIds ?? [];
      const grantIds = [...new Set(rawIds.filter(id => typeof id === 'string' && id.length > 0))].slice(0, maxGrants);
      if (grantIds.length === 0) {
        return { revoked: false, reason: 'unreachable' };
      }

      let endpoints: string[];
      try {
        endpoints = [...new Set(await options.resolveEndpoints(ownerDid, context?.dwnEndpoints))];
      } catch {
        return { revoked: false, reason: 'unreachable' };
      }
      if (endpoints.length === 0) {
        return { revoked: false, reason: 'unreachable' };
      }

      let revoked = false;
      let unreachable = false;
      let cursor = 0;

      const checkGrant = async (grantRecordId: string): Promise<void> => {
        if (revoked || unreachable) return;
        let readMessage: Record<string, unknown>;
        try {
          const read = await RecordsRead.create({
            filter: {
              parentId: grantRecordId,
              module: PermissionsModule.uri,
              modulePath: PermissionsModule.revocationPath,
            },
          });
          readMessage = read.message as unknown as Record<string, unknown>;
        } catch {
          unreachable = true;
          return;
        }

        const results = await Promise.allSettled(
          endpoints.map(dwnUrl =>
            options.transport.sendDwnRequest({
              dwnUrl,
              targetDid: ownerDid,
              message: readMessage,
            }),
          ),
        );

        let allNotRevoked = results.length > 0;
        for (const res of results) {
          if (res.status !== 'fulfilled') {
            allNotRevoked = false;
            continue;
          }
          const code = res.value?.status?.code;
          if (code === 200) {
            revoked = true;
            return;
          }
          if (code !== 404) {
            allNotRevoked = false;
          }
        }
        if (!allNotRevoked) {
          unreachable = true;
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, grantIds.length) }, async () => {
        while (!revoked && !unreachable) {
          const idx = cursor;
          cursor += 1;
          if (idx >= grantIds.length) return;
          await checkGrant(grantIds[idx]!);
        }
      });
      await Promise.all(workers);

      if (revoked) return { revoked: true, reason: 'revoked' };
      if (unreachable) return { revoked: false, reason: 'unreachable' };
      return { revoked: false };
    },
  };
}
