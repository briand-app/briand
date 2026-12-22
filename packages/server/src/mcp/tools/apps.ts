import { appModuleSelectionIssue, type PersonalApp } from '@briand/shared/personal-apps';
import { isReservedModule } from '@briand/shared/reserved-modules';
import type { BackgroundWorkspace } from '../../background-workspace.js';
import {
  formatInsufficientScopeMessage,
  type McpScopeRequirement,
  requiredScopeHeaderValue,
  scopeAllowsRequirement,
} from '../mcp-prompts.js';
import { appLinks, presentJobOutcome } from '../server/jobs.js';
import { assertAppAccess, directoryBundles } from '../server/profile.js';
import {
  type McpServerContext,
  type McpToolCallContext,
  type McpToolHandler,
  MemoryMcpError,
} from '../server/types.js';

type AppMutationTool = 'app_build' | 'app_publish' | 'app_suggest';

function buildAppRefreshSummary(workspace: BackgroundWorkspace, ownerDid: string, site: string, app: PersonalApp) {
  const hasCachedSources = (app.manifest.dataSources?.length ?? 0) > 0;
  if (!hasCachedSources) {
    return {
      hasCachedSources: false,
      mode: 'direct_wallet' as const,
      note: 'Reads current Enbox wallet records directly when opened; no background refresh needed.',
    };
  }
  const schedule = workspace.appRefreshSchedule(ownerDid, app.appId);
  const intervalMinutes = schedule ? Math.round(schedule.intervalMs / 60_000) : undefined;
  return {
    hasCachedSources: true,
    mode: 'cached_sources' as const,
    enabled: Boolean(schedule?.enabled),
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(app.lastRefreshedAt ? { lastCompletedAt: app.lastRefreshedAt } : {}),
    ...(schedule?.enabled && schedule.nextRunAt ? { nextDueEstimateAt: schedule.nextRunAt } : {}),
    ...(intervalMinutes !== undefined && intervalMinutes < 15
      ? { cadenceNote: 'Requested cadence; idle background wakes run every 15 minutes.' }
      : {}),
    ownerScheduleNote: 'Owner-configured refresh schedules continue in Briand even after this tool disconnects.',
    scheduleUrl: `${site}/?view=apps&app=${encodeURIComponent(app.appId)}#refresh`,
  };
}

export const handleAppList: McpToolHandler = async (ctx, call) => {
  const workspace = ctx.options.background;
  if (!workspace) throw new MemoryMcpError('Background apps are unavailable.', 503);
  ctx.checkReadRateLimit(call.entry);
  const { apps } = await workspace.apps(call.entry.ownerDid);
  const owned = apps.filter(app =>
    workspace.connectorOwnsApp(call.entry.ownerDid, ctx.origin(call.entry, call.effectiveScopes), app),
  );
  // Plan 18: Load all app versions once per request (zero N+1) and distinguish lookup failure from empty history.
  let versionsByApp: Awaited<ReturnType<typeof workspace.microapps.allVersions>> | undefined;
  let versionHistoryStatus: 'ok' | 'unavailable' = 'ok';
  if (owned.length > 0) {
    try {
      versionsByApp = await workspace.microapps.allVersions(call.entry.ownerDid);
    } catch {
      versionHistoryStatus = 'unavailable';
    }
  }
  const site = ctx.site();
  const list = owned.map(app => {
    const allAppVersions = versionsByApp?.get(app.appId);
    return {
      ...appLinks(ctx, app),
      versionHistoryStatus,
      ...(allAppVersions !== undefined
        ? {
            totalVersions: allAppVersions.length,
            hasMoreVersions: allAppVersions.length > 10,
            versions: allAppVersions.slice(0, 10).map(v => ({
              versionId: v.versionId,
              createdAt: v.createdAt,
              ...(v.verification ? { verification: v.verification, verificationStatus: v.verification.status } : {}),
              ...(app.publishedVersion === v.versionId ? { published: true } : {}),
              ...(v.deployment?.publishedAt ? { publishedAt: v.deployment.publishedAt } : {}),
            })),
          }
        : {}),
      refresh: buildAppRefreshSummary(workspace, call.entry.ownerDid, site, app),
    };
  });
  return { versionHistoryStatus, apps: list };
};

async function submitAppMutation(
  ctx: McpServerContext,
  call: McpToolCallContext,
  name: AppMutationTool,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = ctx.options.background;
  if (!workspace) throw new MemoryMcpError('Background apps are unavailable.', 503);
  const { entry, effectiveScopes } = call;
  if (name === 'app_build' && args.publish === true && effectiveScopes !== undefined) {
    const publishReq: McpScopeRequirement = { allOf: ['apps:manage', 'apps:publish'] };
    if (!scopeAllowsRequirement(effectiveScopes, publishReq)) {
      const challengeScope = requiredScopeHeaderValue(publishReq);
      throw new MemoryMcpError(
        formatInsufficientScopeMessage(challengeScope, effectiveScopes, 'Publishing an app'),
        403,
        'INSUFFICIENT_SCOPE',
        challengeScope,
      );
    }
  }
  const key = ctx.backgroundKey(entry, String(args.idempotencyKey ?? ''));
  // Message/build linkage originates inside Briand. Do not accept that
  // navigation metadata or stored clarification answers from an MCP host.
  const fields =
    name === 'app_build'
      ? ['request', 'modules', 'appId', 'writeModules', 'publish']
      : name === 'app_publish'
        ? ['appId', 'versionId', 'expectedPublishedVersion']
        : ['modules'];
  const input = Object.fromEntries(
    fields.filter(field => args[field] !== undefined).map(field => [field, args[field]]),
  );
  if (name === 'app_build' && Array.isArray(input.modules)) {
    const requested = input.modules;
    const directory = await directoryBundles(ctx, entry);
    if (requested.some(uri => !directory.some(bundle => bundle.definition.module === uri))) {
      throw new MemoryMcpError(
        'A requested module is unavailable or not authorized for this connector.',
        404,
        'NOT_FOUND',
      );
    }
    const selected = directory.filter(bundle => requested.includes(bundle.definition.module));
    const issue = appModuleSelectionIssue(selected, directory);
    if (issue) throw new MemoryMcpError(issue, 400, 'INVALID_APP_SELECTION');
  }
  if (typeof input.appId === 'string') await assertAppAccess(ctx, entry, input.appId);
  if (name === 'app_publish' && typeof input.appId !== 'string') {
    throw new MemoryMcpError('Choose an authorized app.', 400);
  }
  if (name === 'app_suggest') {
    const granted = Object.keys(entry.moduleAccess ?? {});
    const modules = Array.isArray(input.modules) ? input.modules : granted;
    input.modules = modules.filter(uri => typeof uri === 'string' && granted.includes(uri) && !isReservedModule(uri));
  }
  await ctx.screenProposalSafety(JSON.stringify(input));
  const jobKind = name === 'app_build' ? 'apps.build' : name === 'app_publish' ? 'apps.publish' : 'apps.suggest';
  const job = workspace.submit(entry.ownerDid, jobKind, input, key, ctx.origin(entry, effectiveScopes));
  return presentJobOutcome(ctx, job);
}

export const handleAppBuild: McpToolHandler = (ctx, call, args) => submitAppMutation(ctx, call, 'app_build', args);
export const handleAppPublish: McpToolHandler = (ctx, call, args) => submitAppMutation(ctx, call, 'app_publish', args);
export const handleAppSuggest: McpToolHandler = (ctx, call, args) => submitAppMutation(ctx, call, 'app_suggest', args);
