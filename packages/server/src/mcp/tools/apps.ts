import { appModuleSelectionIssue } from '@briand/shared/personal-apps';
import { appLinks, presentJobOutcome } from '../server/jobs.js';
import { assertAppAccess, directoryBundles } from '../server/profile.js';
import { type McpToolHandler, MemoryMcpError } from '../server/types.js';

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
            })),
          }
        : {}),
    };
  });
  return { versionHistoryStatus, apps: list };
};

export const handleAppBuild: McpToolHandler = async (ctx, call, args) => {
  const workspace = ctx.options.background;
  if (!workspace) throw new MemoryMcpError('Background apps are unavailable.', 503);
  const { entry, effectiveScopes } = call;
  const key = ctx.backgroundKey(entry, String(args.idempotencyKey ?? ''));
  // Message/build linkage originates inside Briand. Do not accept that
  // navigation metadata or stored clarification answers from an MCP host.
  const fields = ['request', 'modules', 'appId', 'writeModules'];
  const input = Object.fromEntries(
    fields.filter(field => args[field] !== undefined).map(field => [field, args[field]]),
  );
  if (Array.isArray(input.modules)) {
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
  await ctx.screenProposalSafety(JSON.stringify(input));
  const job = workspace.submit(entry.ownerDid, 'apps.build', input, key, ctx.origin(entry, effectiveScopes));
  return presentJobOutcome(ctx, job);
};
