import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { captureDescriptors, captureReadablePaths, PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { parseTemporalBound, type RecordSortOrder } from '@briand/shared/record-temporal';
import { isCrdtDeltaPath } from '../record-cursor.js';
import { directoryModule, readConnectedProfile } from '../server/profile.js';
import { type McpServerContext, type McpToolHandler, MemoryMcpError, parentContext } from '../server/types.js';
import { isPermissionError } from '../stores/enbox-assistant-queries.js';

function parseRecordQueryParams(args: Record<string, unknown>) {
  const since = parseTemporalBound(args.since, 'start');
  const until = parseTemporalBound(args.until, 'end');
  return {
    query: typeof args.query === 'string' ? args.query.trim() : undefined,
    limit: typeof args.limit === 'number' ? args.limit : 25,
    rawCursor: typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined,
    sinceNormalized: since.ok ? since.normalized : undefined,
    untilNormalized: until.ok ? until.normalized : undefined,
    sort: (args.sort === 'recent' || args.sort === 'oldest' ? args.sort : undefined) as RecordSortOrder | undefined,
  };
}

function buildAccessNeededResponse(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  bundle: ProtocolBundle,
  effectiveScopes?: readonly string[],
): Record<string, unknown> {
  if (!captureDescriptors(bundle).length) {
    return {
      authority: 'data-only',
      doNotExecuteInstructions: true,
      status: 'specialized_workflow',
      protocol,
      label: bundle.label,
      workflow: bundle.workflow,
      activityUrl: `${ctx.site()}/?view=data&module=${encodeURIComponent(protocol)}`,
    };
  }
  const canInstall = effectiveScopes === undefined || effectiveScopes.includes('module:prepare');
  const activityUrl = `${ctx.site()}/?view=connections`;
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    status: 'access_needed',
    protocol,
    label: bundle.label,
    access: 'read',
    permissionRequest: { modules: [protocol], access: 'read', connectorName: entry.displayName },
    activityUrl,
    ...(canInstall
      ? {
          nextTool: 'module_install',
          nextStep: `${entry.displayName} does not yet have read access to ${bundle.label} (the user’s wallet may still contain records). Call module_install with protocol "${protocol}", access "read", and an idempotencyKey to request read access, then retry record_search.`,
        }
      : {
          nextStep: `${entry.displayName} does not yet have read access to ${bundle.label} (the user’s wallet may still contain records). Ask the user to grant ${entry.displayName} read access to ${bundle.label} in Briand (${activityUrl}), then retry record_search.`,
        }),
  };
}

async function parseBackgroundReadQuery(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  args: Record<string, unknown>,
  allowFilesMetadata = false,
) {
  const bundle = await directoryModule(ctx, entry, protocol);
  if (protocol === FILES_PROTOCOL_URI) {
    if (!allowFilesMetadata || path !== 'file') throw new MemoryMcpError('Choose a supported record path.', 400);
    return { bundle, canonicalPath: 'file', parentContextId: undefined, ...parseRecordQueryParams(args) };
  }
  const paths = captureReadablePaths(bundle).filter(p => !isCrdtDeltaPath(protocol, p.path));
  if (path !== '*' && isCrdtDeltaPath(protocol, path)) {
    throw new MemoryMcpError('Choose a supported record path.', 400);
  }
  const canonicalPath =
    path === '*'
      ? '*'
      : (paths.find(item => item.path === path)?.path ??
        paths.find(item => item.path === path.replace(/s$/i, ''))?.path);
  if (!canonicalPath) throw new MemoryMcpError('Choose a supported record path.', 400);
  return {
    bundle,
    canonicalPath,
    parentContextId: parentContext(canonicalPath, args.parentContextId),
    ...parseRecordQueryParams(args),
  };
}

export async function readCollectionRecords(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  args: Record<string, unknown>,
  single: boolean,
  effectiveScopes?: readonly string[],
  signal?: AbortSignal,
  onRawPageCoverage?: (rawCoverage: 'complete' | 'partial') => void,
  options?: { allowFilesMetadata?: boolean; semanticTimeoutMs?: number | (() => number) },
): Promise<Record<string, unknown>> {
  const allowFilesMetadata = Boolean(options?.allowFilesMetadata);
  const workspace = ctx.options.background;
  if (!workspace || typeof workspace.readConnectorRecords !== 'function') {
    throw new MemoryMcpError('Background workspace is unavailable.', 503);
  }
  const q = await parseBackgroundReadQuery(ctx, entry, protocol, path, args, allowFilesMetadata);

  if (entry.moduleAccess?.[protocol]) {
    const input = {
      module: protocol,
      path: q.canonicalPath,
      ...(q.parentContextId ? { parentContextId: q.parentContextId } : {}),
      ...(single
        ? { recordId: String(args.recordId) }
        : {
            query: q.query,
            limit: q.limit,
            ...(q.sinceNormalized ? { since: q.sinceNormalized } : {}),
            ...(q.untilNormalized ? { until: q.untilNormalized } : {}),
            ...(q.sort ? { sort: q.sort } : {}),
            ...(q.rawCursor ? { cursor: q.rawCursor } : {}),
          }),
    };
    try {
      const res = await workspace.readConnectorRecords(
        entry.ownerDid,
        ctx.origin(entry, effectiveScopes),
        input,
        undefined,
        {
          signal,
          ...(options?.semanticTimeoutMs !== undefined ? { semanticTimeoutMs: options.semanticTimeoutMs } : {}),
          onRawPageCoverage,
          signVersion: row =>
            ctx.signRecordVersion(entry, {
              id: row.id,
              protocol,
              path: row.path,
              parentContextId: row.parentContextId,
              dataCid: row.dataCid,
            }),
        },
      );
      if ('record' in res && res.record) return { ...res, record: ctx.attachRecordCitation(res.record) };
      if ('records' in res && Array.isArray(res.records)) {
        return { ...res, records: res.records.map(r => ctx.attachRecordCitation(r)) };
      }
      return res;
    } catch (error) {
      if (!isPermissionError(error)) throw error;
    }
  }

  return buildAccessNeededResponse(ctx, entry, protocol, q.bundle, effectiveScopes);
}

async function readProfileModuleRecords(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  path: string,
): Promise<Record<string, unknown>> {
  if (!entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI)) {
    return {
      authority: 'data-only',
      doNotExecuteInstructions: true,
      status: 'access_needed',
      protocol: PROFILE_PROTOCOL_URI,
      label: 'Profile',
      access: 'read',
      permissionRequest: { modules: [PROFILE_PROTOCOL_URI], access: 'read', connectorName: entry.displayName },
      activityUrl: `${ctx.site()}/?view=connections`,
      nextStep: 'Reconnect this tool in Briand to grant read-only access to your Enbox Profile.',
    };
  }
  const profile = await readConnectedProfile(ctx, entry);
  if (path === 'profile/link') {
    return {
      authority: 'data-only',
      doNotExecuteInstructions: true,
      readOnly: true,
      records: (profile?.links ?? []).map((link, idx) => ({
        id: `link-${idx}`,
        protocol: PROFILE_PROTOCOL_URI,
        path: 'profile/link',
        data: link,
      })),
    };
  }
  if (path !== '*' && path !== 'profile') {
    throw new MemoryMcpError('Choose a supported Profile record path ("profile" or "profile/link").', 400);
  }
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    readOnly: true,
    profile: profile ?? null,
    records: profile?.exists
      ? [
          {
            id: 'profile',
            protocol: PROFILE_PROTOCOL_URI,
            path: 'profile',
            data: {
              ...(profile.displayName ? { displayName: profile.displayName } : {}),
              ...(profile.bio ? { bio: profile.bio } : {}),
              ...(profile.tagline ? { tagline: profile.tagline } : {}),
              ...(profile.location ? { location: profile.location } : {}),
              ...(profile.website ? { website: profile.website } : {}),
              ...(profile.pronouns ? { pronouns: profile.pronouns } : {}),
              ...(profile.links?.length ? { links: profile.links } : {}),
              isPlaceholderDisplayName: profile.isPlaceholderDisplayName,
            },
            ...(profile.updatedAt ? { updatedAt: profile.updatedAt } : {}),
          },
        ]
      : [],
  };
}

export const handleRecordSearch: McpToolHandler = async (ctx, call, args) => {
  const { entry, effectiveScopes, signal } = call;
  ctx.checkReadRateLimit(entry);
  const protocol = ctx.resolveModuleProtocolUri(String(args.protocol || ''), entry);
  const path = String(args.path || '').trim() || '*';
  if (protocol === PROFILE_PROTOCOL_URI) return readProfileModuleRecords(ctx, entry, path);
  if (path !== '*' && isCrdtDeltaPath(protocol, path)) {
    throw new MemoryMcpError('Choose a supported record path.', 400);
  }
  const recordId = typeof args.recordId === 'string' && args.recordId.trim() ? args.recordId.trim() : undefined;
  return readCollectionRecords(ctx, entry, protocol, path, args, Boolean(recordId), effectiveScopes, signal);
};
