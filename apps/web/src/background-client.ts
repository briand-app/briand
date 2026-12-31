import { useSyncExternalStore } from 'react';
import { browserData, browserProtocols } from './enbox';
import { clearInferenceSessionToken } from './api';
import {
  gatewayApi,
  setConfidentialAutoConnectGuard,
  setConfidentialEnsureReady,
  WORKSPACE_STOPPED_MESSAGE,
  type GatewayApiOptions,
} from './approval-service';
import { errorCodeOf, isTransientWorkspaceConnectError } from './error-text';
import { ensureInferenceSession, retrySignInNow } from './inference-auth';
import { requestedAccess, type ModuleAccessRequest } from '@briand/shared/record-schema';
import type { BackgroundJob, BackgroundJobKind, JobSteeringNote, TurnPlanStep } from '@briand/shared/background-jobs';
import { isKeyLockerEnabled } from './confidential/config';
import { ensureKeyLockerAutoEnrolled } from './confidential/key-locker-client';
import { confidentialTransport } from './confidential/transport';
import {
  clearCachedWorkspaceUserKey,
  ensureWorkspaceUserKey,
  getActiveInternalWorkspaceBundle,
} from './confidential/vault';

export async function backgroundApi<T>(
  path: string,
  options?: RequestInit,
  auth?: Pick<GatewayApiOptions, 'expectedOwner' | 'retrySignIn'>,
): Promise<T> {
  // Every one of these answers or fails inside these limits so whatever is waiting
  // on the answer (a locked form included) is always released.
  const reading = !options?.method || options.method === 'GET';
  return gatewayApi<T>(`/background${path}`, options, {
    ...auth,
    timeoutMs: reading ? 150_000 : 240_000,
    friendlyNetworkError: true,
    requireConnectedPhase: false,
  });
}

/** Opens the encrypted change stream (see `change-stream.ts`) with the same session checks as `backgroundApi`. */
export async function openChangeStream(owner: string, signal: AbortSignal): Promise<Response> {
  const enbox = await browserData.localAccess(owner);
  await ensureInferenceSession(enbox);
  const getUserKey = async (opts?: { forceRemoteRefresh?: boolean }) => {
    const api = await browserData.access(owner);
    return ensureWorkspaceUserKey(api, owner, opts);
  };
  const response = await confidentialTransport.openEncryptedChangeStream(owner, signal, getUserKey);
  if (response.status === 401 && !signal.aborted) {
    void response.body?.cancel().catch(() => {});
    clearInferenceSessionToken();
    retrySignInNow();
    await ensureInferenceSession(enbox);
    return confidentialTransport.openEncryptedChangeStream(owner, signal, getUserKey);
  }
  return response;
}

export type BackgroundSetupStage =
  'checking_session' | 'approving_access' | 'starting_workspace' | 'securing_connection';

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
        title: 'Starting your private workspace…',
        detail:
          'Booting and verifying your isolated Intel TDX workspace (~45–60 seconds). If your screen locks, it will reconnect automatically when you wake it.',
        short: 'Starting private workspace…',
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

class BrowserBackgroundClient {
  private pending?: { owner: string; promise: Promise<void> };
  private snapshot: BackgroundConnection = { phase: 'idle', modules: [] };
  private connectGeneration = 0;
  private explicitlyStoppedOwner?: string;
  private readonly listeners = new Set<() => void>();
  getSnapshot = () => this.snapshot;
  isExplicitlyStopped = (owner?: string): boolean =>
    Boolean(owner && this.explicitlyStoppedOwner === owner && this.pending?.owner !== owner);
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
        if (this.snapshot.owner) {
          clearCachedWorkspaceUserKey(this.snapshot.owner);
          confidentialTransport.clearPausedCheckpoints();
          confidentialTransport.close(true);
        }
        this.connectGeneration++;
        this.pending = undefined;
        this.explicitlyStoppedOwner = undefined;
        this.publish({ owner, phase: 'idle', modules: [] });
      }
    });
    confidentialTransport.subscribeClose(closedOwner => {
      if (closedOwner && closedOwner === this.snapshot.owner && this.snapshot.phase === 'ready') {
        this.publish({ owner: closedOwner, phase: 'idle', modules: this.snapshot.modules });
      }
    });
  }
  async ensureReady(modules: string[] = [], access: ModuleAccessRequest = 'write'): Promise<void> {
    const owner = browserData.getSnapshot().did;
    if (!owner) throw new Error('Connect your wallet first.');
    if (
      !modules.length &&
      this.snapshot.owner === owner &&
      this.snapshot.phase === 'ready' &&
      confidentialTransport.isSessionOpen(owner)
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
  /** Retries connecting; passes forceNew only when explicitly restarting onto a newer enclave image. */
  retry(forceNew = false): Promise<void> {
    return this.connect([], true, 'write', forceNew);
  }
  private async connect(
    requested: string[],
    forceSync: boolean,
    access: ModuleAccessRequest,
    forceNew = false,
  ): Promise<void> {
    const owner = browserData.getSnapshot().did;
    if (!owner) throw new Error('Connect your wallet first.');
    if (this.pending?.owner === owner) {
      await this.pending.promise;
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      if (!forceSync && !requested.length) return;
      return this.connect(requested, forceSync, access);
    }
    const previous = this.snapshot;
    const gen = ++this.connectGeneration;
    const isCancelled = () => this.connectGeneration !== gen;
    const assertActive = () => {
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      if (isCancelled()) throw new Error('Background workspace connection was cancelled.');
    };
    const markReady = (modules: string[]) => {
      if (this.explicitlyStoppedOwner === owner) this.explicitlyStoppedOwner = undefined;
      this.publish({ owner, phase: 'ready', modules });
    };
    const promise = (async () => {
      const existingModules = this.snapshot.owner === owner ? this.snapshot.modules : [];
      const setStage = (stage: BackgroundSetupStage) => {
        if (browserData.getSnapshot().did === owner && !isCancelled()) {
          this.publish({ owner, phase: 'connecting', stage, modules: existingModules });
        }
      };
      let authorizedMissing = false;
      for (let attempt = 0; ; attempt++) {
        assertActive();
        setStage('checking_session');
        try {
          // Never hit plaintext /background/session, /machine/*, or /access.
          if (!forceSync && !requested.length && confidentialTransport.isSessionOpen(owner)) {
            markReady(existingModules);
            return;
          }
          // First ensure local wallet grants for any requested collections.
          await browserData.access(owner);
          assertActive();
          let missing = requested.length ? [...new Set(requested)] : [];
          if (missing.length && !authorizedMissing) {
            const checks = await Promise.all(
              missing.map(async module =>
                (await browserData.isAuthorized(module, requestedAccess(access, module))) ? undefined : module,
              ),
            );
            missing = checks.filter((m): m is string => m !== undefined);
            if (missing.length) {
              setStage('approving_access');
              const bundles = await Promise.all(
                missing.map(
                  async module => getActiveInternalWorkspaceBundle(module) ?? (await browserProtocols.bundle(module)),
                ),
              );
              await browserData.connect(bundles, false, access);
              authorizedMissing = true;
            }
          }
          assertActive();
          const enbox = await browserData.localAccess(owner);
          await ensureInferenceSession(enbox);
          assertActive();
          setStage('starting_workspace');
          const getCredentialsToSeal = async () => {
            setStage('securing_connection');
            const freshApi = await browserData.access(owner);
            const userKeyEntry = await ensureWorkspaceUserKey(freshApi, owner);
            const grantGeneration = Date.now();
            const delegatedDwnSession = await browserData.exportDelegatedSessionPayload(owner);
            return {
              delegatedDwnSession,
              userKey: userKeyEntry.record,
              grantGeneration,
              delegateDid: freshApi.delegateDid,
            };
          };
          const connectOrRefresh = async () => {
            if (!forceNew && confidentialTransport.isSessionOpen(owner)) {
              const knownModules = confidentialTransport.getAuthorizedModules();
              if (
                !forceSync &&
                !authorizedMissing &&
                requested.every(m => existingModules.includes(m) || knownModules.includes(m))
              ) {
                return { ready: true, modules: knownModules.length > 0 ? [...knownModules] : [...existingModules] };
              }
              try {
                return await confidentialTransport.refreshSessionGrants(owner, getCredentialsToSeal);
              } catch (refreshErr) {
                if (confidentialTransport.isSessionOpen(owner)) throw refreshErr;
              }
            }
            return confidentialTransport.ensureSession(owner, getCredentialsToSeal, { forceNew });
          };
          let connected;
          try {
            connected = await connectOrRefresh();
          } catch (err) {
            if ((err as { status?: number })?.status !== 401) throw err;
            clearInferenceSessionToken();
            retrySignInNow();
            await ensureInferenceSession(enbox);
            assertActive();
            connected = await connectOrRefresh();
          }
          assertActive();
          const activeModules = connected.modules ?? [];
          if (requested.some(module => !activeModules.includes(module))) {
            throw new Error('Some requested permissions weren’t approved in your wallet.');
          }
          markReady(activeModules);
          if (isKeyLockerEnabled()) {
            void ensureKeyLockerAutoEnrolled(owner, { forceRefresh: authorizedMissing || forceSync });
          }
          return;
        } catch (error) {
          if (
            attempt === 0 &&
            !isCancelled() &&
            isTransientWorkspaceConnectError(error) &&
            browserData.getSnapshot().did === owner
          ) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            assertActive();
            retrySignInNow();
            continue;
          }
          if (browserData.getSnapshot().did === owner && !isCancelled()) {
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
    if (!owner) return;
    this.explicitlyStoppedOwner = owner;
    const gen = ++this.connectGeneration;
    if (this.pending?.owner === owner) this.pending = undefined;
    await confidentialTransport.stopWorker(owner);
    if (this.connectGeneration !== gen || browserData.getSnapshot().did !== owner) return;
    clearCachedWorkspaceUserKey(owner);
    this.explicitlyStoppedOwner = owner;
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
export { WORKSPACE_STOPPED_MESSAGE };
export const browserBackground = new BrowserBackgroundClient();
setConfidentialEnsureReady(() => browserBackground.ensureReady());
setConfidentialAutoConnectGuard(owner => !browserBackground.isExplicitlyStopped(owner));

/** Returns true when confidential workspace is explicitly stopped for `owner` with no open session. */
export function isConfidentialWorkspaceStopped(owner?: string): boolean {
  return Boolean(owner && browserBackground.isExplicitlyStopped(owner) && !confidentialTransport.isSessionOpen(owner));
}

/** Invokes `onReady` whenever the workspace for `owner` transitions into the `ready` phase. */
export function subscribeWorkspaceReady(owner: string, onReady: () => void): () => void {
  const initialSnap = browserBackground.getSnapshot();
  let prevPhase = initialSnap.owner === owner ? initialSnap.phase : 'idle';
  return browserBackground.subscribe(() => {
    const snap = browserBackground.getSnapshot();
    const nextPhase = snap.owner === owner ? snap.phase : 'idle';
    if (nextPhase !== prevPhase) {
      prevPhase = nextPhase;
      if (nextPhase === 'ready') onReady();
    }
  });
}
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
