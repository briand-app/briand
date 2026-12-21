import { useSyncExternalStore } from 'react';
import { browserData, browserProtocols } from './enbox-client';
import { api, ApiError, apiCredentials, apiUrl, authHeaders, clearInferenceSessionToken } from './api';
import { errorCodeOf, isTransientWorkspaceConnectError } from './error-text';
import { ensureGatewaySession, retrySignInNow } from './inference-auth';
export { isTransientWorkspaceConnectError } from './error-text';
import { browserWorkers } from './workers-client';
import { requestedAccess, type ModuleAccessRequest } from '@briand/shared/record-schema';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import type { BackgroundJob, BackgroundJobKind, JobSteeringNote, TurnPlanStep } from '@briand/shared/background-jobs';
import { setServerModuleAuthoringMode, type ModuleAuthoringMode } from './module-authoring';

export async function backgroundApi<T>(path: string, options?: RequestInit): Promise<T> {
  const owner = browserData.getSnapshot().did;
  if (!owner) throw new Error('Connect your wallet first.');
  const enbox = await browserData.localAccess(owner);
  await ensureGatewaySession(enbox, { requireManagement: true });
  if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  // Every one of these answers or fails on the gateway inside these limits (a check gives up on a silent worker
  // after 45 seconds and asks once more). The limit is for a connection that has silently gone: whatever is
  // waiting on the answer, a locked form included, is always released.
  const reading = !options?.method || options.method === 'GET';
  const request = {
    ...options,
    timeoutMs: reading ? 150_000 : 240_000,
    headers: { ...Object.fromEntries(new Headers(options?.headers).entries()), 'X-Enbox-Owner': owner },
  };
  const route = path === '/session' && reading ? '/session?state=1' : path;
  const send = async () => {
    try {
      return await api<T>(`/background${route}`, request);
    } catch (error) {
      // The browser's own words for a dropped connection ("Failed to fetch") say nothing to the person waiting.
      if (error instanceof TypeError)
        throw new Error('Briand could not be reached. Check your connection and try again.', { cause: error });
      throw error;
    }
  };
  try {
    return await send();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await ensureGatewaySession(enbox, { requireManagement: true });
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      return send();
    }
    throw error;
  }
}

/** Opens the Gateway change stream (see `change-stream.ts`) with the same session checks as `backgroundApi`. */
export async function openChangeStream(owner: string, signal: AbortSignal): Promise<Response> {
  const enbox = await browserData.localAccess(owner);
  await ensureGatewaySession(enbox, { requireManagement: true });
  if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  const response = await fetch(apiUrl('/background/stream'), {
    credentials: apiCredentials(),
    cache: 'no-store',
    signal,
    headers: { ...authHeaders(), 'X-Enbox-Owner': owner, Accept: 'text/event-stream' },
  });
  if (response.status === 401) clearInferenceSessionToken();
  return response;
}

export type BackgroundSetupStage =
  'checking_session' | 'approving_access' | 'starting_workspace' | 'verifying_workspace' | 'securing_connection';

export function describeBackgroundStage(stage?: BackgroundSetupStage): {
  title: string;
  detail: string;
  short: string;
} {
  switch (stage) {
    case 'checking_session':
      return {
        title: 'Checking your Briand workspace…',
        detail: 'Checking whether your Briand workspace is already awake.',
        short: 'Checking workspace…',
      };
    case 'approving_access':
      return {
        title: 'Waiting for Enbox Wallet approval…',
        detail: 'Confirm the requested permissions in Enbox Wallet.',
        short: 'Approve in wallet…',
      };
    case 'starting_workspace':
      return {
        title: 'Starting your Briand workspace…',
        detail: 'Waking your private Briand workspace — first startup can take 10–20 seconds.',
        short: 'Starting workspace…',
      };
    case 'verifying_workspace':
      return {
        title: 'Verifying your Briand workspace…',
        detail: 'Verifying your workspace before handing off your session.',
        short: 'Verifying workspace…',
      };
    case 'securing_connection':
      return {
        title: 'Connecting your session…',
        detail: 'Sharing your approved access with your Briand workspace.',
        short: 'Connecting workspace…',
      };
    default:
      return {
        title: 'Setting up your Briand workspace…',
        detail: 'Preparing your workspace — usually just a few seconds.',
        short: 'Setting up workspace…',
      };
  }
}

export interface BackgroundConnection {
  owner?: string;
  phase: 'idle' | 'connecting' | 'ready' | 'error';
  stage?: BackgroundSetupStage;
  modules: string[];
  error?: string;
  errorCode?: string;
}
type SessionStatus = { ready: boolean; modules: string[]; moduleAuthoring?: ModuleAuthoringMode };

class BrowserBackgroundClient {
  private pending?: { owner: string; promise: Promise<void> };
  private snapshot: BackgroundConnection = { phase: 'idle', modules: [] };
  private checkedAt = 0;
  private readonly listeners = new Set<() => void>();
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(value: BackgroundConnection) {
    this.snapshot = value;
    for (const listener of this.listeners) listener();
  }
  constructor() {
    browserData.subscribe(() => {
      const owner = browserData.getSnapshot().did;
      if (owner !== this.snapshot.owner) {
        this.checkedAt = 0;
        this.publish({ owner, phase: 'idle', modules: [] });
      }
    });
  }
  async refreshStatus(): Promise<BackgroundConnection> {
    const owner = browserData.getSnapshot().did;
    if (!owner) return this.snapshot;
    try {
      const status = await backgroundApi<SessionStatus>('/session');
      if (status.moduleAuthoring) setServerModuleAuthoringMode(status.moduleAuthoring);
      if (browserData.getSnapshot().did === owner) {
        this.checkedAt = Date.now();
        this.publish({ owner, phase: status.ready ? 'ready' : 'idle', modules: status.modules ?? [] });
      }
    } catch (error) {
      if (browserData.getSnapshot().did === owner) {
        this.publish({
          owner,
          phase: error instanceof ApiError && [401, 403].includes(error.status) ? 'idle' : 'error',
          modules: [],
          error: error instanceof Error ? error.message : 'Connection could not be checked.',
          errorCode: errorCodeOf(error),
        });
      }
      throw error;
    }
    return this.snapshot;
  }
  async ensureReady(modules: string[] = [], access: ModuleAccessRequest = 'write'): Promise<void> {
    const owner = browserData.getSnapshot().did;
    if (!owner) throw new Error('Connect your wallet first.');
    if (
      !modules.length &&
      this.snapshot.owner === owner &&
      this.snapshot.phase === 'ready' &&
      Date.now() - this.checkedAt < 60000
    )
      return;
    return this.connect(modules, false, access);
  }
  /** Only newly needed modules can trigger the normal wallet permission dialog. */
  authorize(modules: string[] = [], verifyPermissions = false, access: ModuleAccessRequest = 'write'): Promise<void> {
    return verifyPermissions ? this.connect(modules, true, access) : this.ensureReady(modules, access);
  }
  /** Called after an explicit browser permission change to transfer that approval. */
  sync(): Promise<void> {
    return this.connect([], true, 'write');
  }
  private async connect(requested: string[], forceSync: boolean, access: ModuleAccessRequest): Promise<void> {
    const owner = browserData.getSnapshot().did;
    if (!owner) throw new Error('Connect your wallet first.');
    if (this.pending?.owner === owner) {
      await this.pending.promise;
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      if (!forceSync && !requested.length) return;
      return this.connect(requested, forceSync, access);
    }
    const previous = this.snapshot;
    const promise = (async () => {
      const existingModules = this.snapshot.owner === owner ? this.snapshot.modules : [];
      const setStage = (stage: BackgroundSetupStage) => {
        if (browserData.getSnapshot().did === owner) {
          this.publish({ owner, phase: 'connecting', stage, modules: existingModules });
        }
      };
      let authorizedMissing = false;
      for (let attempt = 0; ; attempt++) {
        setStage('checking_session');
        try {
          const ready = await backgroundApi<SessionStatus>('/session');
          if (ready.moduleAuthoring) setServerModuleAuthoringMode(ready.moduleAuthoring);
          if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
          // Each check is a round trip to the worker; ask about every collection at once.
          const missing = (
            await Promise.all(
              [...new Set(requested)].map(async module => {
                if (!ready.ready || !ready.modules.includes(module)) return module;
                const query = new URLSearchParams({ module, access: requestedAccess(access, module) });
                return (await backgroundApi<{ ready: boolean }>(`/access?${query}`)).ready ? undefined : module;
              }),
            )
          ).filter((module): module is string => module !== undefined);
          if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
          if (ready.ready && !missing.length && (!forceSync || requested.length > 0)) {
            this.checkedAt = Date.now();
            this.publish({ owner, phase: 'ready', modules: ready.modules });
            return;
          }
          if (missing.length && !authorizedMissing) {
            setStage('approving_access');
            const bundles = await Promise.all(
              missing.map(async module => internalWorkspaceBundle(module) ?? (await browserProtocols.bundle(module))),
            );
            await browserData.connect(bundles, false, access);
            authorizedMissing = true;
          }
          if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
          setStage('starting_workspace');
          const status = await browserWorkers.getStatus();
          const machine = status.machine?.enclavePublicKeyJwk
            ? status.machine
            : (await browserWorkers.wakeMachine()).machine;
          setStage('verifying_workspace');
          const key = await browserWorkers.verifyAndPinMachineEnclave(machine);
          if (!key || !machine?.machineId) throw new Error('Couldn’t verify your private workspace. Please retry.');
          setStage('securing_connection');
          const sealed = await browserData.sealWorkspaceSession(machine.machineId, key, Date.now());
          if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
          const connected = await backgroundApi<SessionStatus>('/session', {
            method: 'POST',
            body: JSON.stringify(sealed),
          });
          if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
          if (missing.some(module => !connected.modules?.includes(module)))
            throw new Error('Some requested permissions weren’t approved in your wallet.');
          this.checkedAt = Date.now();
          this.publish({ owner, phase: 'ready', modules: connected.modules ?? [] });
          return;
        } catch (error) {
          if (attempt === 0 && isTransientWorkspaceConnectError(error) && browserData.getSnapshot().did === owner) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
            retrySignInNow();
            continue;
          }
          if (browserData.getSnapshot().did === owner) {
            if (requested.length && previous.owner === owner && previous.phase === 'ready') this.publish(previous);
            else {
              this.publish({
                owner,
                phase: 'error',
                modules: [],
                error: error instanceof Error ? error.message : 'Briand could not finish connecting.',
                errorCode: errorCodeOf(error),
              });
            }
          }
          throw error;
        }
      }
    })();
    this.pending = { owner, promise };
    try {
      await promise;
    } finally {
      if (this.pending?.promise === promise) this.pending = undefined;
    }
  }
  async disable(): Promise<void> {
    const owner = browserData.getSnapshot().did;
    await backgroundApi('/session', { method: 'DELETE' });
    this.checkedAt = 0;
    this.publish({ owner, phase: 'idle', modules: [] });
  }
  async submit(
    kind: BackgroundJobKind,
    input: unknown,
    requestId: string = crypto.randomUUID(),
  ): Promise<BackgroundJob> {
    return (
      await backgroundApi<{ job: BackgroundJob }>('/jobs', {
        method: 'POST',
        body: JSON.stringify({ kind, input, requestId }),
      })
    ).job;
  }
  async job(id: string): Promise<BackgroundJob> {
    return (await backgroundApi<{ job: BackgroundJob }>(`/jobs/${encodeURIComponent(id)}`)).job;
  }
  async jobs(): Promise<BackgroundJob[]> {
    return (await backgroundApi<{ jobs: BackgroundJob[] }>('/jobs')).jobs;
  }
}
export const browserBackground = new BrowserBackgroundClient();
export async function steerJob(
  jobId: string,
  text: string,
): Promise<{ job: BackgroundJob; steering: JobSteeringNote }> {
  return backgroundApi<{ job: BackgroundJob; steering: JobSteeringNote }>(`/jobs/${encodeURIComponent(jobId)}/steer`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}
export async function decideTurnPlan(
  jobId: string,
  decision: { action: 'approve' | 'skip'; steps?: TurnPlanStep[]; userNote?: string },
): Promise<{ job: BackgroundJob }> {
  return backgroundApi<{ job: BackgroundJob }>(`/jobs/${encodeURIComponent(jobId)}/plan`, {
    method: 'POST',
    body: JSON.stringify(decision),
  });
}
export function useBackgroundConnection(): BackgroundConnection {
  return useSyncExternalStore(browserBackground.subscribe, browserBackground.getSnapshot);
}
