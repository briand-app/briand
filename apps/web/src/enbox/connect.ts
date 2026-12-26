import {
  Enbox,
  defineApplicationManifest,
  getApplicationModuleRequests,
  getPendingRedirectConnectType,
} from '@enbox/browser';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';
import {
  requestedAccess,
  type ModuleAccess,
  type ModuleAccessRequest,
  type ProtocolBundle,
} from '@briand/shared/record-schema';
import { getActiveBriandProtocolUri, isActiveCoreBriandModule } from '../confidential/vault';
import { ACCESS_PERMISSIONS as accessPermissions } from '../browser-protocols';
import { isConnectCancelledError } from '../error-text';
import { describeNextApproval } from '../wallet-approval';
import {
  baseIdentityBundles,
  buildApplicationManifest,
  hasModulePermission,
  inspectModuleDefinition,
  mergeStoredSessionRevocations,
  readStoredSessionRevocations,
} from './auth-helpers';
import type { BrowserDataClient } from './client';
import { countPendingRecords } from './session';
import { BrowserDataError, type ApprovedBundle, type BrowserSnapshot, type EnboxRpcLike } from './types';

export async function initializeSession(client: BrowserDataClient): Promise<BrowserSnapshot> {
  try {
    const auth = await client.auth();
    let session = await auth.restoreSession();
    const pendingRedirect = getPendingRedirectConnectType();
    let ensuredApp: ReturnType<typeof defineApplicationManifest> | undefined;
    let saveBundles: ApprovedBundle[] | undefined;

    if (!session && pendingRedirect === 'connect') {
      try {
        const bundles = baseIdentityBundles();
        const fullApplication = buildApplicationManifest(bundles);
        const connected = await auth.connect({
          modules: getApplicationModuleRequests(fullApplication),
          sync: 'live',
        });
        if (!connected.delegateDid) throw new BrowserDataError('Briand needs a scoped Enbox wallet connection.', 403);
        session = connected;
        ensuredApp = fullApplication;
        saveBundles = bundles;
      } catch (error) {
        return client.publish({
          phase: 'disconnected',
          ...(isConnectCancelledError(error)
            ? {}
            : { error: error instanceof Error ? error.message : 'Wallet connection did not finish.' }),
        });
      }
    }
    if (!session) return client.publish({ phase: 'disconnected' });

    if (pendingRedirect === 'refresh' && session.delegateDid) {
      try {
        const bundles = await client.approvedBundles();
        const fullApplication = buildApplicationManifest(bundles);
        const refreshed = await auth.refresh({ modules: getApplicationModuleRequests(fullApplication) });
        if (refreshed.delegateDid) {
          session = refreshed;
          ensuredApp = fullApplication;
        }
      } catch (error) {
        if (!isConnectCancelledError(error)) {
          console.warn('[briand] Pending redirect refresh did not finish:', error);
        }
      }
    }

    const enbox = Enbox.fromSession(session);
    client.enbox = enbox;
    client.attachPacer((enbox.agent as unknown as { rpc?: EnboxRpcLike })?.rpc);

    if (ensuredApp) {
      await enbox.modules.ensureReady({ application: ensuredApp });
    }
    if (saveBundles) {
      await auth.agent.secrets.put(
        await client.approvalKey(session.did),
        new TextEncoder().encode(JSON.stringify(saveBundles)),
      );
    }

    const status = await auth.getConnectionStatus({ checkRevoked: true });
    let connection: BrowserSnapshot['connection'] = status.state;
    if (['active', 'expiring-soon'].includes(status.state)) {
      await client.syncRemoteGrants({ api: enbox, force: true }).catch(() => {});
      const bundles = await client.approvedBundles();
      const coreStatus = await client.coreAccessStatus(enbox, bundles);
      if (coreStatus === 'tenant-inactive') {
        connection = 'tenant-inactive';
      } else if (coreStatus === 'expired') {
        connection = 'expired';
      } else if (coreStatus === 'definition-outdated') {
        connection = 'definition-outdated';
      }
    }

    const pendingSync = await countPendingRecords(client, session.did, auth.agent.secrets);
    return client.publish({
      phase: 'connected',
      did: session.did,
      delegateDid: session.delegateDid,
      connection,
      expiresAt: status.expiresAt,
      pendingSync,
    });
  } catch (error) {
    return client.publish({
      phase: 'error',
      error: error instanceof Error ? error.message : 'Couldn’t restore your wallet session.',
    });
  }
}

export async function connectWallet(
  client: BrowserDataClient,
  additions: ProtocolBundle[],
  forceRenew: boolean,
  access: ModuleAccessRequest,
): Promise<BrowserSnapshot> {
  await client.initialize();
  const auth = await client.auth();
  const currentEnbox = client.enbox;
  if (
    !forceRenew &&
    !additions.length &&
    currentEnbox &&
    ['active', 'expiring-soon'].includes(client.snapshot.connection || '')
  ) {
    return client.snapshot;
  }
  if (auth.session && currentEnbox) {
    const before = await auth.getConnectionStatus({ checkRevoked: false });
    if (['active', 'expiring-soon'].includes(before.state)) {
      try {
        const pending = await client.flushPending(auth.session.did);
        if (pending.remaining)
          throw new BrowserDataError('Finish syncing recent changes before updating wallet access.', 409);
      } catch (error) {
        const current = await auth.getConnectionStatus({ checkRevoked: false });
        if (['active', 'expiring-soon'].includes(current.state))
          throw error; /* Expired access must renew before retained work can drain. */
      }
    }
  }

  const previous = client.snapshot;
  client.publish({ ...previous, phase: 'connecting', error: undefined });
  try {
    const union = new Map((await client.approvedBundles()).map(bundle => [bundle.definition.module, bundle]));
    for (const baseBundle of baseIdentityBundles()) {
      if (!union.has(baseBundle.definition.module)) union.set(baseBundle.definition.module, baseBundle);
    }
    const requestedUris = new Set(additions.map(bundle => bundle.definition.module));
    const approvedBefore = new Set(union.keys());
    for (const bundle of additions) {
      const uri = bundle.definition.module;
      const old = union.get(uri);
      if (old && !authoredModuleDefinitionsEqual(old.definition, bundle.definition))
        throw new BrowserDataError('A different definition is already approved for this protocol.', 409);
      const previousAccess = old?.walletAccess ?? 'write';
      const requested = requestedAccess(access, uri);
      const walletAccess = old && accessPermissions[previousAccess].includes(requested) ? previousAccess : requested;
      union.set(uri, { ...bundle, walletAccess });
    }
    const bundles = [...union.values()];
    const fullApplication = buildApplicationManifest(bundles);
    let targetApplication: ReturnType<typeof defineApplicationManifest> = fullApplication;
    const activeEnbox = client.enbox;
    const canIncrementalRefresh = Boolean(
      !forceRenew &&
        auth.session?.delegateDid &&
        activeEnbox &&
        ['active', 'expiring-soon', 'definition-outdated'].includes(previous.connection || ''),
    );

    if (canIncrementalRefresh && activeEnbox && auth.session) {
      const includeCore =
        !additions.length || previous.connection === 'expiring-soon' || previous.connection === 'definition-outdated';
      const candidateEntries = additions.length
        ? fullApplication.modules.filter(
            entry =>
              requestedUris.has(entry.module.definition.module) ||
              (includeCore && isActiveCoreBriandModule(entry.module.definition.module)),
          )
        : fullApplication.modules.filter(entry => isActiveCoreBriandModule(entry.module.definition.module));

      const missingEntries = (
        await Promise.all(
          candidateEntries.map(async entry => {
            const moduleUri = entry.module.definition.module;
            const permissions = requestedUris.has(moduleUri)
              ? accessPermissions[requestedAccess(access, moduleUri)]
              : entry.permissions;
            // Proactively refresh core Briand permissions alongside a newly requested collection when expiring soon.
            if (isActiveCoreBriandModule(moduleUri) && previous.connection === 'expiring-soon') {
              return { module: entry.module, permissions };
            }
            const missing = (
              await Promise.all(
                permissions.map(async permission =>
                  (await hasModulePermission(activeEnbox, moduleUri, permission, true)) ? undefined : permission,
                ),
              )
            ).filter((value): value is ModuleAccess => value !== undefined);
            if (missing.length) return { module: entry.module, permissions: missing };
            const defStatus = await inspectModuleDefinition(activeEnbox, entry.module.definition, true);
            if (defStatus === 'tenant-inactive') {
              throw new BrowserDataError(
                'Your Enbox Node for this identity is not active. Activate storage in Enbox Wallet or sign in with an active identity.',
                403,
              );
            }
            if (defStatus !== 'match') return { module: entry.module, permissions };
            return undefined;
          }),
        )
      ).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);

      if (missingEntries.length === 0) {
        await auth.agent.secrets.put(
          await client.approvalKey(auth.session.did),
          new TextEncoder().encode(JSON.stringify(bundles)),
        );
        return client.publish({ ...previous, phase: 'connected', error: undefined });
      }
      targetApplication = defineApplicationManifest({ modules: missingEntries });
    }

    const priorRevocations = canIncrementalRefresh ? readStoredSessionRevocations() : [];
    if (auth.session?.delegateDid) {
      // Tell Briand's approval dialog what is new, and whether this renews access too.
      const asked = new Set(targetApplication.modules.map(entry => entry.module.definition.module));
      describeNextApproval({
        renewing: !canIncrementalRefresh || !additions.length || asked.has(getActiveBriandProtocolUri()),
        added: [...requestedUris].filter(uri => asked.has(uri) && (canIncrementalRefresh || !approvedBefore.has(uri))),
      });
    }

    const session = auth.session?.delegateDid
      ? await auth.refresh({ modules: getApplicationModuleRequests(targetApplication) })
      : await auth.connect({ modules: getApplicationModuleRequests(fullApplication), sync: 'live' });

    if (priorRevocations.length > 0) {
      mergeStoredSessionRevocations(priorRevocations);
    }
    if (canIncrementalRefresh && session.delegateDid) {
      try {
        const allModuleUris = [
          ...new Set(fullApplication.modules.map(m => m.module.definition.module).filter(Boolean)),
        ];
        await (session.agent as any).sync?.setIdentityOptions?.({
          did: session.did,
          options: { delegateDid: session.delegateDid, modules: allModuleUris },
        });
      } catch {}
    }

    if (!session.delegateDid) throw new BrowserDataError('Briand needs a scoped Enbox wallet connection.', 403);
    const next = Enbox.fromSession(session);
    await next.modules.ensureReady({ application: targetApplication });
    const status = await auth.getConnectionStatus({ checkRevoked: true });
    if (!['active', 'expiring-soon'].includes(status.state))
      throw new BrowserDataError('Your wallet access isn’t active. Reconnect your Enbox wallet.', 401);
    await auth.agent.secrets.put(
      await client.approvalKey(session.did),
      new TextEncoder().encode(JSON.stringify(bundles)),
    );

    const prevEnbox = client.enbox;
    const ownerChanged =
      (prevEnbox?.connectedDid && prevEnbox.connectedDid !== next.connectedDid) ||
      (previous.did && previous.did !== session.did);
    prevEnbox?.close();
    client.enbox = next;
    client.attachPacer((next.agent as unknown as { rpc?: EnboxRpcLike })?.rpc);
    if (ownerChanged) {
      client.clearReadCaches();
      client.resetRemoteGrantSyncCooldown();
    } else {
      client.clearInFlightQueries();
    }
    await client.syncRemoteGrants({ api: next, force: true }).catch(() => {});
    const pendingSync = await countPendingRecords(client, session.did, auth.agent.secrets);
    return client.publish({
      phase: 'connected',
      did: session.did,
      delegateDid: session.delegateDid,
      connection: status.state,
      expiresAt: status.expiresAt,
      pendingSync,
    });
  } catch (error) {
    client.publish({
      ...previous,
      error: isConnectCancelledError(error)
        ? undefined
        : error instanceof Error
          ? error.message
          : 'Wallet connection did not finish.',
    });
    throw error;
  }
}
