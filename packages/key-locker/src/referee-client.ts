import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import { HttpEnclaveRefereeClient, validateEnclaveRefereeBaseUrl } from '../../shared/src/enclave-referee-client.js';
import { KeyLockerError, type KeyLockerRefereeClient } from './types.js';

export interface HttpKeyLockerRefereeClientOptions {
  /** Base HTTPS origin of the external Referee (e.g. `https://private-api.briand.app`). */
  baseUrl: string;
  /** Unique per-boot opaque identifier (`kl_<hex>`) so a rebooted empty VM never matches its previous boot's lease. */
  nodeId: string;
  zone: string;
  instanceId: string;
  pkKL: string;
  generateSelfBundle: (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }) => Promise<AttestationEvidenceBundle>;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
}

const createKlError = (message: string, code: string, status: number) => new KeyLockerError(message, code, status);

export function validateRefereeBaseUrl(rawUrl: string, options?: { allowLoopback?: boolean }): string {
  return validateEnclaveRefereeBaseUrl(rawUrl, {
    allowLoopback: options?.allowLoopback,
    label: 'Key Locker Referee URL',
    createError: createKlError,
  });
}

/**
 * TDX-attested client for the external Cloudflare `private-api` Key Locker Referee Durable Object.
 */
export class HttpKeyLockerRefereeClient extends HttpEnclaveRefereeClient implements KeyLockerRefereeClient {
  constructor(options: HttpKeyLockerRefereeClientOptions) {
    super({
      baseUrl: options.baseUrl,
      nodeId: options.nodeId,
      zone: options.zone,
      instanceId: options.instanceId,
      pkFieldName: 'pkKL',
      pkValue: options.pkKL,
      challengePath: '/v1/key-locker/referee/challenge',
      authPath: '/v1/key-locker/referee/auth',
      leasePath: '/v1/key-locker/referee/lease',
      label: 'Key Locker Referee URL',
      generateSelfBundle: options.generateSelfBundle,
      allowLoopback: options.allowLoopback,
      fetchImpl: options.fetchImpl,
      nowMs: options.nowMs,
      timeoutMs: options.timeoutMs,
      createError: createKlError,
    });
  }
}
