import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { confidentialTransport } from '../confidential/transport';
import { getActiveBriandProtocolUri, getActiveInternalWorkspaceBundle } from '../confidential/vault';
import { api, type Status } from '../api';
import { browserBackground, describeBackgroundStage, useBackgroundConnection } from '../background-client';
import { serviceWorkerUpdates } from '../browser-startup';
import { browserData } from '../enbox';
import { errorCodeOf, errorText, isConnectCancelledError } from '../error-text';
import { resetReviewStoreState } from '../inbox/review-store';
import { retrySignInNow } from '../inference-auth';
import { hasUnresolvedOnboardingHandoff } from '../mint';
import {
  browserProfile,
  hasSeenProfileOnboarding,
  markProfileOnboardingSeen,
  type UserProfile,
} from '../profile-service';
import { useBlobUrl } from '../shared/ui';
import { setStarterHandoffToken, withApprovalReason, type ApprovalReason } from '../wallet-approval';
import { clearOwnerWorkspaceStores } from '../workspace-stores';
import type { OnboardingConnectIntent, ProfileWizardMode } from './types';
import type { OnboardingInviteController } from './useOnboardingInvite';
import type { WorkspaceDataController } from './useWorkspaceData';
import type { WorkspaceNavigationController } from './useWorkspaceNavigation';

export interface WorkspaceSessionBridge {
  onProtocolCatalogChanged: () => void;
  onRefreshData: () => Promise<void>;
  onRestrictIndex: () => void;
  hasDraftAttachments: () => boolean;
  onClearForNewAccount: () => void;
  onOwnerChange: (previousOwner: string | undefined, nextOwner: string | undefined) => void;
  onDisconnectBeforeLogout: () => void;
  onDisconnectCleanup: () => void;
}

export interface UseWorkspaceSessionOptions {
  invite: OnboardingInviteController;
  data: Pick<WorkspaceDataController, 'protocolRevision' | 'loadingData'>;
  nav: Pick<WorkspaceNavigationController, 'focusedJobId' | 'dataOpen'>;
  bridgeRef: RefObject<WorkspaceSessionBridge | null>;
  hasPendingOAuthConsent?: boolean;
}

export type WorkspaceSessionController = ReturnType<typeof useWorkspaceSession>;

export function useWorkspaceSession({
  invite,
  data,
  nav,
  bridgeRef,
  hasPendingOAuthConsent = false,
}: UseWorkspaceSessionOptions) {
  const { protocolRevision, loadingData } = data;
  const { focusedJobId, dataOpen } = nav;
  const {
    sessionFenceRef,
    storageHandoffVersion,
    applyingInvite,
    inviteApplyError,
    applyConnectIntent,
    prepareStorageHandoff,
    clearForSignInOnly,
    setPreparingStorage,
    resetInviteState,
    ensureConnectedSetup,
  } = invite;

  const backgroundConnection = useBackgroundConnection();
  const appUpdate = useSyncExternalStore(
    serviceWorkerUpdates.subscribe,
    serviceWorkerUpdates.getSnapshot,
    serviceWorkerUpdates.getSnapshot,
  );
  const [dismissedUpdate, setDismissedUpdate] = useState(false);
  useEffect(() => {
    if (!appUpdate.available) setDismissedUpdate(false);
  }, [appUpdate.available]);
  const [serverStatus, setServerStatus] = useState<Status | null>(null);
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);

  const refreshStatus = useCallback(async () => {
    const s = await api<Status>('/status');
    setServerStatus(s);
    return s;
  }, []);

  useEffect(() => {
    const onOnline = () => {
      setOffline(false);
      retrySignInNow();
      void refreshStatus().catch(() => {});
    };
    const onOffline = () => setOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [refreshStatus]);

  const browser = useSyncExternalStore(browserData.subscribe, browserData.getSnapshot, browserData.getSnapshot);
  const dataConnected = !!browser.did && (browser.phase === 'connected' || browser.phase === 'connecting');
  const status: Status | null =
    browser.phase === 'initializing' && !serverStatus
      ? null
      : {
          ...serverStatus,
          connected: dataConnected,
          inferenceReady: serverStatus?.inferenceReady ?? false,
          userDid: browser.did,
          connection: browser.connection === 'none' ? undefined : browser.connection,
          grantExpiresAt: browser.expiresAt,
        };
  const needsRenewal = status?.connection === 'expired' || status?.connection === 'revoked';
  const definitionOutdated = status?.connection === 'definition-outdated';
  const tenantInactive = status?.connection === 'tenant-inactive';
  // Wallet data is readable: connected and the grant has not lapsed.
  const dataReady = dataConnected && !needsRenewal && !tenantInactive;

  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState<string | undefined>();
  const setAppError = useCallback((problem: unknown) => {
    setError(errorText(problem));
    setErrorCode(errorCodeOf(problem));
  }, []);
  const clearAppError = useCallback(() => {
    setError('');
    setErrorCode(undefined);
  }, []);

  const [connectNote, setConnectNote] = useState('');
  const [justConnected, setJustConnected] = useState(false);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const profileAvatarUrl = useBlobUrl(userProfile?.avatarBlob);
  const profileHeroUrl = useBlobUrl(userProfile?.heroBlob);
  const [profileWizardMode, setProfileWizardMode] = useState<ProfileWizardMode>(null);
  const [disconnectWarning, setDisconnectWarning] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);

  const disconnectingRef = useRef(false);
  const renewAttemptRef = useRef<Promise<void> | null>(null);
  const connectionAttemptRef = useRef<{ id: number; did?: string; promise: Promise<void> } | null>(null);
  const activeOwner = useRef<string | undefined>(undefined);
  const onboardingInitialized = useRef(false);
  const previouslyConnected = useRef(false);

  useEffect(() => {
    if (browser.phase === 'initializing') return;
    if (!onboardingInitialized.current) {
      onboardingInitialized.current = true;
      previouslyConnected.current = dataConnected;
      return;
    }
    if (dataConnected && !previouslyConnected.current) {
      previouslyConnected.current = true;
      setConnectNote('');
      setJustConnected(true);
    } else if (!dataConnected && previouslyConnected.current) {
      previouslyConnected.current = false;
      setJustConnected(false);
    }
  }, [browser.phase, dataConnected]);

  useEffect(() => {
    const owner = browser.did;
    if (!owner || !dataConnected || needsRenewal || tenantInactive) {
      if (!owner) {
        setUserProfile(null);
        setProfileWizardMode(null);
      }
      setProfileLoaded(false);
      return;
    }
    let active = true;
    const unsub = browserProfile.subscribe(owner, profile => {
      if (!active || browserData.getSnapshot().did !== owner) return;
      setUserProfile(profile);
      setProfileLoaded(true);
    });
    void browserProfile.load(owner).then(profile => {
      if (!active || browserData.getSnapshot().did !== owner) return;
      if (profile) setUserProfile(profile);
      setProfileLoaded(profile !== null);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [browser.did, dataConnected, needsRenewal, tenantInactive, protocolRevision]);

  useEffect(() => {
    const owner = browser.did;
    if (
      !status?.connected ||
      !owner ||
      needsRenewal ||
      definitionOutdated ||
      tenantInactive ||
      !profileLoaded ||
      !userProfile?.isNewlyCreated ||
      focusedJobId ||
      hasPendingOAuthConsent ||
      applyingInvite ||
      inviteApplyError ||
      loadingData ||
      backgroundConnection.phase !== 'ready' ||
      hasUnresolvedOnboardingHandoff(undefined, owner) ||
      profileWizardMode
    ) {
      return;
    }
    let active = true;
    void hasSeenProfileOnboarding(owner).then(seen => {
      if (!active || browserData.getSnapshot().did !== owner || seen) return;
      setProfileWizardMode('onboarding');
    });
    return () => {
      active = false;
    };
  }, [
    status?.connected,
    browser.did,
    needsRenewal,
    definitionOutdated,
    tenantInactive,
    profileLoaded,
    userProfile?.isNewlyCreated,
    focusedJobId,
    hasPendingOAuthConsent,
    applyingInvite,
    inviteApplyError,
    loadingData,
    backgroundConnection.phase,
    backgroundConnection.stage,
    storageHandoffVersion,
    profileWizardMode,
  ]);

  useEffect(() => {
    return browserData.subscribeGrants(addedModules => {
      if (!addedModules.length) return;
      bridgeRef.current?.onProtocolCatalogChanged();
      const owner = browserData.getSnapshot().did;
      const bg = browserBackground.getSnapshot();
      if (owner && bg.owner === owner && bg.phase === 'ready') {
        void browserBackground.sync().catch(() => {});
      }
    });
  }, [bridgeRef]);

  useEffect(() => {
    const owner = browser.did;
    if (!dataConnected || needsRenewal || !owner) return;
    const syncGrants = () => {
      if (browserData.getSnapshot().did !== owner) return;
      void browserData.syncRemoteGrants().catch(() => {});
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      syncGrants();
      const snapshot = browserData.getSnapshot();
      if (
        navigator.onLine !== false &&
        snapshot.did === owner &&
        snapshot.connection !== 'tenant-inactive' &&
        snapshot.connection !== 'definition-outdated' &&
        !browserBackground.isExplicitlyStopped(owner) &&
        browserBackground.getSnapshot().phase === 'idle' &&
        !confidentialTransport.isSessionOpen(owner)
      ) {
        void browserBackground.ensureReady().catch(() => {});
      }
    };
    window.addEventListener('focus', syncGrants);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', syncGrants);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [dataConnected, needsRenewal, browser.did]);

  useEffect(() => {
    const owner = browser.did;
    if (!dataOpen || !dataConnected || needsRenewal || !owner) return;
    void browserData.syncRemoteGrants({ force: true }).catch(() => {});
  }, [dataOpen, dataConnected, needsRenewal, browser.did]);

  useEffect(() => {
    void refreshStatus().catch(e => setError(errorText(e)));
    void browserData
      .initialize()
      .then(async s => {
        if (s.phase === 'connected' && s.connection !== 'tenant-inactive') {
          if (s.did) {
            void ensureConnectedSetup(s.did).finally(() => {
              void refreshStatus().catch(() => {});
            });
          } else {
            void browserBackground
              .ensureReady()
              .catch(() => {})
              .finally(() => {
                void refreshStatus().catch(() => {});
              });
          }
        }
        if (s.error) setError(s.error);
      })
      .catch(e => setError(errorText(e)));
  }, [refreshStatus, ensureConnectedSetup]);

  useEffect(() => {
    const previous = activeOwner.current;
    activeOwner.current = browser.did;
    if (previous === browser.did) return;
    if (previous) {
      setUserProfile(null);
      if (!disconnectingRef.current || Boolean(browser.did)) {
        sessionFenceRef.current++;
      }
      connectionAttemptRef.current = null;
      clearOwnerWorkspaceStores(previous);
      resetReviewStoreState();
    } else if (browser.did && disconnectingRef.current) {
      // A reconnect completed while a prior logout request was still finishing.
      sessionFenceRef.current++;
    }
    resetInviteState({
      clearInFlight: Boolean(previous),
      clearPreparing: Boolean(previous),
      clearNote: true,
      refreshStorageSplit: true,
    });
    bridgeRef.current?.onOwnerChange(previous, browser.did);
    setDisconnectWarning(null);
    clearAppError();
    if (browser.did) {
      void bridgeRef.current?.onRefreshData().catch(err => setAppError(err));
    }
  }, [browser.did, sessionFenceRef, resetInviteState, clearAppError, setAppError, bridgeRef]);

  useEffect(() => {
    const owner = browser.did;
    if (!owner) return;
    if (
      browser.connection === 'expired' ||
      browser.connection === 'revoked' ||
      browser.connection === 'tenant-inactive'
    ) {
      bridgeRef.current?.onRestrictIndex();
      return;
    }
    if (browser.phase !== 'connected') return;
    const retry = () => {
      void browserData.flushPending(owner).catch(() => {});
    };
    retry();
    window.addEventListener('online', retry);
    return () => {
      window.removeEventListener('online', retry);
    };
  }, [browser.did, browser.phase, browser.connection, bridgeRef]);

  const startConnection = useCallback(
    async (intent?: OnboardingConnectIntent) => {
      if (disconnectingRef.current) return;
      if (connectionAttemptRef.current) {
        return connectionAttemptRef.current.promise;
      }
      clearAppError();
      retrySignInNow();
      setConnectNote('');

      // Synchronously apply explicit starter invite intent before any async work or ref reads
      // so the locked attempt never reads a stale invite code from the previous render.
      const explicitInviteCode = applyConnectIntent(intent);

      const run = async () => {
        const attemptId = ++sessionFenceRef.current;
        const isAttemptStale = (expectedDid?: string) =>
          sessionFenceRef.current !== attemptId ||
          (expectedDid !== undefined && browserData.getSnapshot().did !== expectedDid);
        try {
          const previousDid = browserData.getSnapshot().did;
          let preparedHandoffToken: string | undefined;
          if (!previousDid && intent?.mode !== 'signin') {
            preparedHandoffToken = await prepareStorageHandoff(explicitInviteCode, () => isAttemptStale());
            if (isAttemptStale()) return;
          }
          let connected: { did?: string };
          try {
            const doConnect = () =>
              !previousDid && bridgeRef.current?.hasDraftAttachments()
                ? browserData.connect(
                    [getActiveInternalWorkspaceBundle(getActiveBriandProtocolUri())!],
                    false,
                    'delete',
                  )
                : browserData.connect();
            connected = previousDid
              ? await withApprovalReason({ purpose: 'Renew your Enbox Wallet access for Briand.' }, doConnect)
              : await doConnect();
          } finally {
            if (preparedHandoffToken) setStarterHandoffToken(undefined);
          }
          if (isAttemptStale()) return;
          if (connectionAttemptRef.current?.id === attemptId) {
            connectionAttemptRef.current.did = connected.did;
          }
          if (previousDid !== connected.did) {
            bridgeRef.current?.onClearForNewAccount();
          }
          await bridgeRef.current?.onRefreshData();
          if (isAttemptStale(connected.did)) return;
          if (connected.did) {
            retrySignInNow();
            await ensureConnectedSetup(connected.did);
            if (isAttemptStale(connected.did)) return;
          } else {
            retrySignInNow();
            await browserBackground.ensureReady();
          }
          void refreshStatus().catch(() => {});
          void browserData
            .flushPending(connected.did)
            .then(() => {
              if (!isAttemptStale(connected.did)) return bridgeRef.current?.onRefreshData();
            })
            .catch(() => {});
        } catch (err) {
          if (isAttemptStale()) return;
          if (isConnectCancelledError(err)) {
            if (!browserData.getSnapshot().did) {
              setConnectNote('Connection cancelled — nothing was shared. Connect whenever you’re ready.');
            } else {
              clearAppError();
              setError('Wallet renewal was cancelled. Renew access whenever you’re ready.');
            }
            return;
          }
          setAppError(err);
        } finally {
          setPreparingStorage(false);
          if (connectionAttemptRef.current?.id === attemptId) {
            connectionAttemptRef.current = null;
          }
        }
      };

      const promise = run();
      connectionAttemptRef.current = { id: sessionFenceRef.current, promise };
      return promise;
    },
    [
      applyConnectIntent,
      bridgeRef,
      clearAppError,
      ensureConnectedSetup,
      prepareStorageHandoff,
      refreshStatus,
      sessionFenceRef,
      setAppError,
      setPreparingStorage,
    ],
  );

  const connectWithoutInvite = useCallback(() => {
    if (disconnectingRef.current || connectionAttemptRef.current) return;
    // Sign-in-only connects without reclaiming or preparing any prior wallet's storage split;
    // any pending split is reconciled only after the connecting DID is known.
    clearForSignInOnly();
    void startConnection({ mode: 'signin' });
  }, [clearForSignInOnly, startConnection]);

  const renewBrowser = useCallback(
    async (reason?: ApprovalReason) => {
      if (disconnectingRef.current) return;
      if (renewAttemptRef.current) return renewAttemptRef.current;
      const owner = browserData.getSnapshot().did;
      const fence = sessionFenceRef.current;
      let run!: Promise<void>;
      run = (async () => {
        clearAppError();
        try {
          await withApprovalReason(reason ?? { purpose: 'Renew your Enbox Wallet access for Briand.' }, async () => {
            await browserData.renew();
            if (sessionFenceRef.current !== fence || (owner && browserData.getSnapshot().did !== owner)) return;
            await browserBackground.sync();
          });
          if (sessionFenceRef.current !== fence || (owner && browserData.getSnapshot().did !== owner)) return;
          await bridgeRef.current?.onRefreshData();
          if (sessionFenceRef.current !== fence || (owner && browserData.getSnapshot().did !== owner)) return;
          bridgeRef.current?.onProtocolCatalogChanged();
        } catch (err) {
          if (sessionFenceRef.current !== fence) return;
          if (isConnectCancelledError(err)) {
            clearAppError();
            setError('Wallet renewal was cancelled. Renew access whenever you’re ready.');
          } else {
            setAppError(err);
          }
        } finally {
          if (renewAttemptRef.current === run) renewAttemptRef.current = null;
        }
      })();
      renewAttemptRef.current = run;
      return run;
    },
    [bridgeRef, clearAppError, sessionFenceRef, setAppError],
  );

  const disconnect = useCallback(
    async (force = false) => {
      if (disconnectingRef.current) return;
      disconnectingRef.current = true;
      setDisconnecting(true);
      if (force) setDisconnectWarning(null);
      // Bump sessionFenceRef BEFORE browserData.disconnect so any racing startConnection /
      // renewBrowser / invite work is invalidated immediately.
      sessionFenceRef.current++;
      connectionAttemptRef.current = null;
      try {
        await browserData.disconnect({ force });
      } catch (err) {
        disconnectingRef.current = false;
        setDisconnecting(false);
        if (!force) {
          setDisconnectWarning(errorText(err));
          return;
        }
        setAppError(err);
        return;
      }
      const logoutFence = ++sessionFenceRef.current;
      connectionAttemptRef.current = null;
      resetInviteState({ clearInFlight: true, clearPreparing: true });
      clearOwnerWorkspaceStores();
      resetReviewStoreState();
      bridgeRef.current?.onDisconnectBeforeLogout();
      try {
        await api('/auth/logout', { method: 'POST', body: '{}' });
      } catch {
        /* Browser data access can end while inference is offline. */
      } finally {
        const stillDisconnected =
          sessionFenceRef.current === logoutFence && !browserData.getSnapshot().did && !connectionAttemptRef.current;
        if (stillDisconnected) {
          setServerStatus(prev =>
            prev
              ? {
                  ...prev,
                  connected: false,
                  userDid: undefined,
                  authenticated: false,
                  principal: undefined,
                }
              : null,
          );
          clearOwnerWorkspaceStores();
          resetReviewStoreState();
          resetInviteState({ clearNote: true });
          bridgeRef.current?.onDisconnectCleanup();
          setDisconnectWarning(null);
          clearAppError();
        }
        disconnectingRef.current = false;
        setDisconnecting(false);
      }
    },
    [bridgeRef, clearAppError, resetInviteState, sessionFenceRef, setAppError],
  );

  const applyAppUpdate = useCallback(async (updateBlocked: boolean) => {
    try {
      await serviceWorkerUpdates.applyUpdate(async () => {
        if (updateBlocked) throw new Error('Finish or discard your drafts and pending work before updating.');
      });
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  const closeProfileWizard = useCallback(() => {
    if (profileWizardMode === 'onboarding' && browser.did) {
      void markProfileOnboardingSeen(browser.did);
    }
    setProfileWizardMode(null);
  }, [browser.did, profileWizardMode]);

  const walletState =
    browser.phase === 'initializing'
      ? 'Checking session…'
      : !status?.connected
        ? browser.phase === 'connecting'
          ? 'Opening wallet…'
          : 'Wallet not connected'
        : tenantInactive
          ? 'Enbox Node inactive'
          : needsRenewal || definitionOutdated
            ? 'Wallet access needed'
            : backgroundConnection.phase === 'ready'
              ? userProfile?.data.displayName?.trim() || 'Wallet connected'
              : backgroundConnection.phase === 'connecting'
                ? describeBackgroundStage(backgroundConnection.stage).short
                : backgroundConnection.phase === 'error'
                  ? 'Wallet needs attention'
                  : 'Wallet settings';
  const walletWarning = tenantInactive || needsRenewal || definitionOutdated || backgroundConnection.phase === 'error';

  return {
    backgroundConnection,
    appUpdate,
    dismissedUpdate,
    setDismissedUpdate,
    serverStatus,
    offline,
    browser,
    status,
    dataConnected,
    dataReady,
    needsRenewal,
    definitionOutdated,
    tenantInactive,
    walletState,
    walletWarning,
    error,
    errorCode,
    setError,
    setErrorCode,
    setAppError,
    clearAppError,
    connectNote,
    justConnected,
    setJustConnected,
    userProfile,
    setUserProfile,
    profileAvatarUrl,
    profileHeroUrl,
    profileWizardMode,
    setProfileWizardMode,
    closeProfileWizard,
    disconnectWarning,
    setDisconnectWarning,
    disconnecting,
    startConnection,
    connectWithoutInvite,
    renewBrowser,
    disconnect,
    applyAppUpdate,
  };
}
