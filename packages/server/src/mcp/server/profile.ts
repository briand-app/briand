import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { detectCredentialLeak, type MemoryRecord } from '@briand/shared/memory';
import { isPlatformModule, PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import {
  abbreviateDid,
  isPlaceholderDisplayName,
  type McpConnectedProfile,
  sanitizeProfileInstructionName,
} from '@briand/shared/profile-identity';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { filterActiveOwnerMemories } from '../../memory.js';
import { abortable } from '../../openrouter-http.js';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import { isPermissionError } from '../stores/enbox-assistant-queries.js';
import { ENBOX_MCP_SERVER_INSTRUCTIONS } from './tool-definitions.js';
import {
  type FilteredMemoriesResult,
  JEV_PROMPT_INJECTION_RE,
  type McpServerContext,
  MemoryMcpError,
  type ModuleCapabilitiesSummary,
} from './types.js';

export async function loadFilteredMemoriesWithCoverage(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
): Promise<FilteredMemoriesResult> {
  const [memResult, purgeResult] = await Promise.all([
    ctx.options.store.listMemoriesWithCoverage
      ? ctx.options.store.listMemoriesWithCoverage()
      : ctx.options.store.listMemories().then(memories => ({ memories, complete: true })),
    ctx.options.store.listPurgedDigestsWithCoverage
      ? ctx.options.store.listPurgedDigestsWithCoverage()
      : ctx.options.store.listPurgedDigests
        ? ctx.options.store.listPurgedDigests().then(digests => ({ digests, complete: true, dataAuthorized: true }))
        : Promise.resolve({ digests: new Set<string>(), complete: true, dataAuthorized: true }),
  ]);
  const jobs = ctx.options.background?.coordinator.jobs;
  const resolvedAll = await filterActiveOwnerMemories(memResult.memories, {
    suppressedDigests: purgeResult.digests,
    isForgotten: jobs ? id => jobs.isForgottenSource(entry.ownerDid, id) : undefined,
  });
  const visible = resolvedAll.filter(
    item =>
      item.status !== 'hidden' &&
      !detectCredentialLeak(item.content).leaked &&
      ctx.isMemoryScopeAllowed(entry, item.kind),
  );
  return {
    visible,
    allNonPurged: resolvedAll,
    complete: memResult.complete && purgeResult.complete && purgeResult.dataAuthorized,
    dataAuthorized: purgeResult.dataAuthorized,
  };
}

export async function loadFilteredMemories(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
): Promise<MemoryRecord[]> {
  return (await loadFilteredMemoriesWithCoverage(ctx, entry)).visible;
}

export async function getConfirmedMemoryById(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  memoryId: string,
): Promise<MemoryRecord | undefined> {
  const trimmed = memoryId.trim();
  if (!trimmed) return undefined;
  const memState = await loadFilteredMemoriesWithCoverage(ctx, entry);
  return memState.visible.find(item => item.id === trimmed && item.status === 'confirmed');
}

export async function assertAppAccess(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  appId: string,
): Promise<void> {
  if (!ctx.options.background) throw new MemoryMcpError('Background apps are unavailable.', 503);
  const app = (await ctx.options.background.apps(entry.ownerDid)).apps.find(candidate => candidate.appId === appId);
  if (!app || !ctx.options.background.connectorOwnsApp(entry.ownerDid, ctx.origin(entry), app)) {
    throw new MemoryMcpError('App not found or not authorized for this connector.', 404, 'NOT_FOUND');
  }
}

export function connectorModuleScopes(ctx: McpServerContext, entry: ConnectorRegistrationEntry): Set<string> {
  const hasWorkspaceReader = typeof ctx.options.background?.readConnectorRecords === 'function';
  return hasWorkspaceReader
    ? new Set(Object.keys(entry.moduleAccess ?? {}))
    : new Set([...entry.allowedProtocols, ...Object.keys(entry.moduleAccess ?? {})]);
}

export async function directoryBundles(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
): Promise<ProtocolBundle[]> {
  if (!ctx.options.background?.capture) return ALL_SERVER_DIRECTORY_BUNDLES;
  try {
    const directory = await ctx.options.background.capture.directory(entry.ownerDid);
    const granted = connectorModuleScopes(ctx, entry);
    return directory
      .filter(item => item.bundle.source !== 'imported' || granted.has(item.bundle.definition.module))
      .map(item => item.bundle);
  } catch (error) {
    if (isPermissionError(error)) return ALL_SERVER_DIRECTORY_BUNDLES;
    throw error;
  }
}

export async function directoryModule(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
): Promise<ProtocolBundle> {
  if (!protocol || isReservedModule(protocol)) {
    throw new MemoryMcpError('Choose an authored personal data module.', 400, 'DIRECTORY_MODULE_REQUIRED');
  }
  const known = ALL_SERVER_DIRECTORY_BUNDLES.find(item => item.definition.module === protocol);
  if (known) return known;
  const bundle = connectorModuleScopes(ctx, entry).has(protocol)
    ? (await directoryBundles(ctx, entry)).find(item => item.definition.module === protocol)
    : undefined;
  if (!bundle)
    throw new MemoryMcpError('Choose a module available in the directory.', 400, 'DIRECTORY_MODULE_REQUIRED');
  return bundle;
}

function scrubConnectedProfile(profile: McpConnectedProfile): McpConnectedProfile {
  const cleanField = (val: string | undefined): string | undefined =>
    val && !detectCredentialLeak(val).leaked ? val : undefined;
  const displayName = cleanField(profile.displayName);
  const bio = cleanField(profile.bio);
  const tagline = cleanField(profile.tagline);
  const location = cleanField(profile.location);
  const website = cleanField(profile.website);
  const pronouns = cleanField(profile.pronouns);
  const links = profile.links?.filter(
    link => !detectCredentialLeak(link.title).leaked && !detectCredentialLeak(link.url).leaked,
  );
  return {
    ownerDid: profile.ownerDid,
    exists: profile.exists,
    ...(displayName ? { displayName } : {}),
    ...(bio ? { bio } : {}),
    ...(tagline ? { tagline } : {}),
    ...(location ? { location } : {}),
    ...(website ? { website } : {}),
    ...(pronouns ? { pronouns } : {}),
    ...(links && links.length > 0 ? { links } : {}),
    isPlaceholderDisplayName: isPlaceholderDisplayName(displayName),
    ...(profile.updatedAt ? { updatedAt: profile.updatedAt } : {}),
  };
}

export async function readConnectedProfile(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  options: { useHintCache?: boolean; failOpen?: boolean } = {},
): Promise<McpConnectedProfile | undefined> {
  if (!entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI) || !ctx.options.store.readProfile) {
    return undefined;
  }
  const cacheKey = `${entry.ownerDid}\0${entry.entryId}\0${ctx.lineage(entry)}`;
  const nowMs = ctx.now();
  if (options.useHintCache) {
    const cached = ctx.profileHintCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) return cached.value ? structuredClone(cached.value) : undefined;
    if (cached) ctx.profileHintCache.delete(cacheKey);
  }
  try {
    const raw = await ctx.options.store.readProfile();
    const cleaned = raw ? scrubConnectedProfile(raw) : undefined;
    if (ctx.profileHintCache.size >= 500) {
      const oldest = ctx.profileHintCache.keys().next().value;
      if (oldest !== undefined) ctx.profileHintCache.delete(oldest);
    }
    ctx.profileHintCache.set(cacheKey, {
      value: cleaned ? structuredClone(cleaned) : null,
      expiresAt: nowMs + 60_000,
    });
    return cleaned;
  } catch (error) {
    ctx.profileHintCache.delete(cacheKey);
    if (error instanceof MemoryMcpError && error.status === 401) throw error;
    if (options.failOpen) return undefined;
    throw error;
  }
}

export function buildModuleCapabilitiesSummary(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
): ModuleCapabilitiesSummary | undefined {
  const authorized = connectorModuleScopes(ctx, entry);
  const collections = [...authorized]
    .filter(uri => !isPlatformModule(uri) && !isReservedModule(uri) && uri !== PROFILE_PROTOCOL_URI)
    .map(uri => {
      const label = ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.definition.module === uri)?.label;
      return label ? { uri, label } : undefined;
    })
    .filter((item): item is { uri: string; label: string } => Boolean(item))
    .sort((a, b) => a.label.localeCompare(b.label));
  return collections.length > 0
    ? { authorizedModules: collections.map(item => item.label), authorizedCollections: collections }
    : undefined;
}

export async function buildInitializeInstructions(
  ctx: McpServerContext,
  options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[]; timeoutMs?: number } = {},
): Promise<string> {
  const base = ENBOX_MCP_SERVER_INSTRUCTIONS;
  try {
    const entry = await ctx.attestCall(options.expectedGrantGeneration);
    const timeoutMs = Math.max(50, Math.min(options.timeoutMs ?? 1_500, 2_000));
    let profile: McpConnectedProfile | undefined;
    if (entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI)) {
      const timedOut = Symbol('timeout');
      const res = await abortable(
        readConnectedProfile(ctx, entry, { useHintCache: true, failOpen: true }),
        AbortSignal.timeout(timeoutMs),
        () => timedOut,
      ).catch(err => (err === timedOut ? timedOut : undefined));
      if (res === timedOut) return base;
      profile = res;
    }
    const collections = (buildModuleCapabilitiesSummary(ctx, entry)?.authorizedModules ?? []).slice(0, 12);
    const rawName = profile?.exists && !profile.isPlaceholderDisplayName ? profile.displayName : undefined;
    const safeName =
      rawName && !detectCredentialLeak(rawName).leaked && !JEV_PROMPT_INJECTION_RE.test(rawName)
        ? sanitizeProfileInstructionName(rawName)
        : undefined;
    const shortDid = abbreviateDid(entry.ownerDid);
    const parts: string[] = [
      safeName ? `Connected Briand profile: ${safeName} (${shortDid}).` : `Connected Briand account: ${shortDid}.`,
    ];
    if (collections.length > 0) parts.push(`Authorized collections: ${collections.join(', ')}.`);
    return `${base}\n${parts.join(' ')}`;
  } catch (error) {
    if (error instanceof MemoryMcpError && error.status === 401) throw error;
    return base;
  }
}
