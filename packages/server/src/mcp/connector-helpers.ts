import { type ConnectorRegistrationEntry, connectorLineageGeneration } from '@briand/shared/capability-contract';
import { isRecord } from '@briand/shared/record-schema';
import { isReservedModule } from '@briand/shared/reserved-modules';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { TurnError } from '../http-error.js';
import { isPermissionError } from './stores/enbox-assistant-queries.js';

export interface ConnectorReplacementImpact {
  grantGeneration: number;
  pendingJobs: number;
  ownedApps: number;
  collectionCount: number;
  collections: string[];
}

export function validateConnectorModuleUri(raw: unknown): string {
  const moduleUri = typeof raw === 'string' ? raw.trim() : '';
  if (!moduleUri || moduleUri.length > 1024 || !moduleUri.startsWith('https://') || isReservedModule(moduleUri)) {
    throw new TurnError(400, 'Choose a personal data collection to grant.');
  }
  return moduleUri;
}

export function validateConnectorModuleAccessMap(raw: unknown): Record<string, 'read' | 'write'> {
  if (!isRecord(raw)) {
    throw new TurnError(400, 'Provide a valid module access map.');
  }
  const normalized: Record<string, 'read' | 'write'> = {};
  for (const [key, value] of Object.entries(raw)) {
    const uri = validateConnectorModuleUri(key);
    if (value !== 'read' && value !== 'write') {
      throw new TurnError(400, 'Choose read or write access.');
    }
    normalized[uri] = value;
  }
  return normalized;
}

export function assertConnectorModuleAccessAllowedByScopes(
  grantedScopes: readonly string[] | undefined,
  access: 'read' | 'write',
): void {
  if (grantedScopes === undefined) return;
  if (access === 'write' && !grantedScopes.includes('module:prepare')) {
    throw new TurnError(
      400,
      'This connection cannot save to collections yet. Reconnect it with “Prepare saves for your approval” enabled.',
    );
  }
  if (access === 'read' && !grantedScopes.includes('module:read') && !grantedScopes.includes('module:prepare')) {
    throw new TurnError(
      400,
      'This connection does not have collection read permission yet. Reconnect it with “Read approved collections” enabled.',
    );
  }
}

export async function assertConnectorModuleGrantReady(
  background: Pick<BackgroundWorkspace, 'data'> | undefined,
  ownerDid: string,
  entry: Pick<ConnectorRegistrationEntry, 'grantedScopes'>,
  moduleUri: string,
  access: 'read' | 'write',
): Promise<void> {
  const validatedUri = validateConnectorModuleUri(moduleUri);
  assertConnectorModuleAccessAllowedByScopes(entry.grantedScopes, access);
  if (!background) return;
  let ready = false;
  try {
    const check = await background.data(ownerDid, {
      operation: 'check-access',
      module: validatedUri,
      access,
    });
    ready = Boolean(check.ready);
  } catch (err) {
    if (isPermissionError(err)) {
      throw new TurnError(403, 'Wallet access is still required for this collection.');
    }
    throw err;
  }
  if (!ready) {
    throw new TurnError(403, 'Wallet access is still required for this collection.');
  }
}

export async function buildConnectorImpacts(
  background: Pick<BackgroundWorkspace, 'apps' | 'coordinator' | 'connectorOwnsApp'> | undefined,
  ownerDid: string,
  connectors: readonly ConnectorRegistrationEntry[],
): Promise<Record<string, ConnectorReplacementImpact>> {
  const impacts: Record<string, ConnectorReplacementImpact> = {};
  const ownerApps = background
    ? await background
        .apps(ownerDid)
        .then(r => r.apps)
        .catch(() => [])
    : [];
  for (const conn of connectors) {
    if (conn.revokedAt) continue;
    const lineage = connectorLineageGeneration(conn);
    const pendingJobs = background ? background.coordinator.jobs.actorJobs(ownerDid, conn.spiffeId, lineage).length : 0;
    const ownedApps = background
      ? ownerApps.filter(app =>
          background.connectorOwnsApp(
            ownerDid,
            {
              channel: 'mcp',
              actorId: conn.spiffeId,
              grantGeneration: conn.grantGeneration,
              lineageGeneration: lineage,
            },
            app,
          ),
        ).length
      : 0;
    const collections = Object.keys(conn.moduleAccess ?? {});
    impacts[conn.clientId] = {
      grantGeneration: conn.grantGeneration,
      pendingJobs,
      ownedApps,
      collectionCount: collections.length,
      collections,
    };
  }
  return impacts;
}
