import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import { HttpEnclaveRefereeClient } from '../../shared/src/enclave-referee-client.js';
import {
  MCP_INGRESS_NODE_ID_RE,
  createMcpIngressError,
  type McpIngressRefereeClient,
  type ResolveWorkerResult,
} from './types.js';

export interface HttpMcpIngressRefereeClientOptions {
  baseUrl: string;
  nodeId: string;
  zone: string;
  instanceId: string;
  pkIngress: string;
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

/**
 * TDX-attested client for Cloudflare `private-api` MCP Front Door endpoints:
 * - `/v1/mcp-ingress/referee/{challenge,auth,lease}` (inherited from `HttpEnclaveRefereeClient`)
 * - `/v1/mcp-ingress/resolve-worker`
 * - `PUT/DELETE /v1/mcp-ingress/acme-dns01`
 */
export class HttpMcpIngressRefereeClient extends HttpEnclaveRefereeClient implements McpIngressRefereeClient {
  constructor(options: HttpMcpIngressRefereeClientOptions) {
    super({
      baseUrl: options.baseUrl,
      nodeId: options.nodeId,
      nodeIdPattern: MCP_INGRESS_NODE_ID_RE,
      zone: options.zone,
      instanceId: options.instanceId,
      pkFieldName: 'pkIngress',
      pkValue: options.pkIngress,
      challengePath: '/v1/mcp-ingress/referee/challenge',
      authPath: '/v1/mcp-ingress/referee/auth',
      leasePath: '/v1/mcp-ingress/referee/lease',
      label: 'MCP Ingress Referee URL',
      generateSelfBundle: options.generateSelfBundle,
      allowLoopback: options.allowLoopback,
      fetchImpl: options.fetchImpl,
      nowMs: options.nowMs,
      timeoutMs: options.timeoutMs,
      createError: createMcpIngressError,
    });
  }

  async resolveWorker(input: {
    workspaceId: string;
    accountId: string;
    signal?: AbortSignal;
  }): Promise<ResolveWorkerResult> {
    const { res, parsed } = await this.authedJsonRequest(
      'POST',
      '/v1/mcp-ingress/resolve-worker',
      { workspaceId: input.workspaceId, accountId: input.accountId },
      input.signal,
    );
    if (res.status === 402 || res.status === 503) {
      return {
        ok: false,
        httpStatus: res.status,
        code:
          typeof parsed.code === 'string' ? parsed.code : res.status === 402 ? 'VM_SEAT_REQUIRED' : 'WORKSPACE_OFFLINE',
        error: typeof parsed.error === 'string' ? parsed.error : `Worker unavailable (${res.status}).`,
      };
    }
    if (!res.ok) {
      throw this.createError(
        typeof parsed.error === 'string' ? parsed.error : `resolve-worker failed (${res.status}).`,
        typeof parsed.code === 'string' ? parsed.code : `HTTP_${res.status}`,
        res.status,
      );
    }
    if (
      parsed.ok !== true ||
      (parsed.status !== 'active' && parsed.status !== 'waking') ||
      typeof parsed.sessionId !== 'string' ||
      typeof parsed.internalIp !== 'string' ||
      typeof parsed.instanceId !== 'string' ||
      typeof parsed.zone !== 'string'
    ) {
      throw this.createError('Malformed resolve-worker response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    return {
      ok: true,
      status: parsed.status,
      sessionId: parsed.sessionId,
      internalIp: parsed.internalIp,
      instanceId: parsed.instanceId,
      zone: parsed.zone,
      leaseExpiresAtMs:
        typeof parsed.leaseExpiresAtMs === 'number' && Number.isFinite(parsed.leaseExpiresAtMs)
          ? parsed.leaseExpiresAtMs
          : 0,
    };
  }

  async putAcmeDns01(
    value: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; recordId: string; fqdn: string }> {
    const { res, parsed } = await this.authedJsonRequest(
      'PUT',
      '/v1/mcp-ingress/acme-dns01',
      { value },
      options?.signal,
    );
    if (!res.ok || parsed.ok !== true || typeof parsed.recordId !== 'string' || typeof parsed.fqdn !== 'string') {
      throw this.createError(
        typeof parsed.error === 'string' ? parsed.error : `PUT acme-dns01 failed (${res.status}).`,
        typeof parsed.code === 'string' ? parsed.code : 'ACME_DNS01_PUT_FAILED',
        res.ok ? 502 : res.status,
      );
    }
    return { ok: true, recordId: parsed.recordId, fqdn: parsed.fqdn };
  }

  async deleteAcmeDns01(
    input: { recordId?: string; value?: string },
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; deleted: boolean }> {
    const { res, parsed } = await this.authedJsonRequest(
      'DELETE',
      '/v1/mcp-ingress/acme-dns01',
      input,
      options?.signal,
    );
    if (!res.ok || parsed.ok !== true) {
      throw this.createError(
        typeof parsed.error === 'string' ? parsed.error : `DELETE acme-dns01 failed (${res.status}).`,
        typeof parsed.code === 'string' ? parsed.code : 'ACME_DNS01_DELETE_FAILED',
        res.ok ? 502 : res.status,
      );
    }
    const deleted = parsed.deleted === true || (typeof parsed.deleted === 'number' && parsed.deleted > 0);
    return { ok: true, deleted };
  }
}
