import { lookup as nodeDnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import { createDidDhtMethod, DidDht, DidJwk, UniversalResolver, type DidDhtNetworkConfig } from '@enbox/dids';
import type {
  AccountDwnNodeStatus,
  AccountOverviewResponse,
  AccountStorageLease,
  AccountWorkspaceSummary,
} from '@briand/shared/account-overview';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { DEFAULT_DWN_ENDPOINTS, resolveOwnerDwnEndpoints } from './dwn-endpoints.js';
import { isBlockedEgressIp, type DnsLookupAllFn } from './egress-guard.js';
import type { EntitlementLedger } from './entitlement-ledger.js';
import type { UsageLedger } from './usage-ledger.js';

const MAX_INSPECTED_ENDPOINTS = 4;
const MAX_PROBE_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 4500;
const DAY_MS = 86_400_000;

interface CfDwnAdminTenantResponse {
  registration?: {
    did?: string;
    suspended?: boolean;
  };
  quota?: {
    maxMessages?: number | null;
    maxStorageBytes?: number | null;
    enforceStorageLeaseQuota?: boolean;
  };
  usage?: {
    messageCount?: number;
    storageBytes?: number;
  };
  leases?: {
    activeBytes?: number;
    leases?: Array<{ bytes?: number; expiresAt?: string }>;
  };
}

interface PublicDwnInfoResponse {
  server?: unknown;
  maxFileSize?: unknown;
  registrationRequirements?: unknown;
}

export interface BuildAccountOverviewOptions {
  accountId: string;
  entitlementLedger?: EntitlementLedger;
  usageLedger?: UsageLedger;
  coordinator?: CloudCoordinator;
  provider?: 'cloudflare' | 'local';
  mintUrl: string;
  walletUrl?: string;
  dwnEastUrl?: string;
  dwnWestUrl?: string;
  dwnEastAdminToken?: string;
  dwnWestAdminToken?: string;
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  defaultDwnEndpoints?: readonly string[];
  production?: boolean;
  fetchFn?: typeof fetch;
  dnsLookup?: DnsLookupAllFn;
  now?: () => number;
}

function normalizeEndpointUrl(url: string | undefined): string {
  return (url || '').trim().replace(/\/+$/, '');
}

function toOriginOrFallback(url: string | undefined, fallback: string): string {
  if (!url) return fallback;
  try {
    return new URL(url).origin;
  } catch {
    return fallback;
  }
}

async function defaultDnsLookupAll(hostname: string): Promise<readonly { address: string; family: 4 | 6 }[]> {
  const rows = await nodeDnsLookup(hostname, { all: true });
  return rows.map(row => ({ address: row.address, family: row.family === 6 ? 6 : 4 }));
}

async function resolvePinnedAddress(
  endpoint: string,
  allowLoopback: boolean,
  dnsLookup: DnsLookupAllFn,
): Promise<{ address: string; family: 4 | 6 } | null> {
  let hostname: string;
  let protocol: string;
  try {
    const parsed = new URL(endpoint);
    hostname = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
    protocol = parsed.protocol;
  } catch {
    return null;
  }
  if (!hostname) return null;
  if (protocol !== 'https:' && !(allowLoopback && protocol === 'http:')) return null;
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: (literalFamily === 6 ? 6 : 4) as 4 | 6 }]
    : await dnsLookup(hostname).catch(() => [] as readonly { address: string; family: 4 | 6 }[]);
  if (!addresses.length) return null;
  if (addresses.some(entry => isBlockedEgressIp(entry.address, allowLoopback))) {
    return null;
  }
  return addresses[0];
}

async function readBoundedJson(response: Response, maxBytes = MAX_PROBE_BYTES): Promise<unknown> {
  if (!response.body) return null;
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

function pinnedRequest(
  urlString: string,
  address: { address: string; family: 4 | 6 },
  init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      {
        hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: init.method ?? 'GET',
        headers: init.headers,
        ...(isIP(hostname) ? {} : { servername: hostname }),
        signal: init.signal,
        lookup: (_host, opts, callback) => {
          if (typeof opts === 'object' && opts.all) {
            (callback as (err: NodeJS.ErrnoException | null, addrs: { address: string; family: number }[]) => void)(
              null,
              [address],
            );
          } else {
            callback(null, address.address, address.family);
          }
        },
      },
      res => {
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        }
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error('Redirects are not followed.'));
          return;
        }
        if ([204, 205, 304].includes(status)) {
          res.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
      },
    );
    req.once('error', reject);
    req.end();
  });
}

async function safeProbeFetch(
  urlString: string,
  init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
  opts: {
    customFetch?: typeof fetch;
    pinnedAddress?: { address: string; family: 4 | 6 };
  },
): Promise<Response> {
  if (opts.customFetch) {
    return await opts.customFetch(urlString, {
      method: init.method ?? 'GET',
      headers: init.headers,
      redirect: 'error',
      signal: init.signal,
    });
  }
  if (opts.pinnedAddress) {
    return await pinnedRequest(urlString, opts.pinnedAddress, init);
  }
  return await fetch(urlString, {
    method: init.method ?? 'GET',
    headers: init.headers,
    redirect: 'error',
    signal: init.signal,
  });
}

async function probeDwnInfo(
  endpoint: string,
  customFetch?: typeof fetch,
  pinnedAddress?: { address: string; family: 4 | 6 },
): Promise<{ ok: boolean; server: string | null; maxFileSize: number | null; registrationRequired: boolean | null }> {
  try {
    const res = await safeProbeFetch(
      `${endpoint}/info`,
      { method: 'GET', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
      { customFetch, pinnedAddress },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, server: null, maxFileSize: null, registrationRequired: null };
    }
    const info = (await readBoundedJson(res)) as PublicDwnInfoResponse | null;
    if (!info || typeof info !== 'object') {
      return { ok: true, server: null, maxFileSize: null, registrationRequired: null };
    }
    return {
      ok: true,
      server: typeof info.server === 'string' && info.server.trim() ? info.server.trim() : null,
      maxFileSize: typeof info.maxFileSize === 'number' && Number.isFinite(info.maxFileSize) ? info.maxFileSize : null,
      registrationRequired: Array.isArray(info.registrationRequirements)
        ? info.registrationRequirements.length > 0
        : null,
    };
  } catch {
    return { ok: false, server: null, maxFileSize: null, registrationRequired: null };
  }
}

async function inspectDwnEndpoint(params: {
  endpoint: string;
  accountId: string;
  eastUrl: string;
  westUrl: string;
  eastAdminToken?: string;
  westAdminToken?: string;
  allowLoopback: boolean;
  customFetch?: typeof fetch;
  dnsLookup: DnsLookupAllFn;
}): Promise<AccountDwnNodeStatus> {
  const endpoint = normalizeEndpointUrl(params.endpoint);
  const provider: AccountDwnNodeStatus['provider'] =
    params.eastUrl && endpoint === params.eastUrl
      ? 'enbox-cf-east'
      : params.westUrl && endpoint === params.westUrl
        ? 'enbox-cf-west'
        : 'external';

  const adminToken =
    provider === 'enbox-cf-east'
      ? params.eastAdminToken
      : provider === 'enbox-cf-west'
        ? params.westAdminToken
        : undefined;

  if (provider === 'external') {
    const pinnedAddress = await resolvePinnedAddress(endpoint, params.allowLoopback, params.dnsLookup);
    if (!pinnedAddress) {
      return {
        endpoint,
        provider,
        reachable: false,
        registered: null,
        suspended: null,
        quotaEnforced: null,
        storage: null,
        leases: [],
        server: null,
        maxFileSize: null,
        registrationRequired: null,
        note: 'Private or local DWN address cannot be checked from Briand.',
      };
    }
    const info = await probeDwnInfo(endpoint, params.customFetch, pinnedAddress);
    return {
      endpoint,
      provider,
      reachable: info.ok,
      registered: null,
      suspended: null,
      quotaEnforced: null,
      storage: null,
      leases: [],
      server: info.server,
      maxFileSize: info.maxFileSize,
      registrationRequired: info.registrationRequired,
      note: info.ok
        ? 'Hosted outside Enbox Cloudflare Nodes — storage usage is managed by your DWN host.'
        : 'Could not reach this Enbox Node right now.',
    };
  }

  const infoPromise = probeDwnInfo(endpoint, params.customFetch);

  if (!adminToken) {
    const info = await infoPromise;
    return {
      endpoint,
      provider,
      reachable: info.ok,
      registered: null,
      suspended: null,
      quotaEnforced: null,
      storage: null,
      leases: [],
      server: info.server,
      maxFileSize: info.maxFileSize,
      registrationRequired: info.registrationRequired,
      note: 'Storage details are temporarily unavailable from the gateway. Check storage in Enbox Wallet.',
    };
  }

  let tenantRes: Response | null = null;
  try {
    tenantRes = await safeProbeFetch(
      `${endpoint}/admin/api/tenants/${encodeURIComponent(params.accountId)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${adminToken}` },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      },
      { customFetch: params.customFetch },
    );
  } catch {
    tenantRes = null;
  }

  const info = await infoPromise;

  if (!tenantRes) {
    return {
      endpoint,
      provider,
      reachable: info.ok,
      registered: null,
      suspended: null,
      quotaEnforced: null,
      storage: null,
      leases: [],
      server: info.server,
      maxFileSize: info.maxFileSize,
      registrationRequired: info.registrationRequired,
      note: 'Could not reach this Enbox Node right now.',
    };
  }

  if (tenantRes.status === 404) {
    await tenantRes.body?.cancel().catch(() => {});
    return {
      endpoint,
      provider,
      reachable: true,
      registered: false,
      suspended: false,
      quotaEnforced: null,
      storage: {
        usedBytes: 0,
        limitBytes: 0,
        remainingBytes: null,
        messageCount: 0,
        maxMessages: null,
      },
      leases: [],
      server: info.server,
      maxFileSize: info.maxFileSize,
      registrationRequired: info.registrationRequired,
      note: 'Not yet registered on this Enbox Node.',
    };
  }

  if (!tenantRes.ok) {
    await tenantRes.body?.cancel().catch(() => {});
    return {
      endpoint,
      provider,
      reachable: info.ok,
      registered: null,
      suspended: null,
      quotaEnforced: null,
      storage: null,
      leases: [],
      server: info.server,
      maxFileSize: info.maxFileSize,
      registrationRequired: info.registrationRequired,
      note: `Could not read storage metrics (HTTP ${tenantRes.status}).`,
    };
  }

  const parsed = (await readBoundedJson(tenantRes)) as CfDwnAdminTenantResponse | null;
  if (!parsed || typeof parsed !== 'object') {
    return {
      endpoint,
      provider,
      reachable: info.ok,
      registered: null,
      suspended: null,
      quotaEnforced: null,
      storage: null,
      leases: [],
      server: info.server,
      maxFileSize: info.maxFileSize,
      registrationRequired: info.registrationRequired,
      note: 'Received an unexpected storage status response.',
    };
  }

  const usedBytes = Math.max(0, Number(parsed.usage?.storageBytes ?? 0) || 0);
  const quotaEnforced =
    typeof parsed.quota?.enforceStorageLeaseQuota === 'boolean' ? parsed.quota.enforceStorageLeaseQuota : null;
  const leaseLimit = Math.max(0, Number(parsed.leases?.activeBytes ?? 0) || 0);
  const quotaLimit = Math.max(0, Number(parsed.quota?.maxStorageBytes ?? 0) || 0);
  const limitBytes = quotaLimit > 0 ? quotaLimit : leaseLimit;
  const remainingBytes = quotaEnforced && limitBytes > 0 ? Math.max(0, limitBytes - usedBytes) : null;
  const messageCount = typeof parsed.usage?.messageCount === 'number' ? parsed.usage.messageCount : null;
  const maxMessages = typeof parsed.quota?.maxMessages === 'number' ? parsed.quota.maxMessages : null;

  const leases: AccountStorageLease[] = Array.isArray(parsed.leases?.leases)
    ? parsed.leases.leases
        .filter(
          (item): item is { bytes: number; expiresAt: string } =>
            !!item && typeof item.bytes === 'number' && typeof item.expiresAt === 'string',
        )
        .map(item => ({ bytes: item.bytes, expiresAt: item.expiresAt }))
    : [];

  return {
    endpoint,
    provider,
    reachable: true,
    registered: Boolean(parsed.registration),
    suspended: Boolean(parsed.registration?.suspended),
    quotaEnforced,
    storage: {
      usedBytes,
      limitBytes,
      remainingBytes,
      messageCount,
      maxMessages,
    },
    leases,
    server: info.server,
    maxFileSize: info.maxFileSize,
    registrationRequired: info.registrationRequired,
  };
}

export async function buildAccountOverview(options: BuildAccountOverviewOptions): Promise<AccountOverviewResponse> {
  const { accountId } = options;
  const nowMs = (options.now ?? Date.now)();
  const fromIso = new Date(nowMs - 30 * DAY_MS).toISOString();
  const toIso = new Date(nowMs).toISOString();

  const usageOverview = options.usageLedger
    ? options.usageLedger.accountPurposeSummary(accountId, { from: fromIso, to: toIso })
    : {
        totalSpentMicros: 0,
        periodSpentMicros: 0,
        periodInputTokens: 0,
        periodOutputTokens: 0,
        periodCalls: 0,
        from: fromIso,
        to: toIso,
        byPurpose: [],
      };

  const entitlements = options.entitlementLedger
    ? options.entitlementLedger.getAccountStatus(accountId, usageOverview.totalSpentMicros, true)
    : null;

  // Read-only lookup: never wake or provision a container just to view Settings.
  const ledgerMachine = options.coordinator?.fleetLedger.getMachine(accountId);
  const workspace: AccountWorkspaceSummary = ledgerMachine
    ? {
        provisioned: true,
        provider: options.provider ?? 'local',
        status: ledgerMachine.status === 'running' ? 'running' : 'suspended',
        region: ledgerMachine.region,
        tier: ledgerMachine.tier,
        vcpus: ledgerMachine.tierSpec.cpus,
        memoryMb: ledgerMachine.tierSpec.memoryMb,
        volumeGb: ledgerMachine.tierSpec.volumeGb,
        activeComputeSeconds: ledgerMachine.activeComputeSeconds,
        activeHours: ledgerMachine.activeHours,
        activeStartedAt: ledgerMachine.activeStartedAt,
        updatedAt: ledgerMachine.updatedAt,
      }
    : {
        provisioned: false,
        provider: options.provider ?? 'local',
        status: 'not_provisioned',
        region: null,
        tier: null,
        vcpus: null,
        memoryMb: null,
        volumeGb: null,
        activeComputeSeconds: 0,
        activeHours: 0,
        activeStartedAt: null,
        updatedAt: null,
      };

  const resolver =
    options.didResolver ??
    new UniversalResolver({
      didResolvers: [options.didDhtNetwork ? createDidDhtMethod(options.didDhtNetwork) : DidDht, DidJwk],
    });
  const allowLoopback = !(options.production ?? false);

  let endpoints: string[] = [];
  let resolutionError: string | undefined;
  try {
    endpoints = await resolveOwnerDwnEndpoints(accountId, resolver, {
      fallback: options.defaultDwnEndpoints ?? DEFAULT_DWN_ENDPOINTS,
      allowLoopback,
    });
  } catch (err) {
    resolutionError =
      err instanceof Error && err.message ? err.message : 'Could not resolve your Enbox Node address right now.';
  }

  const eastUrl = normalizeEndpointUrl(options.dwnEastUrl);
  const westUrl = normalizeEndpointUrl(options.dwnWestUrl);
  const customFetch = options.fetchFn;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookupAll;

  const dwnNodes = await Promise.all(
    endpoints.slice(0, MAX_INSPECTED_ENDPOINTS).map(endpoint =>
      inspectDwnEndpoint({
        endpoint,
        accountId,
        eastUrl,
        westUrl,
        eastAdminToken: options.dwnEastAdminToken,
        westAdminToken: options.dwnWestAdminToken,
        allowLoopback,
        customFetch,
        dnsLookup,
      }),
    ),
  );

  const walletOrigin = toOriginOrFallback(options.walletUrl, 'https://wallet.enbox.id');

  return {
    accountId,
    mintUrl: normalizeEndpointUrl(options.mintUrl || 'https://mint.enbox.id'),
    walletCreditsUrl: `${walletOrigin}/settings/credits`,
    entitlements: entitlements
      ? {
          accountId: entitlements.accountId,
          suspended: entitlements.suspended,
          vmSeatExpiresAt: entitlements.vmSeatExpiresAt,
          vmSeatActive: entitlements.vmSeatActive,
          llmGrantedMicros: entitlements.llmGrantedMicros,
          llmSpentMicros: entitlements.llmSpentMicros,
          llmRemainingMicros: entitlements.llmRemainingMicros,
          entitlementsEnforced: entitlements.entitlementsEnforced,
          updatedAt: entitlements.updatedAt,
          grants: entitlements.grants,
        }
      : null,
    llmUsage: {
      totalSpentMicros: usageOverview.totalSpentMicros,
      periodSpentMicros: usageOverview.periodSpentMicros,
      periodInputTokens: usageOverview.periodInputTokens,
      periodOutputTokens: usageOverview.periodOutputTokens,
      periodCalls: usageOverview.periodCalls,
      from: usageOverview.from ?? fromIso,
      to: usageOverview.to ?? toIso,
      byPurpose: usageOverview.byPurpose,
    },
    workspace,
    storage: {
      dwnNodes,
      ...(resolutionError ? { resolutionError } : {}),
    },
  };
}
