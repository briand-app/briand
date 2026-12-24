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
import {
  defaultDnsLookupAll,
  pinnedHttpsRequest,
  resolveSafeAddress,
  type DnsLookupAllFn,
  type DnsResolvedAddress,
} from './egress-guard.js';
import type { EntitlementLedger } from './entitlement-ledger.js';
import { WORKER_MACHINE_SPEC } from './machine-provisioner.js';
import { readBoundedJson } from './openrouter-http.js';
import type { UsageLedger } from './usage-ledger.js';

const MAX_INSPECTED_ENDPOINTS = 4;
const MAX_PROBE_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 4500;
const DAY_MS = 86_400_000;

interface CfDwnAdminTenantResponse {
  registration?: { did?: string; suspended?: boolean };
  quota?: { maxMessages?: number | null; maxStorageBytes?: number | null; enforceStorageLeaseQuota?: boolean };
  usage?: { messageCount?: number; storageBytes?: number };
  leases?: { activeBytes?: number; leases?: Array<{ bytes?: number; expiresAt?: string }> };
}

interface PublicDwnInfo {
  ok: boolean;
  server: string | null;
  maxFileSize: number | null;
  registrationRequired: boolean | null;
}

const EMPTY_INFO: PublicDwnInfo = { ok: false, server: null, maxFileSize: null, registrationRequired: null };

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

const normalizeEndpointUrl = (url: string | undefined) => (url || '').trim().replace(/\/+$/, '');

function toOriginOrFallback(url: string | undefined, fallback: string): string {
  try {
    return url ? new URL(url).origin : fallback;
  } catch {
    return fallback;
  }
}

function dwnStatus(
  endpoint: string,
  provider: AccountDwnNodeStatus['provider'],
  info: PublicDwnInfo,
  overrides: Partial<AccountDwnNodeStatus> = {},
): AccountDwnNodeStatus {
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
    ...overrides,
  };
}

async function readProbeJson<T>(response: Response): Promise<T | null> {
  try {
    return await readBoundedJson<T>(response, { maxBytes: MAX_PROBE_BYTES });
  } catch {
    return null;
  }
}

async function safeProbeFetch(
  url: string,
  init: { headers?: Record<string, string> },
  opts: { customFetch?: typeof fetch; pinnedAddress?: DnsResolvedAddress },
): Promise<Response> {
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  if (!opts.customFetch && opts.pinnedAddress) {
    return pinnedHttpsRequest(url, opts.pinnedAddress, { method: 'GET', ...init, signal, rejectRedirects: true });
  }
  return (opts.customFetch ?? fetch)(url, { method: 'GET', ...init, redirect: 'error', signal });
}

async function probeDwnInfo(
  endpoint: string,
  customFetch?: typeof fetch,
  pinnedAddress?: DnsResolvedAddress,
): Promise<PublicDwnInfo> {
  try {
    const res = await safeProbeFetch(`${endpoint}/info`, {}, { customFetch, pinnedAddress });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return EMPTY_INFO;
    }
    const info = await readProbeJson<Record<string, unknown>>(res);
    if (!info || typeof info !== 'object') return { ...EMPTY_INFO, ok: true };
    return {
      ok: true,
      server: typeof info.server === 'string' && info.server.trim() ? info.server.trim() : null,
      maxFileSize: typeof info.maxFileSize === 'number' && Number.isFinite(info.maxFileSize) ? info.maxFileSize : null,
      registrationRequired: Array.isArray(info.registrationRequirements)
        ? info.registrationRequirements.length > 0
        : null,
    };
  } catch {
    return EMPTY_INFO;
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

  if (provider === 'external') {
    const pinnedAddress = await resolveSafeAddress(endpoint, {
      allowLoopback: params.allowLoopback,
      dnsLookup: params.dnsLookup,
    }).catch(() => null);
    if (!pinnedAddress) {
      return dwnStatus(endpoint, provider, EMPTY_INFO, {
        note: 'Private or local DWN address cannot be checked from Briand.',
      });
    }
    const info = await probeDwnInfo(endpoint, params.customFetch, pinnedAddress);
    return dwnStatus(endpoint, provider, info, {
      note: info.ok
        ? 'Hosted outside Enbox Cloudflare Nodes — storage usage is managed by your DWN host.'
        : 'Could not reach this Enbox Node right now.',
    });
  }

  const adminToken = provider === 'enbox-cf-east' ? params.eastAdminToken : params.westAdminToken;
  const infoPromise = probeDwnInfo(endpoint, params.customFetch);
  if (!adminToken) {
    return dwnStatus(endpoint, provider, await infoPromise, {
      note: 'Storage details are temporarily unavailable from the gateway. Check storage in Enbox Wallet.',
    });
  }

  const tenantRes = await safeProbeFetch(
    `${endpoint}/admin/api/tenants/${encodeURIComponent(params.accountId)}`,
    { headers: { Authorization: `Bearer ${adminToken}` } },
    { customFetch: params.customFetch },
  ).catch(() => null);
  const info = await infoPromise;

  if (!tenantRes) {
    return dwnStatus(endpoint, provider, info, { note: 'Could not reach this Enbox Node right now.' });
  }
  if (tenantRes.status === 404) {
    await tenantRes.body?.cancel().catch(() => {});
    return dwnStatus(endpoint, provider, info, {
      reachable: true,
      registered: false,
      suspended: false,
      storage: { usedBytes: 0, limitBytes: 0, remainingBytes: null, messageCount: 0, maxMessages: null },
      note: 'Not yet registered on this Enbox Node.',
    });
  }
  if (!tenantRes.ok) {
    await tenantRes.body?.cancel().catch(() => {});
    return dwnStatus(endpoint, provider, info, {
      note: `Could not read storage metrics (HTTP ${tenantRes.status}).`,
    });
  }

  const parsed = await readProbeJson<CfDwnAdminTenantResponse>(tenantRes);
  if (!parsed || typeof parsed !== 'object') {
    return dwnStatus(endpoint, provider, info, { note: 'Received an unexpected storage status response.' });
  }

  const usedBytes = Math.max(0, Number(parsed.usage?.storageBytes ?? 0) || 0);
  const quotaEnforced =
    typeof parsed.quota?.enforceStorageLeaseQuota === 'boolean' ? parsed.quota.enforceStorageLeaseQuota : null;
  const quotaLimit = Math.max(0, Number(parsed.quota?.maxStorageBytes ?? 0) || 0);
  const limitBytes = quotaLimit > 0 ? quotaLimit : Math.max(0, Number(parsed.leases?.activeBytes ?? 0) || 0);
  const leases: AccountStorageLease[] = Array.isArray(parsed.leases?.leases)
    ? parsed.leases.leases
        .filter(
          (item): item is { bytes: number; expiresAt: string } =>
            !!item && typeof item.bytes === 'number' && typeof item.expiresAt === 'string',
        )
        .map(item => ({ bytes: item.bytes, expiresAt: item.expiresAt }))
    : [];

  return dwnStatus(endpoint, provider, info, {
    reachable: true,
    registered: Boolean(parsed.registration),
    suspended: Boolean(parsed.registration?.suspended),
    quotaEnforced,
    storage: {
      usedBytes,
      limitBytes,
      remainingBytes: quotaEnforced && limitBytes > 0 ? Math.max(0, limitBytes - usedBytes) : null,
      messageCount: typeof parsed.usage?.messageCount === 'number' ? parsed.usage.messageCount : null,
      maxMessages: typeof parsed.quota?.maxMessages === 'number' ? parsed.quota.maxMessages : null,
    },
    leases,
  });
}

export async function buildAccountOverview(options: BuildAccountOverviewOptions): Promise<AccountOverviewResponse> {
  const { accountId } = options;
  const nowMs = (options.now ?? Date.now)();
  const fromIso = new Date(nowMs - 30 * DAY_MS).toISOString();
  const toIso = new Date(nowMs).toISOString();

  const usageOverview = options.usageLedger
    ? options.usageLedger.accountPurposeSummary(accountId, {
        from: fromIso,
        to: new Date(nowMs + 1).toISOString(),
      })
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

  const rawEntitlements = options.entitlementLedger
    ? options.entitlementLedger.getAccountStatus(accountId, usageOverview.totalSpentMicros, true)
    : null;
  const entitlements = rawEntitlements ? (({ notes: _notes, ...rest }) => rest)(rawEntitlements) : null;

  // Read-only lookup: never wake or provision a container just to view Settings.
  const m = options.coordinator?.fleetLedger.getMachine(accountId);
  const workspace: AccountWorkspaceSummary = {
    provisioned: Boolean(m),
    provider: options.provider ?? 'local',
    status: !m ? 'not_provisioned' : m.status === 'running' ? 'running' : 'suspended',
    region: m?.region ?? null,
    tier: m?.tier ?? null,
    vcpus: m ? WORKER_MACHINE_SPEC.cpus : null,
    memoryMb: m ? WORKER_MACHINE_SPEC.memoryMb : null,
    volumeGb: m ? WORKER_MACHINE_SPEC.volumeGb : null,
    activeComputeSeconds: m?.activeComputeSeconds ?? 0,
    activeHours: m?.activeHours ?? 0,
    activeStartedAt: m?.activeStartedAt ?? null,
    updatedAt: m?.updatedAt ?? null,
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
        customFetch: options.fetchFn,
        dnsLookup,
      }),
    ),
  );

  return {
    accountId,
    mintUrl: normalizeEndpointUrl(options.mintUrl || 'https://mint.enbox.id'),
    walletCreditsUrl: `${toOriginOrFallback(options.walletUrl, 'https://wallet.enbox.id')}/settings/credits`,
    entitlements,
    llmUsage: {
      ...usageOverview,
      from: usageOverview.from ?? fromIso,
      to: toIso,
    },
    workspace,
    storage: {
      dwnNodes,
      ...(resolutionError ? { resolutionError } : {}),
    },
  };
}
