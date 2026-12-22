import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type ComponentPropsWithoutRef,
  type DragEvent,
  type FormEvent,
} from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  Flag,
  Inbox,
  LayoutGrid,
  ListChecks,
  LoaderCircle,
  Menu,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  TrendingUp,
  Volume2,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import {
  api,
  API_BASE,
  ApiError,
  clearInferenceSessionToken,
  synthesizeSpeech,
  transcribeSpeech,
  type Activity,
  type Conversation,
  type ConversationDraftIds,
  type Memory,
  type Message,
  type ProtocolAction,
  type Run,
  type Status,
} from './api';
import MemoryPanel from './MemoryPanel';
import { isActiveMemory, resolveMemorySet } from '@briand/shared/memory';
import { browserData, browserProtocols } from './enbox-client';
import { DEFAULT_WALLET_URL } from './wallet-config';
import {
  clearPendingRecordWorkflow,
  loadPendingRecordWorkflow,
  savePendingRecordWorkflow,
  toResumedProtocolAction,
} from './record-workflow';
import { confirmPreparedConnectorDraft, gatewayApi } from './approval-service';
import { executeCleanForget, previewCleanForget } from './purge-service';
import type { PurgePreviewPlan } from '@briand/shared/purge-plan';
import { fetchRemoteInboxSnapshot, type PreparedConnectorModuleDraft } from './inbox-service';
import { serviceWorkerUpdates } from './browser-startup';
import { runBackgroundAssistant } from './background-assistant';
import {
  backgroundApi,
  browserBackground,
  describeBackgroundStage,
  steerJob,
  useBackgroundConnection,
} from './background-client';
import { useBackgroundJobs } from './use-background-jobs';
import { watchChanges } from './change-stream';
import {
  isTerminalJob,
  type BackgroundJob,
  type JobProgressStep,
  type JobSteeringNote,
} from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { BriandMark, BriandWordmark } from './BriandMark';
import { AppBuildCard, CollectionApp, messageAppJobs } from './ContextApp';
import AppCreator, { draftFromApp, type AppDraft } from './AppCreator';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { ReviewRequest, reviewRequests, useReviews } from './ReviewRequest';
import TurnPlanCard, { jobPlanPreview } from './TurnPlanCard';
import { consumePendingShare, extractUrlShareParams, formatSharedDraftText } from './share-target';
import { InlineSaveReceipt } from './InlineSaveReceipt';
import { clearOwnerWorkspaceStores } from './workspace-stores';
import { turnStep } from './job-progress';
import { JobAccessPrompt, waitsForWallet } from './JobAccessCard';
import { ModuleProposalCard } from './ModuleProposalCard';
import { jobModuleProposal } from '@briand/shared/module-proposal';
import { cancelJob } from './job-access';
import { setStarterHandoffToken, withApprovalReason } from './wallet-approval';
import { LocalSearchPanel } from './LocalSearchPanel';
import { LocalMemoryIndex, type IndexHit } from './memory-index';
import { attachBrowserIndexUpdates, refreshBrowserIndex, restrictBrowserIndex } from './index-data';
import { findDirectoryBundle } from './browser-protocols';
import {
  browserProfile,
  hasSeenProfileOnboarding,
  markProfileOnboardingSeen,
  type UserProfile,
} from './profile-service';
import AttachmentComposer, {
  AttachmentPicker,
  applyAttachmentProgress,
  type DraftAttachment,
} from './AttachmentComposer';
import { useVoiceDictation, VoiceDictationBar, VoiceDictationButton, VoiceDictationNotice } from './VoiceDictation';
import { VoiceModeButton, VoiceModeOverlay, type VoiceTurnCallbacks } from './VoiceModeOverlay';
import {
  getStoredVoiceId,
  primeSpeechAudio,
  setStoredVoiceId,
  SpeechPlayer,
  splitSpeechChunks,
  subscribeVoicePreference,
  type SpeechPlayerState,
} from './voice-speech';
import { isVoiceCaptureSupported, type CapturedVoiceAudio } from './voice-capture';
import MessageAttachments from './MessageAttachments';
import { browserAttachments } from './attachment-store';
import { ATTACHMENT_PROTOCOL_URI } from '@briand/shared/attachment-protocol';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { sanitizeAttachmentRefs, validateAttachmentBatch, type AttachmentRef } from '@briand/shared/attachments';
import { browserConversationCrdt } from './conversation-crdt';
import {
  CopyButton,
  EmptyState,
  Modal,
  PanelFallback,
  errorCodeOf,
  errorText,
  isConnectCancelledError,
  isEntitlementErrorCode,
  isRenewalRequiredError,
  isTenantInactiveError,
} from './ui';
import { OnboardingFlow, type OnboardingConnectIntent } from './OnboardingFlow';
import { MessageActions, MessageSources, actionRecords } from './MessageActions';
import ResponseDetails, { type ActiveAppPane } from './ResponseDetails';
import FeedbackDialog from './FeedbackDialog';
import { collectConversationTraces, jobConversationId } from './trace-bundle';
import type {
  AnyTraceRecord,
  AssistantTurnTrace,
  FeedbackFailureContext,
  FeedbackRating,
  FeedbackRecord,
} from '@briand/shared/traces';
import ConversationImport from './ConversationImport';
import {
  Sidebar,
  WorkspaceNavigation,
  initialView,
  primaryView,
  type PrimaryView,
  type WorkspaceView,
} from './Sidebar';
import { stripDsmlMarkup } from '@briand/shared/worker-triggers';
import { setServerAppModelVariants } from './app-ab';
import { ensureInferenceSession, retrySignInNow } from './inference-auth';
import type { AccountOverviewResponse } from '@briand/shared/account-overview';
import type { RedeemEntitlementsResponse } from './api';
import {
  PendingCreditsAmbiguousError,
  PendingCreditsExpiredError,
  createStarterStorageMessageListener,
  getOnboardingMintCredits,
  getOnboardingMintTokens,
  getPendingBriandTokens,
  getPendingInviteCode,
  getSavedMintChangeCredits,
  hasUnboundOnboardingStorageSplit,
  hasUnresolvedOnboardingHandoff,
  planBriandAllocation,
  prepareOnboardingStorageHandoff,
  reconcileAndMigrateOnboardingTokens,
  redeemInviteForBriand,
  retryPendingBriandTokens,
  setPendingInviteCode,
  type BlindToken,
  type InvitePreview,
} from './mint-client';

const ProtocolPanel = lazy(() => import('./ProtocolPanel'));
const PersonalAppsPanel = lazy(() => import('./PersonalAppsPanel'));
const DataDirectoryPanel = lazy(() => import('./DataDirectoryPanel'));
const BackgroundActivityPanel = lazy(() => import('./BackgroundActivityPanel'));
const InboxPanel = lazy(() => import('./InboxPanel'));
const ConnectorPanel = lazy(() => import('./ConnectorPanel'));
const SettingsPage = lazy(() => import('./SettingsPage'));
const ProfileWizard = lazy(() => import('./ProfileWizard'));

const prompts = [
  {
    icon: TrendingUp,
    title: 'Save a watchlist',
    hint: 'Track stocks you care about',
    text: 'Keep track of these stocks for me: ',
  },
  {
    icon: ListChecks,
    title: 'Find a saved task',
    hint: 'Ask about anything you have saved',
    text: 'Which tasks have I saved that still need my attention?',
  },
  {
    icon: LayoutGrid,
    title: 'Build a personal app',
    hint: 'Turn your data into a tool',
    text: 'Build me an app that uses my saved tasks to help me decide what to work on today.',
  },
];

/** GitHub-flavored markdown: tables, task lists and strikethrough in replies. */
const markdownPlugins = [remarkGfm];
const markdownComponents = {
  table: ({ children, ...props }: ComponentPropsWithoutRef<'table'>) => (
    <div className="table-scroll">
      <table {...props}>{children}</table>
    </div>
  ),
};

export default function App() {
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
  const [protocolUpdateBlocked, setProtocolUpdateBlocked] = useState(false);
  const [serverStatus, setServerStatus] = useState<Status | null>(null);
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);
  const refreshStatus = useCallback(async () => {
    const s = await api<Status>('/status');
    setServerAppModelVariants(s.appModelVariants ?? []);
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
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [feedbacks, setFeedbacks] = useState<Array<FeedbackRecord & { id?: string }>>([]);
  const [feedbackModal, setFeedbackModal] = useState<{
    rating: FeedbackRating;
    targetMessageId?: string;
    targetTraceId?: string;
    failure?: FeedbackFailureContext;
    conversation?: Conversation;
    messages?: Message[];
  } | null>(null);
  const [draft, setDraft] = useState('');
  const [draftAttachments, setDraftAttachments] = useState<DraftAttachment[]>([]);
  const [attachmentsAllowed, setAttachmentsAllowed] = useState(false);
  const [enablingAttachments, setEnablingAttachments] = useState(false);
  const [removingAttachment, setRemovingAttachment] = useState<string | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [shareBanner, setShareBanner] = useState<string>('');
  const [focusedTraceId, setFocusedTraceId] = useState<string | undefined>(undefined);
  const [steerBusy, setSteerBusy] = useState(false);
  const [turnSteerings, setTurnSteerings] = useState<JobSteeringNote[]>([]);
  const draftFromDictationRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [loadingChat, setLoadingChat] = useState(false);
  const [loadingData, setLoadingData] = useState(false);
  const [dataLoadedOwner, setDataLoadedOwner] = useState<string | null>(null);
  const dataSyncedForOwner = Boolean(browser.did && dataLoadedOwner === browser.did && !loadingData);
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
  const [profileSyncCurrent, setProfileSyncCurrent] = useState(false);
  const [profileAvatarUrl, setProfileAvatarUrl] = useState<string | undefined>(undefined);
  const [profileHeroUrl, setProfileHeroUrl] = useState<string | undefined>(undefined);
  const [profileWizardMode, setProfileWizardMode] = useState<'onboarding' | 'edit' | null>(null);
  const [disconnectWarning, setDisconnectWarning] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [pendingInviteCode, setPendingInviteState] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const url = new URL(window.location.href);
    const code = url.searchParams.get('invite')?.trim();
    if (code) {
      setPendingInviteCode(code);
      url.searchParams.delete('invite');
      window.history.replaceState(null, '', url);
      return code;
    }
    return getPendingInviteCode();
  });
  const [pendingInvitePreview, setPendingInvitePreview] = useState<InvitePreview | null>(null);
  const [onboardingCreditsReady, setOnboardingCreditsReady] = useState<number>(() => getOnboardingMintCredits());
  const [storageAlreadySplit, setStorageAlreadySplit] = useState<boolean>(() => hasUnboundOnboardingStorageSplit());
  const [preparingStorage, setPreparingStorage] = useState(false);
  const [applyingInvite, setApplyingInvite] = useState(false);
  const [inviteAppliedNote, setInviteAppliedNote] = useState('');
  const [inviteApplyError, setInviteApplyError] = useState('');
  const pendingInviteCodeRef = useRef(pendingInviteCode);
  pendingInviteCodeRef.current = pendingInviteCode;
  const pendingInvitePreviewRef = useRef(pendingInvitePreview);
  pendingInvitePreviewRef.current = pendingInvitePreview;
  const applyingInvitePromiseRef = useRef<{ did: string; promise: Promise<boolean> } | null>(null);
  const connectionAttemptRef = useRef<{ id: number; did?: string; promise: Promise<void> } | null>(null);
  const connectedSetupRef = useRef<{ did: string; promise: Promise<void> } | null>(null);
  const sessionFenceRef = useRef(0);

  useEffect(() => {
    if (dataConnected && browser.phase !== 'connecting') return;
    return createStarterStorageMessageListener({
      getInviteCode: () => pendingInviteCodeRef.current,
      getInviteCredits: () => pendingInvitePreviewRef.current?.credits ?? null,
      onInviteClaimed: result => {
        setPendingInviteCode(null);
        setPendingInviteState(null);
        setPendingInvitePreview(null);
        setOnboardingCreditsReady(result.remainingCredits);
        setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
      },
    });
  }, [dataConnected, browser.phase]);

  const hasSpendableSavedMintChange = (ownerDid: string): boolean =>
    planBriandAllocation(getSavedMintChangeCredits(ownerDid), 'starter').creditsUsed > 0;

  const applyOnboardingInvite = useCallback(async (ownerDid: string): Promise<boolean> => {
    if (!ownerDid) return true;
    if (applyingInvitePromiseRef.current?.did === ownerDid) {
      return applyingInvitePromiseRef.current.promise;
    }

    const fence = sessionFenceRef.current;
    const isStale = () => sessionFenceRef.current !== fence || browserData.getSnapshot().did !== ownerDid;

    let task!: Promise<boolean>;
    task = (async (): Promise<boolean> => {
      try {
        const { migratedCount, reclaim } = await reconcileAndMigrateOnboardingTokens({ ownerDid }).catch(() => ({
          migratedCount: 0,
          reclaim: {
            found: false,
            reclaimed: false,
            claimed: false,
            unresolved: hasUnresolvedOnboardingHandoff(undefined, ownerDid),
            ownerMismatch: false,
            restoredCredits: 0,
          },
        }));
        if (isStale()) return false;

        const ownUnresolvedHandoff = Boolean(reclaim.unresolved && !reclaim.ownerMismatch);
        const code = pendingInviteCodeRef.current?.trim() || undefined;
        const pendingBriand = getPendingBriandTokens(ownerDid).length;
        const hasSavedChange = hasSpendableSavedMintChange(ownerDid);
        if (migratedCount === 0 && !code && pendingBriand === 0 && !hasSavedChange) {
          setOnboardingCreditsReady(getOnboardingMintCredits());
          setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
          if (ownUnresolvedHandoff) {
            setInviteApplyError(
              'Your cloud storage credit handoff could not be confirmed yet. Retry when your connection is back so unused storage credits are not lost.',
            );
            return false;
          }
          setInviteApplyError('');
          return true;
        }

        setApplyingInvite(true);
        setInviteApplyError('');
        const redeemOnGateway = async (blindTokens: readonly BlindToken[]) => {
          const enbox = await browserData.localAccess(ownerDid);
          retrySignInNow();
          await ensureInferenceSession(enbox);
          return api<RedeemEntitlementsResponse>('/entitlements/redeem', {
            method: 'POST',
            body: JSON.stringify({ blindTokens }),
          });
        };

        const retried = await retryPendingBriandTokens({ ownerDid, redeemOnGateway });
        if (isStale()) return false;

        // If pending Briand credits just finished applying and there is no separate invite code
        // or spendable saved change left, return immediately without contacting Mint config.
        const stillHasWork = Boolean(code) || hasSpendableSavedMintChange(ownerDid);
        if (!stillHasWork) {
          setPendingInviteCode(null);
          setPendingInviteState(null);
          setPendingInvitePreview(null);
          setOnboardingCreditsReady(getOnboardingMintCredits());
          if (retried) {
            const parts: string[] = [];
            const days = retried.redeemed?.addedVmDays ?? 0;
            const llmUsd = (retried.redeemed?.addedLlmMicros ?? 0) / 1_000_000;
            if (days > 0) parts.push(`${days}-day Workspace Pass`);
            if (llmUsd > 0) parts.push(`$${llmUsd.toFixed(2)} AI credits`);
            setInviteAppliedNote(
              parts.length > 0
                ? `Starter pack active — ${parts.join(' + ')} applied.`
                : 'Starter pack credits applied.',
            );
          }
          if (ownUnresolvedHandoff) {
            setInviteApplyError(
              'Your cloud storage credit handoff could not be confirmed yet. Retry when your connection is back so unused storage credits are not lost.',
            );
            return false;
          }
          return true;
        }

        let vmSeatActive = Boolean(retried?.status?.vmSeatActive);
        if (!retried) {
          try {
            const enbox = await browserData.localAccess(ownerDid);
            retrySignInNow();
            await ensureInferenceSession(enbox);
            const overview = await api<AccountOverviewResponse>('/account/overview');
            vmSeatActive = Boolean(overview.entitlements?.vmSeatActive);
          } catch {
            vmSeatActive = false;
          }
        }
        if (isStale()) return false;

        const mode = vmSeatActive ? 'llm_only' : 'starter';
        const result = await redeemInviteForBriand({
          ownerDid,
          inviteCode: code,
          mode,
          redeemOnGateway,
        });
        if (isStale()) return false;

        if (result.pendingExisting) {
          setInviteApplyError(
            'A previous credit batch is still waiting to finish applying. Retry applying your credits before redeeming another invite.',
          );
          return false;
        }

        setPendingInviteCode(null);
        setPendingInviteState(null);
        setPendingInvitePreview(null);
        setOnboardingCreditsReady(getOnboardingMintCredits());

        if (result.applied || retried) {
          const parts: string[] = [];
          const days = result.vmDaysAdded || (retried?.redeemed?.addedVmDays ?? 0);
          const llmUsd = result.llmUsdAdded || (retried?.redeemed?.addedLlmMicros ?? 0) / 1_000_000;
          if (days > 0) parts.push(`${days}-day Workspace Pass`);
          if (llmUsd > 0) parts.push(`$${llmUsd.toFixed(2)} AI credits`);
          setInviteAppliedNote(
            parts.length > 0 ? `Starter pack active — ${parts.join(' + ')} applied.` : 'Starter pack credits applied.',
          );
        }
        if (ownUnresolvedHandoff) {
          setInviteApplyError(
            'Your Briand credits were applied, but your cloud storage credit handoff could not be confirmed yet. Retry when online so unused storage credits are not lost.',
          );
          return false;
        }
        return true;
      } catch (err) {
        if (!isStale()) {
          setInviteApplyError(
            err instanceof PendingCreditsAmbiguousError || err instanceof PendingCreditsExpiredError
              ? err.message
              : errorText(err),
          );
        }
        return false;
      } finally {
        if (applyingInvitePromiseRef.current?.promise === task) {
          applyingInvitePromiseRef.current = null;
        }
        if (!isStale()) {
          setApplyingInvite(false);
          setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
        }
      }
    })();

    applyingInvitePromiseRef.current = { did: ownerDid, promise: task };
    return task;
  }, []);

  const ensureConnectedSetup = useCallback(
    (ownerDid: string): Promise<void> => {
      if (!ownerDid) return Promise.resolve();
      if (connectedSetupRef.current?.did === ownerDid) {
        return connectedSetupRef.current.promise;
      }
      const fence = sessionFenceRef.current;
      let task!: Promise<void>;
      task = (async () => {
        try {
          const ok = await applyOnboardingInvite(ownerDid);
          if (!ok || sessionFenceRef.current !== fence || browserData.getSnapshot().did !== ownerDid) return;
          retrySignInNow();
          await browserBackground.ensureReady();
        } catch {
          /* Background workspace error state is already surfaced via browserBackground snapshot. */
        } finally {
          if (connectedSetupRef.current?.promise === task) {
            connectedSetupRef.current = null;
          }
        }
      })();
      connectedSetupRef.current = { did: ownerDid, promise: task };
      return task;
    },
    [applyOnboardingInvite],
  );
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
  const [activities, setActivities] = useState<Activity[]>([]);
  const [sidebar, setSidebar] = useState(false);
  const sidebarClose = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!sidebar) return;
    sidebarClose.current?.focus();
    const viewport = window.matchMedia('(max-width: 760px)');
    const resized = () => {
      if (!viewport.matches) setSidebar(false);
    };
    viewport.addEventListener('change', resized);
    return () => viewport.removeEventListener('change', resized);
  }, [sidebar]);

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [activeAppPane, setActiveAppPane] = useState<ActiveAppPane | undefined>(undefined);
  const [editingAppPane, setEditingAppPane] = useState<{ app: PersonalApp; buildJobId?: string } | undefined>(
    undefined,
  );
  const [importing, setImporting] = useState(false);
  function closeSidebar() {
    setSidebar(false);
    menuButton.current?.focus();
  }
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>(initialView);
  const activeView = primaryView(workspaceView);
  const dataOpen = activeView === 'data';
  const appsOpen = activeView === 'apps';
  const inboxOpen = activeView === 'activity';
  const parseUrlLocators = () => {
    const params = new URLSearchParams(window.location.search);
    const view = initialView();
    return {
      view,
      jobId: view === 'activity' ? params.get('job')?.trim() || undefined : undefined,
      receiptId: view === 'activity' ? params.get('receipt')?.trim() || undefined : undefined,
      memoryId: view === 'memory' ? params.get('memory')?.trim() || undefined : undefined,
      reviewId: view === 'memory' ? params.get('review')?.trim() || undefined : undefined,
      moduleUri: view === 'data' ? params.get('module')?.trim() || undefined : undefined,
      recordId: view === 'data' ? params.get('record')?.trim() || undefined : undefined,
      recordPath: view === 'data' ? params.get('path')?.trim() || undefined : undefined,
      recordParent: view === 'data' ? params.get('parent')?.trim() || undefined : undefined,
      conversationId: view === 'chat' ? params.get('conversation')?.trim() || undefined : undefined,
      messageId: view === 'chat' ? params.get('message')?.trim() || undefined : undefined,
    };
  };
  const initialLocators = useRef(parseUrlLocators()).current;
  const [focusedJobId, setFocusedJobId] = useState<string | undefined>(initialLocators.jobId);
  const [focusedReceiptId, setFocusedReceiptId] = useState<string | undefined>(initialLocators.receiptId);
  const [focusedMemoryId, setFocusedMemoryId] = useState<string | undefined>(initialLocators.memoryId);
  const [focusedReviewId, setFocusedReviewId] = useState<string | undefined>(initialLocators.reviewId);
  const [focusedModuleUri, setFocusedModuleUri] = useState<string | undefined>(initialLocators.moduleUri);
  const [focusedRecordId, setFocusedRecordId] = useState<string | undefined>(initialLocators.recordId);
  const [focusedRecordPath, setFocusedRecordPath] = useState<string | undefined>(initialLocators.recordPath);
  const [focusedRecordParent, setFocusedRecordParent] = useState<string | undefined>(initialLocators.recordParent);
  const [focusedMessageId, setFocusedMessageId] = useState<string | undefined>(initialLocators.messageId);
  const [pendingConversationId, setPendingConversationId] = useState<string | undefined>(
    initialLocators.conversationId,
  );
  const suppressHistoryRef = useRef(false);
  const prevWorkspaceViewRef = useRef<WorkspaceView>(workspaceView);

  const pushOrReplaceUrl = useCallback((url: URL, mode: 'push' | 'replace' = 'push') => {
    if (url.href === window.location.href) return;
    if (mode === 'push' && !suppressHistoryRef.current) {
      window.history.pushState(null, '', url);
    } else {
      window.history.replaceState(null, '', url);
    }
  }, []);

  useEffect(() => {
    const prev = prevWorkspaceViewRef.current;
    prevWorkspaceViewRef.current = workspaceView;
    if (suppressHistoryRef.current) return;
    const url = new URL(window.location.href);
    const target = url.searchParams.get('view');
    if (workspaceView === target || (!target && workspaceView === 'chat')) return;
    // Clear incompatible selection locators when switching views.
    url.searchParams.delete('app');
    url.searchParams.delete('version');
    if (workspaceView !== 'chat') {
      url.searchParams.delete('conversation');
      url.searchParams.delete('message');
      setFocusedMessageId(undefined);
      setPendingConversationId(undefined);
    }
    if (workspaceView !== 'activity') {
      url.searchParams.delete('job');
      url.searchParams.delete('receipt');
      setFocusedJobId(undefined);
      setFocusedReceiptId(undefined);
    }
    if (workspaceView !== 'memory') {
      url.searchParams.delete('memory');
      url.searchParams.delete('review');
      setFocusedMemoryId(undefined);
      setFocusedReviewId(undefined);
    }
    if (workspaceView !== 'data') {
      url.searchParams.delete('module');
      url.searchParams.delete('record');
      url.searchParams.delete('path');
      url.searchParams.delete('parent');
      setFocusedModuleUri(undefined);
      setFocusedRecordId(undefined);
      setFocusedRecordPath(undefined);
      setFocusedRecordParent(undefined);
    }
    if (workspaceView === 'chat') url.searchParams.delete('view');
    else url.searchParams.set('view', workspaceView);
    pushOrReplaceUrl(url, prev !== workspaceView ? 'push' : 'replace');
  }, [workspaceView, pushOrReplaceUrl]);

  function openActivity(jobId?: string) {
    stopReadAloudRef.current();
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'activity');
    for (const k of [
      'module',
      'record',
      'path',
      'parent',
      'memory',
      'review',
      'conversation',
      'message',
      'app',
      'version',
    ]) {
      url.searchParams.delete(k);
    }
    if (jobId) url.searchParams.set('job', jobId);
    else url.searchParams.delete('job');
    url.searchParams.delete('receipt');
    pushOrReplaceUrl(url, 'push');
    setFocusedJobId(jobId);
    setFocusedReceiptId(undefined);
    setFocusedMemoryId(undefined);
    setFocusedReviewId(undefined);
    setFocusedModuleUri(undefined);
    setFocusedRecordId(undefined);
    setFocusedRecordPath(undefined);
    setFocusedRecordParent(undefined);
    setFocusedMessageId(undefined);
    setPendingConversationId(undefined);
    setDetailsOpen(false);
    setActiveAppPane(undefined);
    setWorkspaceView('activity');
    setSidebar(false);
  }
  function navigate(view: PrimaryView) {
    if (view === 'activity') {
      openActivity();
      return;
    }
    if (view !== 'chat') stopReadAloudRef.current();
    setDetailsOpen(false);
    setActiveAppPane(undefined);
    setSidebar(false);
    setWorkspaceView(view);
  }
  // Cmd/Ctrl+K opens search from anywhere.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
        event.preventDefault();
        navigateRef.current('search');
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  function openSavedModule(module: string) {
    stopReadAloudRef.current();
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'data');
    url.searchParams.set('module', module);
    for (const k of ['job', 'memory', 'review', 'conversation', 'message', 'record', 'path', 'parent']) {
      url.searchParams.delete(k);
    }
    pushOrReplaceUrl(url, 'push');
    setFocusedModuleUri(module);
    setFocusedRecordId(undefined);
    setFocusedRecordPath(undefined);
    setFocusedRecordParent(undefined);
    setDataEditorModule(undefined);
    setProtocolAction(null);
    setDetailsOpen(false);
    setWorkspaceView('data');
    setSidebar(false);
  }
  // A wallet approval for one more collection passes through "connecting" with the same identity. The work
  // on screen stays as it is meanwhile: dropping it would unmount the card that asked for the approval.
  const backgroundWork = useBackgroundJobs(browser.did, dataConnected);
  const pendingReviews = useReviews(browser.did, dataConnected);

  // Auto-refresh the open live app split pane when a newer rebuild or publish completes for that app.
  useEffect(() => {
    if (!activeAppPane) return;
    const openedAt = activeAppPane.openedAt || '';
    const latestBuild = backgroundWork.jobs
      .filter(job => {
        if (job.kind !== 'apps.build' || job.status !== 'succeeded' || !isRecord(job.result)) return false;
        const appObj = isRecord(job.result.app) ? job.result.app : undefined;
        if (appObj?.appId !== activeAppPane.appId || typeof job.result.versionId !== 'string') return false;
        const finishedAt = job.updatedAt || job.createdAt || '';
        return Boolean(openedAt && finishedAt > openedAt);
      })
      .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt))[0];
    const latestPublish = backgroundWork.jobs
      .filter(job => {
        if (job.kind !== 'apps.publish' || job.status !== 'succeeded' || !isRecord(job.result)) return false;
        const appObj = isRecord(job.result.app) ? job.result.app : undefined;
        const pub = isRecord(job.result.publication) ? job.result.publication : undefined;
        const matchesApp = appObj?.appId === activeAppPane.appId || pub?.appId === activeAppPane.appId;
        const url =
          typeof appObj?.publishedUrl === 'string' ? appObj.publishedUrl : typeof pub?.url === 'string' ? pub.url : '';
        return matchesApp && url.startsWith('https://');
      })
      .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt))[0];

    const buildRes = latestBuild && isRecord(latestBuild.result) ? latestBuild.result : undefined;
    const nextVersionId = typeof buildRes?.versionId === 'string' ? buildRes.versionId : activeAppPane.versionId;
    const buildApp =
      buildRes && isRecord(buildRes.app) && isRecord(buildRes.app.manifest)
        ? (buildRes.app as unknown as PersonalApp)
        : activeAppPane.editableApp;
    const pubApp =
      latestPublish && isRecord(latestPublish.result) && isRecord(latestPublish.result.app)
        ? latestPublish.result.app
        : undefined;
    const pubRes =
      latestPublish && isRecord(latestPublish.result) && isRecord(latestPublish.result.publication)
        ? latestPublish.result.publication
        : undefined;
    const nextPublishedUrl =
      typeof pubApp?.publishedUrl === 'string'
        ? pubApp.publishedUrl
        : typeof pubRes?.url === 'string'
          ? pubRes.url
          : activeAppPane.publishedUrl;
    const nextPublishedVersion =
      typeof pubApp?.publishedVersion === 'string'
        ? pubApp.publishedVersion
        : typeof pubRes?.versionId === 'string'
          ? pubRes.versionId
          : activeAppPane.publishedVersion;

    if (
      nextVersionId !== activeAppPane.versionId ||
      nextPublishedUrl !== activeAppPane.publishedUrl ||
      nextPublishedVersion !== activeAppPane.publishedVersion
    ) {
      setActiveAppPane(prev =>
        prev && prev.appId === activeAppPane.appId
          ? {
              ...prev,
              versionId: nextVersionId,
              publishedUrl: nextPublishedUrl,
              publishedVersion: nextPublishedVersion,
              editableApp: buildApp ?? prev.editableApp,
              ...(latestBuild
                ? {
                    buildJobId: latestBuild.id,
                    openedAt: latestBuild.updatedAt || latestBuild.createdAt || prev.openedAt,
                  }
                : {}),
            }
          : prev,
      );
    }
  }, [backgroundWork.jobs, activeAppPane]);
  const conversationTurns = backgroundWork.jobs.filter(
    job => job.kind === 'assistant.turn' && !!selected && job.progress?.conversation?.id === selected,
  );
  const conversationWaits = conversationTurns.filter(
    job => job.status === 'waiting_permission' || job.status === 'waiting_review',
  );
  const conversationWaitReviewJobIds = new Set(conversationWaits.map(job => job.id));
  const passiveConversationReviews = !selected
    ? []
    : reviewRequests(
        pendingReviews.reviews.filter(
          review =>
            review.candidate.evidence?.conversationId === selected && !conversationWaitReviewJobIds.has(review.jobId),
        ),
      );
  // A turn that waited on the owner and is running again is not followed by a send, so the chat shows it
  // from the job itself: at work while it runs, and its reply the moment it finishes. The wallet's copy of
  // the conversation can arrive later; until it does the reply would otherwise be missing.
  const conversationWork = conversationTurns.filter(job => job.status === 'queued' || job.status === 'running');
  const [dismissedFailedJobIds, setDismissedFailedJobIds] = useState<string[]>([]);
  const [failedTurn, setFailedTurn] = useState<{
    text: string;
    messageId?: string;
    logicalId?: string;
    jobId?: string;
    createdAt: string;
    conversationId: string | null;
    reason: 'stopped' | 'failed';
    error?: string;
    errorCode?: string;
    attachments?: Message['attachments'];
  } | null>(null);
  const [pendingAppIdea, setPendingAppIdea] = useState<{ messageId: string; draft: AppDraft } | null>(null);
  const has = (list: Message[], id: unknown, logicalId?: unknown) =>
    list.some(message => message.id === id || (!!logicalId && message.logicalId === logicalId));
  const finishedReplies = conversationTurns.flatMap(job => {
    const result = job.status === 'succeeded' && isRecord(job.result) ? job.result : undefined;
    const reply = isRecord(result?.assistantMessage) ? (result.assistantMessage as unknown as Message) : undefined;
    const asked = isRecord(result?.userMessage) ? (result.userMessage as unknown as Message) : undefined;
    if (
      !reply ||
      typeof reply.id !== 'string' ||
      typeof reply.content !== 'string' ||
      has(messages, reply.id, reply.logicalId)
    )
      return [];
    // Only next to the message it answers, so a finished turn never resurfaces in a chat that no longer shows it.
    return has(messages, asked?.id, `${job.id}-user`) || has(messages, `pending-${job.id}`) ? [reply] : [];
  });
  const baseShown = finishedReplies.length ? [...messages, ...finishedReplies] : messages;
  const pendingTurnUsers = conversationTurns.flatMap(job => {
    if (
      !['queued', 'running', 'waiting_permission', 'waiting_review', 'failed', 'waiting_configuration'].includes(
        job.status,
      )
    )
      return [];
    if (dismissedFailedJobIds.includes(job.id)) return [];
    const userMessage = job.progress?.userMessage;
    if (!isRecord(userMessage) || typeof userMessage.id !== 'string' || typeof userMessage.content !== 'string')
      return [];
    if (has(baseShown, userMessage.id, userMessage.logicalId)) return [];
    return [
      {
        ...(userMessage as unknown as Message),
        id: userMessage.id,
        logicalId: typeof userMessage.logicalId === 'string' ? userMessage.logicalId : `${job.id}-user`,
        conversationId: selected ?? undefined,
        role: 'user' as const,
        content: userMessage.content,
        createdAt: typeof userMessage.createdAt === 'string' ? userMessage.createdAt : job.createdAt,
      },
    ];
  });
  const withPendingUsers = pendingTurnUsers.length ? [...baseShown, ...pendingTurnUsers] : baseShown;
  const shownMessages =
    !busy &&
    failedTurn &&
    failedTurn.conversationId === (selected ?? null) &&
    !has(withPendingUsers, failedTurn.messageId, failedTurn.logicalId)
      ? [
          ...withPendingUsers,
          {
            id: failedTurn.messageId ?? `failed-${failedTurn.logicalId ?? failedTurn.createdAt}`,
            ...(failedTurn.logicalId ? { logicalId: failedTurn.logicalId } : {}),
            ...(selected ? { conversationId: selected } : {}),
            role: 'user' as const,
            content: failedTurn.text,
            createdAt: failedTurn.createdAt,
            ...(failedTurn.attachments?.length ? { attachments: failedTurn.attachments } : {}),
          },
        ]
      : withPendingUsers;
  // What the user last asked in this chat: the "why" on a wallet approval the turn needs.
  const lastAsked = [...messages]
    .reverse()
    .find(message => message.role === 'user')
    ?.content.trim();
  const [remoteInboxCounts, setRemoteInboxCounts] = useState<{
    remoteTotal: number;
    connectorMemoryIds: string[];
  }>({ remoteTotal: 0, connectorMemoryIds: [] });
  const [linkedDraft, setLinkedDraft] = useState<PreparedConnectorModuleDraft>();
  const [mcpApprovalOpen, setMcpApprovalOpen] = useState<boolean>(
    () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('approveDraft'),
  );
  const [mcpApproving, setMcpApproving] = useState(false);
  const [savedDraftModule, setSavedDraftModule] = useState<string>();
  const [mcpApprovalError, setMcpApprovalError] = useState('');
  const [approvingModuleActionId, setApprovingModuleActionId] = useState<string | null>(null);
  const [approvedModuleActionIds, setApprovedModuleActionIds] = useState<Record<string, boolean>>({});
  const [protocolRevision, setProtocolRevision] = useState(0);
  const [protocolAction, setProtocolAction] = useState<ProtocolAction | null>(null);
  const [dataEditorModule, setDataEditorModule] = useState<string>();
  const [editingMemory, setEditingMemory] = useState<Memory | null>(null);
  const [editText, setEditText] = useState('');
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [purgePreview, setPurgePreview] = useState<{
    memory?: Memory;
    plan: PurgePreviewPlan;
  } | null>(null);
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deletingError, setDeletingError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const controller = useRef<AbortController | null>(null);
  const activeJobId = useRef<string | null>(null);
  const userStopped = useRef(false);
  const [stopping, setStopping] = useState(false);
  const [turnStatus, setTurnStatus] = useState('Thinking');
  const [turnSteps, setTurnSteps] = useState<JobProgressStep[]>([]);
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const outgoingDraft = useRef<
    | {
        owner: string;
        conversationId: string | null;
        signature: string;
        ids: ConversationDraftIds;
      }
    | undefined
  >(undefined);
  const messageEnd = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const composerSelectionRef = useRef<{ start: number; end: number; baseDraft: string } | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const sendRef = useRef<typeof send | null>(null);
  sendRef.current = send;
  const composeDictatedDraft = (
    saved: { start: number; end: number; baseDraft: string } | null,
    spokenText: string,
  ) => {
    const base = saved?.baseDraft ?? draftRef.current;
    const start = Math.max(0, Math.min(base.length, saved?.start ?? base.length));
    const end = Math.max(start, Math.min(base.length, saved?.end ?? start));
    const before = base.slice(0, start);
    const after = base.slice(end);
    const leadingSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    const trailingSpace = after.length > 0 && !/^\s/.test(after) ? ' ' : '';
    const combined = `${before}${leadingSpace}${spokenText}${trailingSpace}${after}`.slice(0, 24_000);
    const caret = Math.min(combined.length, before.length + leadingSpace.length + spokenText.length);
    return { combined, caret };
  };
  const handleVoiceBeforeStart = useCallback(() => {
    stopReadAloudRef.current();
    const el = composer.current;
    const currentText = draftRef.current;
    if (!el) {
      composerSelectionRef.current = { start: currentText.length, end: currentText.length, baseDraft: currentText };
      return;
    }
    const isFocused = document.activeElement === el;
    const start = el.selectionStart ?? currentText.length;
    const end = el.selectionEnd ?? currentText.length;
    if (!isFocused && start === 0 && end === 0 && currentText.length > 0) {
      composerSelectionRef.current = { start: currentText.length, end: currentText.length, baseDraft: currentText };
    } else {
      composerSelectionRef.current = { start, end, baseDraft: currentText };
    }
  }, []);
  const handleVoiceTranscribe = useCallback(
    async (audio: CapturedVoiceAudio, signal: AbortSignal, options?: { replace?: boolean }) => {
      const owner = browserData.getSnapshot().did;
      if (!owner) throw new Error('Connect your wallet before using voice dictation.');
      const enbox = await browserData.localAccess(owner);
      retrySignInNow();
      await ensureInferenceSession(enbox);
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      try {
        const result = await transcribeSpeech({ audio: audio.audio, format: audio.format }, signal, options);
        return result.text;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && !signal.aborted) {
          clearInferenceSessionToken();
          retrySignInNow();
          await ensureInferenceSession(enbox);
          if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
          const result = await transcribeSpeech({ audio: audio.audio, format: audio.format }, signal, options);
          return result.text;
        }
        throw err;
      }
    },
    [],
  );
  const handleVoicePartialTranscript = useCallback((partialText: string) => {
    const { combined } = composeDictatedDraft(composerSelectionRef.current, partialText);
    setDraft(combined);
  }, []);
  const handleVoiceCancelTranscript = useCallback(() => {
    const saved = composerSelectionRef.current;
    composerSelectionRef.current = null;
    if (saved) setDraft(saved.baseDraft);
  }, []);
  const handleVoiceTranscript = useCallback((spokenText: string) => {
    const saved = composerSelectionRef.current;
    composerSelectionRef.current = null;
    const { combined, caret } = composeDictatedDraft(saved, spokenText);
    draftFromDictationRef.current = true;
    setDraft(combined);
    requestAnimationFrame(() => {
      const el = composer.current;
      if (el && !el.disabled) {
        el.focus();
        try {
          el.setSelectionRange(caret, caret);
        } catch {}
      }
    });
  }, []);
  const handleVoiceAutoSubmit = useCallback((spokenText: string) => {
    const saved = composerSelectionRef.current;
    composerSelectionRef.current = null;
    const { combined } = composeDictatedDraft(saved, spokenText);
    setDraft(combined);
    if (combined.trim()) {
      void sendRef.current?.(undefined, combined, undefined, undefined, { fromDictation: true });
    }
  }, []);
  const voice = useVoiceDictation({
    enabled: dataConnected && status?.speechReady === true,
    disabled: loadingChat || (busy && !!draftAttachments.length),
    onBeforeStart: handleVoiceBeforeStart,
    onTranscribe: handleVoiceTranscribe,
    onPartialTranscript: handleVoicePartialTranscript,
    onTranscript: handleVoiceTranscript,
    onAutoSubmit: handleVoiceAutoSubmit,
    onCancelTranscript: handleVoiceCancelTranscript,
  });
  const voiceCancelRef = useRef(voice.cancel);
  voiceCancelRef.current = voice.cancel;

  const preferredVoiceId = useSyncExternalStore(subscribeVoicePreference, getStoredVoiceId, () => '');
  const activeTtsVoice = useMemo(() => {
    const available = status?.ttsVoices ?? [];
    if (preferredVoiceId && (!available.length || available.some(v => v.id === preferredVoiceId))) {
      return preferredVoiceId;
    }
    return status?.ttsDefaultVoice || available[0]?.id || '';
  }, [preferredVoiceId, status?.ttsDefaultVoice, status?.ttsVoices]);
  const activeTtsVoiceRef = useRef(activeTtsVoice);
  activeTtsVoiceRef.current = activeTtsVoice;
  const [voiceModeOpen, setVoiceModeOpen] = useState(false);
  const voiceModeOpenRef = useRef(voiceModeOpen);
  voiceModeOpenRef.current = voiceModeOpen;
  const [readingMessageId, setReadingMessageId] = useState<string | null>(null);
  const [readingState, setReadingState] = useState<SpeechPlayerState>('idle');
  const readAloudPlayerRef = useRef<SpeechPlayer | null>(null);

  const handleVoiceSynthesize = useCallback(async (spokenText: string, voiceId: string, signal: AbortSignal) => {
    const owner = browserData.getSnapshot().did;
    if (!owner) throw new Error('Connect your wallet before using voice playback.');
    const enbox = await browserData.localAccess(owner);
    retrySignInNow();
    await ensureInferenceSession(enbox);
    if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
    const payload = { text: spokenText, ...(voiceId ? { voice: voiceId } : {}) };
    try {
      return await synthesizeSpeech(payload, signal);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && !signal.aborted) {
        clearInferenceSessionToken();
        retrySignInNow();
        await ensureInferenceSession(enbox);
        if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
        return await synthesizeSpeech(payload, signal);
      }
      throw err;
    }
  }, []);

  const stopReadAloud = useCallback(() => {
    readAloudPlayerRef.current?.stop();
    setReadingMessageId(null);
    setReadingState('idle');
  }, []);

  const stopReadAloudRef = useRef(stopReadAloud);
  stopReadAloudRef.current = stopReadAloud;

  useEffect(() => {
    return () => {
      readAloudPlayerRef.current?.dispose();
      readAloudPlayerRef.current = null;
    };
  }, []);

  // Escape stops Read Aloud when no modal, dictation, or inline editor is open
  useEffect(() => {
    if (readingState === 'idle') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (voiceModeOpenRef.current || voice.phase !== 'idle' || editingMessageId) return;
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      event.preventDefault();
      stopReadAloudRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingMessageId, readingState, voice.phase]);

  const toggleReadAloud = useCallback(
    (messageId: string, content: string) => {
      if (readingMessageId === messageId && readingState !== 'idle') {
        stopReadAloud();
        return;
      }
      const chunks = splitSpeechChunks(content);
      if (!chunks.length) return;
      if (!readAloudPlayerRef.current) {
        readAloudPlayerRef.current = new SpeechPlayer({
          synthesize: (chunk, signal) => handleVoiceSynthesize(chunk, activeTtsVoiceRef.current, signal),
          onStateChange: state => {
            setReadingState(state);
            if (state === 'idle') setReadingMessageId(null);
          },
          onError: err => {
            setReadingMessageId(null);
            setReadingState('idle');
            setError(errorText(err));
          },
        });
      } else {
        readAloudPlayerRef.current.stop();
      }
      readAloudPlayerRef.current.unlock();
      setReadingMessageId(messageId);
      setReadingState('buffering');
      for (const chunk of chunks) readAloudPlayerRef.current.enqueue(chunk);
      readAloudPlayerRef.current.finishQueue();
    },
    [handleVoiceSynthesize, readingMessageId, readingState, stopReadAloud],
  );

  const openVoiceMode = useCallback(() => {
    if (voice.phase !== 'idle') voice.cancel();
    stopReadAloud();
    primeSpeechAudio();
    // Pre-warm workspace readiness while the user speaks their first turn
    void browserBackground.ensureReady().catch(() => {});
    setVoiceModeOpen(true);
  }, [stopReadAloud, voice]);
  // A click anywhere in the chat pane puts the cursor in the composer, unless it hit a
  // control or ended a text selection. Touch devices are skipped: a tap would open the keyboard.
  const focusComposerFromPane = useCallback((event: { target: EventTarget | null }) => {
    const target = event.target instanceof Element ? event.target : null;
    if (
      !target ||
      target.closest(
        'a, button, input, textarea, select, summary, label, iframe, [role="button"], [role="dialog"], [contenteditable="true"]',
      )
    )
      return;
    if (window.getSelection()?.toString() || !window.matchMedia('(pointer: fine)').matches) return;
    if (composer.current && !composer.current.disabled) composer.current.focus({ preventScroll: true });
  }, []);
  const selectionGeneration = useRef(0);
  const dataGeneration = useRef(0);
  const activeOwner = useRef<string | undefined>(undefined);
  const userScrolled = useRef(false);
  const [showScroll, setShowScroll] = useState(false);
  const current = conversations.find(c => c.id === selected);
  const refreshingConversation = useRef(false);
  const conversationView = useRef({
    owner: browser.did,
    selected,
    current,
    busy,
    loadingChat,
    loadingData,
    dataOpen,
    workspaceView,
  });
  conversationView.current = {
    owner: browser.did,
    selected,
    current,
    busy,
    loadingChat,
    loadingData,
    dataOpen,
    workspaceView,
  };
  const needsRenewal = status?.connection === 'expired' || status?.connection === 'revoked';
  const definitionOutdated = status?.connection === 'definition-outdated';
  const tenantInactive = status?.connection === 'tenant-inactive';

  useEffect(() => {
    const blob = userProfile?.avatarBlob;
    if (!blob) {
      setProfileAvatarUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(blob);
    setProfileAvatarUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [userProfile?.avatarBlob]);

  useEffect(() => {
    const blob = userProfile?.heroBlob;
    if (!blob) {
      setProfileHeroUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(blob);
    setProfileHeroUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [userProfile?.heroBlob]);

  useEffect(() => {
    const owner = browser.did;
    if (!owner || !dataConnected || needsRenewal || tenantInactive) {
      if (!owner) {
        setUserProfile(null);
        setProfileWizardMode(null);
      }
      setProfileSyncCurrent(false);
      return;
    }
    return browserProfile.observe(owner, ({ profile, current }) => {
      if (browserData.getSnapshot().did !== owner) return;
      setUserProfile(prev => profile ?? prev);
      setProfileSyncCurrent(current);
    });
  }, [browser.did, dataConnected, needsRenewal, tenantInactive, protocolRevision]);

  useEffect(() => {
    const owner = browser.did;
    if (
      !status?.connected ||
      !owner ||
      needsRenewal ||
      definitionOutdated ||
      tenantInactive ||
      !profileSyncCurrent ||
      !userProfile?.isNewlyCreated ||
      focusedJobId ||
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
    profileSyncCurrent,
    userProfile?.isNewlyCreated,
    focusedJobId,
    applyingInvite,
    inviteApplyError,
    loadingData,
    backgroundConnection.phase,
    backgroundConnection.stage,
    profileWizardMode,
  ]);

  useEffect(() => {
    const owner = browser.did;
    if (!dataConnected || needsRenewal || !owner) return;
    if (
      pendingInviteCodeRef.current?.trim() ||
      getOnboardingMintTokens().length > 0 ||
      hasUnresolvedOnboardingHandoff(undefined, owner) ||
      getPendingBriandTokens(owner).length > 0 ||
      hasSpendableSavedMintChange(owner)
    ) {
      void ensureConnectedSetup(owner);
    }
  }, [dataConnected, needsRenewal, browser.did, ensureConnectedSetup]);

  useEffect(() => {
    return browserData.subscribeGrants(addedModules => {
      if (!addedModules.length) return;
      setProtocolRevision(v => v + 1);
      const owner = browserData.getSnapshot().did;
      const bg = browserBackground.getSnapshot();
      if (owner && bg.owner === owner && bg.phase === 'ready') {
        void browserBackground.sync().catch(() => {});
      }
    });
  }, []);

  useEffect(() => {
    const owner = browser.did;
    if (!dataConnected || needsRenewal || !owner) return;
    const syncGrants = () => {
      if (browserData.getSnapshot().did !== owner) return;
      void browserData.syncRemoteGrants().catch(() => {});
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') syncGrants();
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
  const updateBlocked =
    busy ||
    !!draft.trim() ||
    memoryBusy ||
    !!editingMemory ||
    renaming ||
    !!deleting ||
    deletingBusy ||
    browser.phase === 'connecting' ||
    browser.phase === 'initializing' ||
    loadingChat ||
    loadingData ||
    protocolUpdateBlocked ||
    !!browser.pendingSync ||
    !!draftAttachments.length ||
    enablingAttachments ||
    !!removingAttachment;

  async function applyAppUpdate() {
    try {
      await serviceWorkerUpdates.applyUpdate(async () => {
        if (updateBlocked) throw new Error('Finish or discard your drafts and pending work before updating.');
      });
    } catch (error) {
      setError(errorText(error));
    }
  }

  const updateRemoteInboxCounts = useCallback((next: { remoteTotal: number; connectorMemoryIds: string[] }) => {
    setRemoteInboxCounts(prev =>
      prev.remoteTotal === next.remoteTotal &&
      prev.connectorMemoryIds.length === next.connectorMemoryIds.length &&
      prev.connectorMemoryIds.every((id, idx) => id === next.connectorMemoryIds[idx])
        ? prev
        : next,
    );
  }, []);

  const refreshInboxBadge = useCallback(async () => {
    const snap = browserData.getSnapshot();
    if (!snap.did || snap.phase !== 'connected') {
      updateRemoteInboxCounts({ remoteTotal: 0, connectorMemoryIds: [] });
      setLinkedDraft(undefined);
      return;
    }
    try {
      const remote = await fetchRemoteInboxSnapshot();
      if (browserData.getSnapshot().did !== snap.did) return;
      updateRemoteInboxCounts({
        remoteTotal: remote.workerProposals.length + remote.connectorProposals.length + remote.preparedDrafts.length,
        connectorMemoryIds: remote.connectorProposals.map(item => item.memory.id),
      });
      const draftId = new URLSearchParams(window.location.search).get('approveDraft');
      setLinkedDraft(remote.preparedDrafts.find(draft => draft.draftId === draftId));
    } catch {
      /* Non-fatal badge poll error */
    }
  }, [updateRemoteInboxCounts]);

  // The badge re-reads the connector queue when the Gateway reports a change.
  useEffect(() => {
    if (!dataConnected || !browser.did) return;
    void refreshInboxBadge();
    return watchChanges(browser.did, 'connectors', () => void refreshInboxBadge());
  }, [dataConnected, browser.did, refreshInboxBadge]);

  useEffect(() => {
    const onConversationsUpdated = () => {
      const snap = browserData.getSnapshot();
      if (!snap.did || snap.phase !== 'connected') return;
      void browserData
        .conversations(snap.did)
        .then(list => {
          setConversations(list);
          if (selected) {
            if (!list.some(c => c.id === selected)) {
              void selectConversation(null);
              return;
            }
            return browserData.messages(selected, snap.did).then(msgs => setMessages(msgs));
          }
        })
        .catch(() => {});
    };
    window.addEventListener('enbox:conversations-updated', onConversationsUpdated);
    return () => window.removeEventListener('enbox:conversations-updated', onConversationsUpdated);
  }, [selected]);

  async function resolveLinkedDraft(approve: boolean) {
    const draft = linkedDraft;
    const owner = browserData.getSnapshot().did;
    if (!owner || !draft || mcpApproving) return;
    setMcpApproving(true);
    setMcpApprovalError('');
    try {
      if (approve) {
        await confirmPreparedConnectorDraft(draft);
      } else {
        await gatewayApi(`/connectors/drafts/${encodeURIComponent(draft.draftId)}/verdict`, {
          method: 'POST',
          body: JSON.stringify({ verdict: 'dismissed' }),
        });
      }
      if (browserData.getSnapshot().did !== owner) return;
      if (approve) {
        setProtocolRevision(value => value + 1);
        setSavedDraftModule(findDirectoryBundle(draft.protocol)?.label || draft.protocol);
      } else {
        setMcpApprovalOpen(false);
      }
      setLinkedDraft(undefined);
      const url = new URL(window.location.href);
      url.searchParams.delete('approveDraft');
      window.history.replaceState(null, '', url);
      void refreshInboxBadge();
    } catch (error) {
      if (browserData.getSnapshot().did === owner) setMcpApprovalError(errorText(error));
    } finally {
      setMcpApproving(false);
    }
  }

  const handleInboxPendingCountChange = useCallback(
    (_count: number, remoteCounts?: { remoteTotal: number; connectorMemoryIds: string[] }) => {
      if (remoteCounts) {
        updateRemoteInboxCounts(remoteCounts);
      }
    },
    [updateRemoteInboxCounts],
  );

  /** Suggested memories awaiting a decision. Server-staged suggestions are counted separately. */
  const memoriesToReview = useMemo(() => {
    const serverIds = new Set(remoteInboxCounts.connectorMemoryIds);
    return resolveMemorySet(memories).filter(
      item => isActiveMemory(item) && item.status === 'unreviewed' && !serverIds.has(item.id),
    );
  }, [memories, remoteInboxCounts.connectorMemoryIds]);
  // The badge counts what waits on the owner's decision. Failures and operator setup show in the
  // Inbox and in their chat, but cannot be dismissed, so counting them would never clear.
  const totalPendingInbox = !dataConnected
    ? 0
    : remoteInboxCounts.remoteTotal +
      memoriesToReview.length +
      backgroundWork.jobs.filter(job => job.status === 'waiting_permission' || job.status === 'waiting_review').length;

  const refreshData = useCallback(async () => {
    const snap = browserData.getSnapshot();
    const owner = snap.did;
    if (!owner || snap.connection === 'tenant-inactive') return;
    const generation = ++dataGeneration.current;
    setLoadingData(true);
    try {
      const [c, m] = await Promise.all([browserData.conversations(owner), browserData.memories(owner)]);
      if (browserData.getSnapshot().did === owner && dataGeneration.current === generation) {
        setConversations(c);
        setMemories(m);
        setDataLoadedOwner(owner);
        void refreshInboxBadge();
      }
    } finally {
      if (browserData.getSnapshot().did === owner && dataGeneration.current === generation) setLoadingData(false);
    }
  }, [refreshInboxBadge]);

  const lastCompletedJobs = useRef('');
  useEffect(() => {
    const signature = `${browser.did ?? ''}:${backgroundWork.jobs
      .filter(job => job.status === 'succeeded')
      .map(job => job.id)
      .sort()
      .join(',')}`;
    if (lastCompletedJobs.current === signature) return;
    lastCompletedJobs.current = signature;
    if (!browser.did || !backgroundWork.jobs.some(job => job.status === 'succeeded')) return;
    void refreshData().catch(() => {});
    const owner = browser.did;
    if (selected && !busy)
      void browserData
        .messages(selected, owner)
        .then(records => {
          if (browserData.getSnapshot().did === owner) setMessages(records);
        })
        .catch(() => {});
  }, [backgroundWork.jobs, browser.did, selected, busy, refreshData]);

  const resumePendingWorkflow = useCallback(async (expectedOwner?: string) => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('view') === 'activity' && params.has('job')) return;
    const snap = browserData.getSnapshot();
    const owner = expectedOwner || snap.did;
    if (!owner || snap.phase !== 'connected' || !['active', 'expiring-soon'].includes(snap.connection || '')) return;
    try {
      const wf = await loadPendingRecordWorkflow(browserData, owner);
      if (!wf || browserData.getSnapshot().did !== owner) return;
      const detail = await browserProtocols.describe(wf.protocolId);
      if (!detail.authorized || browserData.getSnapshot().did !== owner) return;
      setDetailsOpen(false);
      setProtocolAction(toResumedProtocolAction(wf));
      setWorkspaceView('data');
    } catch {
      /* Retain pending workflow if describe transiently fails. */
    }
  }, []);

  useEffect(() => {
    void refreshStatus().catch(e => setError(errorText(e)));
    void browserData
      .initialize()
      .then(async s => {
        if (s.phase === 'connected' && s.connection !== 'tenant-inactive') {
          if (s.did) {
            void ensureConnectedSetup(s.did);
          } else {
            void browserBackground.ensureReady().catch(() => {});
          }
          await resumePendingWorkflow(s.did);
        }
        if (s.error) setError(s.error);
      })
      .catch(e => setError(errorText(e)));
    const scrubOnVisibility = () => {
      if (document.visibilityState === 'visible') {
        const owner = browserData.getSnapshot().did;
        if (owner) {
          void loadPendingRecordWorkflow(browserData, owner).catch(() => {});
          void refreshInboxBadge();
        }
      }
    };
    document.addEventListener('visibilitychange', scrubOnVisibility);
    return () => document.removeEventListener('visibilitychange', scrubOnVisibility);
  }, [refreshStatus, refreshData, resumePendingWorkflow, refreshInboxBadge]);

  // Consume incoming PWA Share Target payloads (from Service Worker IndexedDB or URL query params)
  // into the composer as a staged draft with 1-click Quick Capture — never silently sending.
  useEffect(() => {
    const url = new URL(window.location.href);
    const shareId = url.searchParams.get('share');
    const shareRetry = url.searchParams.get('share_retry');
    const urlShare = extractUrlShareParams(url.searchParams);
    if (!shareId && !shareRetry && !urlShare) return;
    for (const key of ['share', 'share_retry', 'share_title', 'share_text', 'share_url', 'title']) {
      url.searchParams.delete(key);
    }
    window.history.replaceState(null, '', url);
    if (shareRetry) {
      setShareBanner('Briand just finished installing offline support — share that item again to open it right here.');
      return;
    }
    if (shareId) {
      void consumePendingShare(shareId)
        .then(payload => {
          if (!payload) return;
          const formatted = formatSharedDraftText(payload);
          if (formatted) setDraft(prev => (prev.trim() ? `${prev.trim()}\n${formatted}` : formatted));
          if (payload.files.length) addFiles(payload.files);
          setShareBanner(
            payload.files.length
              ? `Shared ${payload.files.length === 1 ? payload.files[0]!.name : `${payload.files.length} files`} — click Quick capture or Send when ready.`
              : 'Shared note ready — press Send when ready.',
          );
        })
        .catch(() => {});
      return;
    }
    if (urlShare) {
      const formatted = formatSharedDraftText(urlShare);
      if (formatted) {
        setDraft(prev => (prev.trim() ? `${prev.trim()}\n${formatted}` : formatted));
        setShareBanner('Shared link ready — press Send when ready.');
      }
    }
  }, []);

  useEffect(() => {
    if (messages.length && !userScrolled.current)
      messageEnd.current?.scrollIntoView({ behavior: busy ? 'instant' : 'smooth' });
  }, [messages, activities, busy, conversationWork.length, finishedReplies.length]);

  useEffect(() => {
    const el = composer.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
    }
  }, [draft]);

  useEffect(() => () => controller.current?.abort(), []);

  useEffect(() => {
    const previous = activeOwner.current;
    activeOwner.current = browser.did;
    if (previous === browser.did) return;
    if (previous) {
      sessionFenceRef.current++;
      connectionAttemptRef.current = null;
      connectedSetupRef.current = null;
      applyingInvitePromiseRef.current = null;
      clearOwnerWorkspaceStores(previous);
      setPendingAppIdea(null);
      setPreparingStorage(false);
      setApplyingInvite(false);
      setInviteApplyError('');
    }
    selectionGeneration.current++;
    dataGeneration.current++;
    controller.current?.abort();
    voiceCancelRef.current();
    stopReadAloudRef.current();
    setVoiceModeOpen(false);
    outgoingDraft.current = undefined;
    setSelected(null);
    setMessages([]);
    setRuns([]);
    setFeedbacks([]);
    setActivities([]);
    setDismissedFailedJobIds([]);
    setFailedTurn(null);
    setConversations([]);
    setMemories([]);
    setRemoteInboxCounts({ remoteTotal: 0, connectorMemoryIds: [] });
    setDetailsOpen(false);
    setActiveAppPane(undefined);
    // Initial wallet restoration can finish after a collection link renders.
    // Leave that destination in place. Clear it when leaving an actual owner.
    if (previous) {
      conversationLink.current = null;
      setPendingConversationId(undefined);
      setFocusedMessageId(undefined);
      setFocusedMemoryId(undefined);
      setFocusedReviewId(undefined);
      setFocusedModuleUri(undefined);
      setFocusedRecordId(undefined);
      setFocusedRecordPath(undefined);
      setFocusedRecordParent(undefined);
      setFocusedJobId(undefined);
      setFocusedReceiptId(undefined);
      setDataLoadedOwner(null);
      const cleanUrl = new URL(window.location.href);
      for (const k of [
        'view',
        'conversation',
        'message',
        'memory',
        'review',
        'module',
        'record',
        'path',
        'parent',
        'job',
        'receipt',
        'app',
        'version',
      ]) {
        cleanUrl.searchParams.delete(k);
      }
      window.history.replaceState(null, '', cleanUrl);
      setWorkspaceView('chat');
    }
    setProtocolAction(null);
    setDataEditorModule(undefined);
    setEditingMemory(null);
    setRenaming(false);
    setDeleting(null);
    setDeletingBusy(false);
    setDeletingError('');
    setLoadingChat(false);
    setLoadingData(false);
    if (previous) {
      setDraft('');
      setDraftAttachments([]);
    }
    setAttachmentsAllowed(false);
    setEnablingAttachments(false);
    setRemovingAttachment(null);
    setDraggingFiles(false);
    setInviteAppliedNote('');
    setInviteApplyError('');
    setApplyingInvite(false);
    setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
    setDisconnectWarning(null);
    clearAppError();
    if (browser.did) void refreshData().catch(error => setAppError(error));
  }, [browser.did, refreshData, clearAppError, setAppError]);

  useEffect(() => {
    const owner = browser.did;
    if (!owner) return;
    if (
      browser.connection === 'expired' ||
      browser.connection === 'revoked' ||
      browser.connection === 'tenant-inactive'
    ) {
      setDetailsOpen(false);
      void restrictBrowserIndex(owner).catch(() => {});
      return;
    }
    if (browser.phase !== 'connected') return;
    const stop = attachBrowserIndexUpdates(owner);
    const abort = new AbortController();
    let opened: LocalMemoryIndex | undefined;
    void LocalMemoryIndex.open(owner)
      .then(async index => {
        opened = index;
        if (abort.signal.aborted) return;
        await refreshBrowserIndex(index, owner, { signal: abort.signal, background: true });
      })
      .catch(() => {})
      .finally(() => opened?.close());
    const retry = () => {
      void browserData.flushPending(owner).catch(() => {});
    };
    retry();
    window.addEventListener('online', retry);
    return () => {
      abort.abort();
      stop();
      opened?.close();
      window.removeEventListener('online', retry);
    };
  }, [browser.did, browser.phase, browser.connection, protocolRevision]);

  const lastPassiveRefresh = useRef(0);
  useEffect(() => {
    const owner = browser.did,
      conversationId = selected;
    if (!owner || !conversationId) return;
    let stopped = false;
    const ready = () => {
      const view = conversationView.current,
        snapshot = browserData.getSnapshot();
      return (
        !stopped &&
        document.visibilityState === 'visible' &&
        snapshot.did === owner &&
        snapshot.phase === 'connected' &&
        ['active', 'expiring-soon', 'definition-outdated'].includes(snapshot.connection || '') &&
        view.owner === owner &&
        view.selected === conversationId &&
        !controller.current &&
        !view.busy &&
        !view.loadingChat &&
        !view.loadingData &&
        !view.dataOpen &&
        view.workspaceView === 'chat'
      );
    };
    const refresh = async () => {
      if (!ready() || refreshingConversation.current) return;
      const generation = selectionGeneration.current;
      const current = conversationView.current.current;
      if (!current) return;
      refreshingConversation.current = true;
      try {
        const [messages, fbList] = await Promise.all([
          browserData.messages(conversationId, owner),
          typeof browserData.feedbacks === 'function'
            ? browserData.feedbacks(conversationId, owner).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (!ready() || selectionGeneration.current !== generation) return;
        const view = await browserConversationCrdt.project(owner, current, messages);
        const runs = (await collectConversationTraces(
          owner,
          conversationId,
          view.messages,
          backgroundWork.jobs,
        )) as unknown as Run[];
        if (!ready() || selectionGeneration.current !== generation) return;
        if (view.deleted) {
          selectionGeneration.current++;
          outgoingDraft.current = undefined;
          setConversations(previous => previous.filter(item => item.id !== conversationId));
          setSelected(null);
          setMessages([]);
          setRuns([]);
          setFeedbacks([]);
          setActivities([]);
        } else {
          setMessages(view.messages);
          setRuns(runs);
          setFeedbacks(fbList);
          setConversations(previous =>
            previous.map(item => (item.id === conversationId ? { ...item, ...view.conversation } : item)),
          );
        }
      } catch {
        /* Retain the current view when a background read cannot finish. */
      } finally {
        refreshingConversation.current = false;
      }
    };
    const update = () => void refresh();
    const passiveUpdate = () => {
      const nowMs = Date.now();
      if (nowMs - lastPassiveRefresh.current < 5_000) return;
      lastPassiveRefresh.current = nowMs;
      void refresh();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') passiveUpdate();
    };
    // No timer: re-read when the change stream says a job touched this chat (a turn from
    // another tab, or a chat mirrored from a connected AI), and when the user comes back.
    const unwatch = watchChanges(owner, 'jobs', detail => {
      const touched =
        !detail?.jobs ||
        detail.jobs.some(
          job =>
            job.kind === 'conversation.sync' ||
            job.progress?.conversation?.id === conversationId ||
            (isTerminalJob(job.status) &&
              isRecord(job.result) &&
              isRecord(job.result.conversation) &&
              job.result.conversation.id === conversationId),
        );
      if (touched) update();
    });
    window.addEventListener('focus', passiveUpdate);
    window.addEventListener('online', update);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      unwatch();
      window.removeEventListener('focus', passiveUpdate);
      window.removeEventListener('online', update);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [browser.did, selected]);

  const conversationLink = useRef(initialLocators.conversationId ?? null);
  function rememberConversation(id: string | null, options?: { messageId?: string; mode?: 'push' | 'replace' }) {
    const url = new URL(window.location.href);
    if (id) {
      url.searchParams.delete('view');
      url.searchParams.set('conversation', id);
      if (options?.messageId) url.searchParams.set('message', options.messageId);
      else url.searchParams.delete('message');
    } else {
      url.searchParams.delete('conversation');
      url.searchParams.delete('message');
    }
    pushOrReplaceUrl(url, options?.mode ?? 'push');
  }
  useEffect(() => {
    const id = pendingConversationId ?? conversationLink.current;
    if (!id || workspaceView !== 'chat' || !browser.did || !conversations.some(conversation => conversation.id === id))
      return;
    conversationLink.current = null;
    if (selected === id) return;
    void selectConversation(id, false, { keepMessageFocus: true, historyMode: 'replace' });
  }, [workspaceView, browser.did, conversations, pendingConversationId, selected]);

  // Restore exact view and citation selection on browser Back / Forward navigation.
  useEffect(() => {
    const onPopState = () => {
      const next = parseUrlLocators();
      suppressHistoryRef.current = true;
      setWorkspaceView(next.view);
      setFocusedJobId(next.jobId);
      setFocusedReceiptId(next.receiptId);
      setFocusedMemoryId(next.memoryId);
      setFocusedReviewId(next.reviewId);
      setFocusedModuleUri(next.moduleUri);
      setFocusedRecordId(next.recordId);
      setFocusedRecordPath(next.recordPath);
      setFocusedRecordParent(next.recordParent);
      setFocusedMessageId(next.messageId);
      setPendingConversationId(next.conversationId);
      conversationLink.current = next.conversationId ?? null;
      if (next.view === 'chat') {
        if (next.conversationId) {
          if (conversations.some(c => c.id === next.conversationId)) {
            void selectConversation(next.conversationId, false, { keepMessageFocus: true, historyMode: 'replace' });
          } else {
            setSelected(null);
            setMessages([]);
          }
        } else {
          setSelected(null);
          setMessages([]);
        }
      }
      queueMicrotask(() => {
        suppressHistoryRef.current = false;
      });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [conversations]);

  // Scroll and move keyboard focus to a cited message once CRDT projection finishes.
  const citedConversationMissing = Boolean(
    workspaceView === 'chat' &&
      dataSyncedForOwner &&
      pendingConversationId &&
      !conversations.some(c => c.id === pendingConversationId),
  );
  const citedMessageVisible = Boolean(
    focusedMessageId &&
      shownMessages.some(m => m.id === focusedMessageId || (Boolean(m.logicalId) && m.logicalId === focusedMessageId)),
  );
  const citedMessageMissing = Boolean(
    workspaceView === 'chat' &&
      dataSyncedForOwner &&
      !loadingChat &&
      selected &&
      focusedMessageId &&
      !citedMessageVisible,
  );
  useEffect(() => {
    if (!focusedMessageId || !selected || loadingChat || !citedMessageVisible) return;
    const match = shownMessages.find(
      m => m.id === focusedMessageId || (Boolean(m.logicalId) && m.logicalId === focusedMessageId),
    );
    if (!match) return;
    const frame = window.requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(match.id)}"]`);
      if (node) {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        node.focus({ preventScroll: false });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusedMessageId, selected, loadingChat, citedMessageVisible, shownMessages]);

  const trackingStart = busy ? turnStartedAt : null;
  useEffect(() => {
    if (!trackingStart) {
      setElapsedSec(0);
      return;
    }
    const update = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - trackingStart) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [trackingStart]);

  async function selectConversation(
    id: string | null,
    force = false,
    options?: { keepMessageFocus?: boolean; messageId?: string; historyMode?: 'push' | 'replace' },
  ) {
    conversationLink.current = null;
    const nextMessageId = options?.messageId ?? (options?.keepMessageFocus ? focusedMessageId : undefined);
    if (!options?.keepMessageFocus) {
      setFocusedMessageId(options?.messageId);
    }
    setPendingConversationId(id ?? undefined);
    rememberConversation(id, { messageId: nextMessageId, mode: options?.historyMode ?? 'push' });
    if (id && id === selected && !force) {
      setWorkspaceView('chat');
      setSidebar(false);
      return;
    }
    if (busy) controller.current?.abort();
    stopReadAloudRef.current();
    if (id !== selected) outgoingDraft.current = undefined;
    const generation = ++selectionGeneration.current;
    const owner = browserData.getSnapshot().did;
    setWorkspaceView('chat');
    setSelected(id);
    setMessages([]);
    setRuns([]);
    setFeedbacks([]);
    setFeedbackModal(null);
    setActivities([]);
    setTurnSteps([]);
    setTurnStatus('Thinking');
    setFailedTurn(null);
    setEditingMessageId(null);
    setError('');
    setSidebar(false);
    setDetailsOpen(false);
    setActiveAppPane(undefined);
    userScrolled.current = false;
    if (!id) {
      setLoadingChat(false);
      composer.current?.focus();
      return;
    }
    setLoadingChat(true);
    try {
      const [m, fbList] = await Promise.all([
        browserData.messages(id, owner),
        typeof browserData.feedbacks === 'function'
          ? browserData.feedbacks(id, owner).catch(() => [])
          : Promise.resolve([]),
      ]);
      const r = owner ? ((await collectConversationTraces(owner, id, m, backgroundWork.jobs)) as unknown as Run[]) : [];
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === owner) {
        setMessages(m);
        setRuns(r);
        setFeedbacks(fbList);
      }
    } catch (e) {
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === owner) setError(errorText(e));
    } finally {
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === owner) setLoadingChat(false);
    }
  }

  async function openIndexedSource(hit: IndexHit) {
    const owner = browserData.getSnapshot().did;
    if (!owner) return;
    if (hit.conversationId) {
      void selectConversation(hit.conversationId);
      setDetailsOpen(false);
      return;
    }
    try {
      const bundles = await browserData.approvedBundles();
      if (browserData.getSnapshot().did !== owner) return;
      const bundle = findDirectoryBundle(hit.protocol, bundles);
      if (!bundle) {
        navigate('memory');
        return;
      }
      const record = await browserProtocols.getRecord(bundle.id, {
        path: hit.path,
        recordId: hit.recordId,
      });
      if (browserData.getSnapshot().did !== owner) return;
      setProtocolAction({
        id: crypto.randomUUID(),
        type: 'record_prepare',
        protocolId: bundle.id,
        path: hit.path,
        recordId: hit.recordId,
        data: record.data,
        dataFormat: record.dataFormat,
        parentContextId: record.parentContextId,
        recipient: record.recipient,
        protocolRole: record.protocolRole,
        tags: record.tags,
      });
      setWorkspaceView('data');
      setDetailsOpen(false);
    } catch (error) {
      if (browserData.getSnapshot().did === owner) setError(errorText(error));
    }
  }

  async function openModuleFromInbox(protocolIdOrUri?: string) {
    setDetailsOpen(false);
    if (protocolIdOrUri) {
      try {
        const list = await browserProtocols.list();
        const existing = list.find(item => item.id === protocolIdOrUri || item.protocol === protocolIdOrUri);
        if (existing) {
          setProtocolAction({
            id: crypto.randomUUID(),
            type: 'protocol_install',
            protocolId: existing.id,
          });
        }
      } catch {
        /* Fall back to opening Modules catalog */
      }
    }
    setWorkspaceView('data');
  }

  async function startConnection(protocolId?: string, intent?: OnboardingConnectIntent) {
    if (!protocolId && connectionAttemptRef.current) {
      return connectionAttemptRef.current.promise;
    }
    clearAppError();
    retrySignInNow();
    setConnectNote('');

    // Synchronously apply explicit starter invite intent before any async work or ref reads
    // so the locked attempt never reads a stale invite code from the previous render.
    let explicitInviteCode: string | null | undefined;
    if (!protocolId && intent?.mode === 'starter') {
      explicitInviteCode = intent.inviteCode?.trim() || null;
      pendingInviteCodeRef.current = explicitInviteCode;
      pendingInvitePreviewRef.current = intent.invitePreview ?? null;
      setPendingInviteCode(explicitInviteCode);
      setPendingInviteState(explicitInviteCode);
      setPendingInvitePreview(intent.invitePreview ?? null);
    } else if (!protocolId && intent?.mode === 'signin') {
      explicitInviteCode = null;
      pendingInviteCodeRef.current = null;
      pendingInvitePreviewRef.current = null;
      setPendingInviteCode(null);
      setPendingInviteState(null);
      setPendingInvitePreview(null);
    }

    const run = async () => {
      const attemptId = ++sessionFenceRef.current;
      const isAttemptStale = (expectedDid?: string) =>
        sessionFenceRef.current !== attemptId ||
        (expectedDid !== undefined && browserData.getSnapshot().did !== expectedDid);
      try {
        if (protocolId) {
          await browserProtocols.authorize(protocolId);
          if (isAttemptStale()) return;
          setProtocolRevision(value => value + 1);
          await resumePendingWorkflow(browserData.getSnapshot().did);
          void browserBackground.sync().catch(() => {});
          return;
        }
        const previousDid = browserData.getSnapshot().did;
        let preparedHandoffToken: string | undefined;
        if (!previousDid && intent?.mode !== 'signin') {
          const inviteForAttempt =
            explicitInviteCode !== undefined ? explicitInviteCode : pendingInviteCodeRef.current?.trim() || null;
          const hasInviteOrStarter =
            Boolean(inviteForAttempt) || getOnboardingMintCredits() > 0 || hasUnboundOnboardingStorageSplit();
          if (hasInviteOrStarter) {
            setPreparingStorage(true);
            try {
              const handoff = await prepareOnboardingStorageHandoff({
                inviteCode: inviteForAttempt,
                apiBase: API_BASE || window.location.origin,
              });
              if (isAttemptStale()) return;
              if (handoff) {
                preparedHandoffToken = handoff.token;
                setStarterHandoffToken(handoff.token);
                pendingInviteCodeRef.current = null;
                pendingInvitePreviewRef.current = null;
                setPendingInviteCode(null);
                setPendingInviteState(null);
                setPendingInvitePreview(null);
                setOnboardingCreditsReady(getOnboardingMintCredits());
                setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
              }
            } finally {
              setPreparingStorage(false);
            }
          }
        }
        let connected: { did?: string };
        try {
          connected =
            !previousDid && draftAttachments.length
              ? await browserData.connect([internalWorkspaceBundle(ATTACHMENT_PROTOCOL_URI)!], false, 'delete')
              : await browserData.connect();
        } finally {
          if (preparedHandoffToken) setStarterHandoffToken(undefined);
        }
        if (isAttemptStale()) return;
        if (connectionAttemptRef.current?.id === attemptId) {
          connectionAttemptRef.current.did = connected.did;
        }
        if (previousDid !== connected.did) {
          setSelected(null);
          setMessages([]);
          setRuns([]);
          setFeedbacks([]);
          setActivities([]);
          setConversations([]);
          setMemories([]);
        }
        await refreshData();
        if (isAttemptStale(connected.did)) return;
        await resumePendingWorkflow(connected.did);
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
            if (!isAttemptStale(connected.did)) return refreshData();
          })
          .catch(() => {});
      } catch (error) {
        if (isAttemptStale()) return;
        if (!protocolId && isConnectCancelledError(error)) {
          if (!browserData.getSnapshot().did) {
            setConnectNote('Connection cancelled — nothing was shared. Connect whenever you’re ready.');
          } else {
            clearAppError();
            setError('Wallet renewal was cancelled. Renew access whenever you’re ready.');
          }
          return;
        }
        setAppError(error);
      } finally {
        setPreparingStorage(false);
        if (connectionAttemptRef.current?.id === attemptId) {
          connectionAttemptRef.current = null;
        }
      }
    };

    if (protocolId) {
      return run();
    }
    const promise = run();
    connectionAttemptRef.current = { id: sessionFenceRef.current, promise };
    return promise;
  }

  function connectWithoutInvite() {
    if (connectionAttemptRef.current) return;
    // Sign-in-only connects without reclaiming or preparing any prior wallet's storage split;
    // any pending split is reconciled only after the connecting DID is known.
    pendingInviteCodeRef.current = null;
    pendingInvitePreviewRef.current = null;
    setPendingInviteCode(null);
    setPendingInviteState(null);
    setPendingInvitePreview(null);
    setStarterHandoffToken(undefined);
    setInviteApplyError('');
    void startConnection(undefined, { mode: 'signin' });
  }

  async function renewBrowser() {
    clearAppError();
    try {
      const renewed = await browserData.renew();
      await browserBackground.sync();
      await refreshData();
      setProtocolRevision(value => value + 1);
      await resumePendingWorkflow(renewed.did);
    } catch (error) {
      if (isConnectCancelledError(error)) {
        clearAppError();
        setError('Wallet renewal was cancelled. Renew access whenever you’re ready.');
      } else {
        setAppError(error);
      }
    }
  }

  useEffect(() => {
    const owner = browser.did;
    let live = true;
    setAttachmentsAllowed(false);
    if (owner && browser.phase === 'connected' && !needsRenewal && !tenantInactive)
      void browserAttachments
        .authorized(owner)
        .then(allowed => {
          if (live && browserData.getSnapshot().did === owner) setAttachmentsAllowed(allowed);
        })
        .catch(() => {});
    return () => {
      live = false;
    };
  }, [browser.did, browser.phase, browser.connection, browser.delegateDid, needsRenewal, tenantInactive]);

  function addFiles(files: File[]) {
    if (busy || removingAttachment) {
      setError('Finish the current operation before adding files.');
      return;
    }
    if (!files.length) return;
    try {
      validateAttachmentBatch([...draftAttachments.map(item => item.file), ...files]);
      setDraftAttachments(previous => [
        ...previous,
        ...files.map(file => ({
          uploadId: crypto.randomUUID(),
          file,
          status: 'ready' as const,
        })),
      ]);
      setError('');
    } catch (error) {
      setError(errorText(error));
    }
  }

  async function enableAttachments() {
    const owner = browserData.getSnapshot().did;
    if (!owner) {
      void startConnection();
      return;
    }
    if (busy || enablingAttachments) return;
    setEnablingAttachments(true);
    setError('');
    try {
      await withApprovalReason(
        {
          purpose:
            'Attach files to your chats. Files are saved in your Enbox Node so Briand can read them in this chat.',
        },
        () => browserAttachments.ensureAccess(owner),
      );
      if (browserData.getSnapshot().did === owner) {
        setAttachmentsAllowed(true);
        void refreshData().catch(() => {});
      }
    } catch (error) {
      if (browserData.getSnapshot().did === owner) setError(errorText(error));
    } finally {
      if (browserData.getSnapshot().did === owner) setEnablingAttachments(false);
    }
  }

  async function removeAttachment(uploadId: string) {
    if (busy || removingAttachment) return;
    const item = draftAttachments.find(file => file.uploadId === uploadId);
    if (!item) return;
    if (item.status === 'ready') {
      setDraftAttachments(previous => previous.filter(file => file.uploadId !== uploadId));
      return;
    }
    const owner = browserData.getSnapshot().did;
    if (!owner) return;
    setRemovingAttachment(uploadId);
    try {
      await browserAttachments.removeDraft(owner, uploadId);
      if (browserData.getSnapshot().did === owner)
        setDraftAttachments(previous => previous.filter(file => file.uploadId !== uploadId));
    } catch (error) {
      if (browserData.getSnapshot().did === owner)
        setDraftAttachments(previous => applyAttachmentProgress(previous, { uploadId, error: errorText(error) }));
    } finally {
      if (browserData.getSnapshot().did === owner) setRemovingAttachment(null);
    }
  }

  function pasteFiles(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...event.clipboardData.items]
      .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter((file): file is File => !!file);
    if (files.length) {
      event.preventDefault();
      addFiles(files);
    }
  }

  function dragFiles(event: DragEvent<HTMLElement>) {
    if (!status?.connected) return;
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      setDraggingFiles(true);
    }
  }

  function dropFiles(event: DragEvent<HTMLElement>) {
    if (!status?.connected) return;
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault();
      setDraggingFiles(false);
      addFiles([...event.dataTransfer.files]);
    }
  }

  async function send(
    event?: FormEvent,
    customMessage?: string,
    preservedAttachments?: AttachmentRef[],
    voiceHooks?: VoiceTurnCallbacks & { voiceMode?: boolean },
    options?: { fromDictation?: boolean; quickCapture?: boolean },
  ) {
    event?.preventDefault();
    const rawDraft = customMessage !== undefined ? customMessage : draft;
    const carriedAttachments =
      customMessage !== undefined && !options?.fromDictation && !options?.quickCapture
        ? sanitizeAttachmentRefs(preservedAttachments)
        : [];
    const sendingDrafts =
      customMessage === undefined || options?.fromDictation || options?.quickCapture ? draftAttachments : [];
    const isQuickCapture =
      options?.quickCapture === true || (!rawDraft.trim() && sendingDrafts.length > 0 && !voiceHooks?.voiceMode);
    const isVoiceDump = Boolean(
      options?.fromDictation || (customMessage === undefined && draftFromDictationRef.current),
    );
    if (customMessage === undefined) draftFromDictationRef.current = false;
    setShareBanner('');
    if (
      (!rawDraft.trim() && !sendingDrafts.length && !carriedAttachments.length) ||
      busy ||
      loadingChat ||
      enablingAttachments ||
      removingAttachment
    ) {
      if (voiceHooks) voiceHooks.onError('Briand is still busy — try again in a moment.');
      return;
    }
    if (!status?.connected || needsRenewal) {
      if (voiceHooks) voiceHooks.onError('Connect your wallet before using voice mode.');
      void startConnection();
      return;
    }
    if (sendingDrafts.length && !attachmentsAllowed) {
      setError('Enable attachment access before sending files.');
      return;
    }
    const typedDraft = rawDraft;
    const content = rawDraft.trim();
    const turnOwner = browserData.getSnapshot().did;
    if (!turnOwner) {
      if (voiceHooks) voiceHooks.onError('Connect your wallet before using voice mode.');
      return;
    }
    const turnGeneration = selectionGeneration.current;
    const isCurrentTurn = () =>
      selectionGeneration.current === turnGeneration && browserData.getSnapshot().did === turnOwner;
    let id = selected;
    const signature = JSON.stringify([
      content,
      sendingDrafts.map(item => item.uploadId),
      carriedAttachments.map(item => item.recordId),
    ]);
    if (
      !outgoingDraft.current ||
      outgoingDraft.current.owner !== turnOwner ||
      outgoingDraft.current.conversationId !== id ||
      outgoingDraft.current.signature !== signature
    )
      outgoingDraft.current = {
        owner: turnOwner,
        conversationId: id,
        signature,
        ids: {
          conversation: crypto.randomUUID(),
          userMessage: crypto.randomUUID(),
          assistantMessage: crypto.randomUUID(),
        },
      };
    const logicalIds = outgoingDraft.current.ids;
    const optimisticUserId = `optimistic-${logicalIds.userMessage}`;
    const optimisticCreatedAt = new Date().toISOString();
    let submittedUserMessageId: string | undefined;
    let submittedUserLogicalId: string | undefined = logicalIds.userMessage;
    let submittedAttachments: Message['attachments'] | undefined = carriedAttachments.length
      ? carriedAttachments
      : undefined;
    const placeholder = `stream-${crypto.randomUUID()}`;
    activeJobId.current = null;
    userStopped.current = false;
    setStopping(false);
    setBusy(true);
    clearAppError();
    setFailedTurn(null);
    setEditingMessageId(null);
    setActivities([]);
    setTurnStatus(sendingDrafts.length ? 'Uploading files…' : 'Connecting to workspace…');
    setTurnSteps([]);
    setTurnSteerings([]);
    setTurnStartedAt(Date.now());
    userScrolled.current = false;
    setMessages(previous => [
      ...previous.filter(
        message =>
          message.id !== optimisticUserId && message.id !== placeholder && message.logicalId !== logicalIds.userMessage,
      ),
      {
        id: optimisticUserId,
        logicalId: logicalIds.userMessage,
        ...(id ? { conversationId: id } : {}),
        role: 'user',
        content,
        createdAt: new Date().toISOString(),
        ...(carriedAttachments.length ? { attachments: carriedAttachments } : {}),
      },
      {
        id: placeholder,
        ...(id ? { conversationId: id } : {}),
        role: 'assistant',
        content: '',
        createdAt: new Date().toISOString(),
      },
    ]);
    if (customMessage === undefined && !sendingDrafts.length) {
      setDraft(current => (current === typedDraft ? '' : current));
    }
    const abort = new AbortController();
    controller.current = abort;
    retrySignInNow();
    try {
      let voiceWaitInfo: { kind: 'permission' | 'review' | 'configuration'; detail?: string } | undefined;
      const reply = await runBackgroundAssistant({
        logicalIds,
        conversationId: id,
        conversation: current,
        history: messages,
        attachments: sendingDrafts.map(({ uploadId, file, ref }) => ({ uploadId, file, ref })),
        ...(carriedAttachments.length ? { savedAttachments: carriedAttachments } : {}),
        message: content,
        coordinate: false,
        ...(voiceHooks?.voiceMode ? { voiceMode: true } : {}),
        ...(isQuickCapture ? { quickCapture: true } : {}),
        ...(isVoiceDump ? { voiceDump: true } : {}),
        signal: abort.signal,
        onEvent: event => {
          if (browserData.getSnapshot().did !== turnOwner) {
            abort.abort();
            return;
          }
          const sameView = isCurrentTurn();
          if (event.type === 'accepted' && isRecord(event.job) && typeof event.job.id === 'string') {
            if (controller.current === abort) activeJobId.current = event.job.id;
          }
          if (event.type === 'status' && sameView) {
            if (typeof event.status === 'string') {
              setTurnStatus(event.status);
              voiceHooks?.onStatus(event.status);
            }
            if (Array.isArray(event.steps)) setTurnSteps(event.steps as JobProgressStep[]);
            if (Array.isArray(event.steerings)) setTurnSteerings(event.steerings as JobSteeringNote[]);
          }
          if (event.type === 'conversation') {
            const conversation = event.conversation as Conversation;
            id = conversation.id;
            if (outgoingDraft.current?.ids === logicalIds) outgoingDraft.current.conversationId = id;
            setConversations(previous => [
              { ...previous.find(item => item.id === id), ...conversation },
              ...previous.filter(item => item.id !== id),
            ]);
            if (sameView) {
              setSelected(id);
              rememberConversation(id);
            }
          }
          if (event.type === 'attachment-progress' && sameView)
            setDraftAttachments(previous =>
              applyAttachmentProgress(previous, event as unknown as Parameters<typeof applyAttachmentProgress>[1]),
            );
          if (event.type === 'user-message-updated' && sameView)
            setMessages(previous =>
              previous.map(message =>
                message.id === (event.message as Message).id ? (event.message as Message) : message,
              ),
            );
          if (event.type === 'user-message') {
            const realUser = event.message as Message;
            submittedUserMessageId = realUser.id;
            submittedUserLogicalId = realUser.logicalId ?? submittedUserLogicalId;
            submittedAttachments = realUser.attachments;
            if (outgoingDraft.current?.ids === logicalIds) outgoingDraft.current = undefined;
            if (sameView) {
              setMessages(previous => [
                ...previous.filter(
                  message =>
                    message.id !== realUser.id &&
                    message.id !== optimisticUserId &&
                    message.id !== placeholder &&
                    (!message.logicalId ||
                      (message.logicalId !== realUser.logicalId && message.logicalId !== logicalIds.userMessage)),
                ),
                realUser,
                previous.find(message => message.id === placeholder) ?? {
                  id: placeholder,
                  role: 'assistant',
                  content: '',
                  createdAt: new Date().toISOString(),
                },
              ]);
              if (customMessage === undefined || options?.fromDictation || options?.quickCapture) {
                setDraft(current => (current === typedDraft ? '' : current));
                setDraftAttachments([]);
              }
            }
          }
          if (event.type === 'delta' && sameView) {
            const deltaText = String(event.content || '');
            if (deltaText) voiceHooks?.onDelta(deltaText);
            setMessages(previous =>
              previous.map(message =>
                message.id === placeholder ? { ...message, content: message.content + deltaText } : message,
              ),
            );
          }
          if (event.type === 'answer-ready' && sameView) {
            voiceHooks?.onAnswerReady?.(String(event.content || ''));
          }
          if (event.type === 'reasoning' && sameView)
            setMessages(previous =>
              previous.map(message =>
                message.id === placeholder
                  ? { ...message, reasoning: (message.reasoning || '') + String(event.content || '') }
                  : message,
              ),
            );
          if (event.type === 'activity' && sameView) {
            const incoming = event.activity as Activity;
            if (incoming.label === 'Wallet permission needed') {
              voiceWaitInfo = { kind: 'permission', detail: incoming.detail };
            } else if (incoming.label === 'Review needed') {
              voiceWaitInfo = { kind: 'review', detail: incoming.detail };
            } else if (incoming.label === 'Service setup needed') {
              voiceWaitInfo = { kind: 'configuration', detail: incoming.detail };
            }
            setActivities(previous => {
              if (incoming.id) {
                const idx = previous.findIndex(item => item.id === incoming.id);
                if (idx >= 0) return previous.map((item, i) => (i === idx ? incoming : item));
              }
              return [...previous, incoming];
            });
          }
          if (event.type === 'action' && sameView)
            setMessages(previous =>
              previous.map(message =>
                message.id === placeholder
                  ? {
                      ...message,
                      actions: [...(message.actions || []), event.action as unknown as ProtocolAction],
                    }
                  : message,
              ),
            );
          if (event.type === 'done' && sameView) {
            const finalMessage = event.message as Message;
            setMessages(previous => previous.map(message => (message.id === placeholder ? finalMessage : message)));
            setRuns(previous => [...previous, event.run as Run]);
            voiceHooks?.onDone(finalMessage.content || '');
          }
        },
      });
      if (!reply && isCurrentTurn()) {
        // When a turn pauses on a wait, the job's own progress carries the vetted draft text
        // alongside its inline ReviewRequest or JobAccessPrompt card so nothing is duplicated.
        setMessages(previous =>
          previous.filter(message => message.id !== placeholder || (!voiceWaitInfo && message.content)),
        );
        backgroundWork.reload();
        void pendingReviews.refresh();
        if (voiceHooks) {
          if (voiceWaitInfo) {
            voiceHooks.onWaiting(voiceWaitInfo.kind, voiceWaitInfo.detail);
          } else {
            voiceHooks.onError('Lost live connection — Briand is still working in the background.');
          }
        }
      }
    } catch (error) {
      if (!isCurrentTurn()) return;
      const stoppedByUser = userStopped.current || abort.signal.reason === 'user-stop';
      if (stoppedByUser) {
        clearAppError();
        setFailedTurn({
          text: content,
          messageId: submittedUserMessageId ?? optimisticUserId,
          logicalId: submittedUserLogicalId,
          createdAt: optimisticCreatedAt,
          conversationId: id ?? null,
          reason: 'stopped',
          ...(submittedAttachments?.length ? { attachments: submittedAttachments } : {}),
        });
        backgroundWork.reload();
      } else {
        const failureMessage = abort.signal.aborted
          ? 'Disconnected from live updates. Briand is still working in the background — check Inbox to follow or cancel.'
          : errorText(error);
        const failureCode = abort.signal.aborted ? undefined : errorCodeOf(error);
        setError(failureMessage);
        setErrorCode(failureCode);
        voiceHooks?.onError(failureMessage);
        setFailedTurn({
          text: content,
          messageId: submittedUserMessageId ?? optimisticUserId,
          logicalId: submittedUserLogicalId,
          ...(activeJobId.current ? { jobId: activeJobId.current } : {}),
          createdAt: optimisticCreatedAt,
          conversationId: id ?? null,
          reason: 'failed',
          error: failureMessage,
          errorCode: failureCode,
          ...(submittedAttachments?.length ? { attachments: submittedAttachments } : {}),
        });
      }
      if (id) {
        try {
          const restored = await browserData.messages(id, turnOwner);
          if (isCurrentTurn()) setMessages(restored);
        } catch {
          if (isCurrentTurn()) setMessages(previous => previous.filter(message => message.id !== placeholder));
        }
      } else {
        setMessages(previous =>
          previous.filter(message => message.id !== placeholder && message.id !== optimisticUserId),
        );
      }
    } finally {
      if (controller.current === abort) {
        activeJobId.current = null;
        userStopped.current = false;
        setStopping(false);
        setBusy(false);
        setTurnStartedAt(null);
        controller.current = null;
      }
      void refreshData().catch(err => {
        if (browserData.getSnapshot().did === turnOwner) setAppError(err);
      });
      if (
        !voiceHooks &&
        !voiceModeOpenRef.current &&
        isCurrentTurn() &&
        conversationView.current.workspaceView === 'chat'
      ) {
        composer.current?.focus();
      }
    }
  }

  async function stopTurn() {
    const targetJobId = activeJobId.current ?? conversationWork[0]?.id ?? null;
    userStopped.current = true;
    setStopping(true);
    setTurnStatus('Stopping…');
    controller.current?.abort('user-stop');
    if (targetJobId) {
      try {
        await cancelJob(targetJobId);
        backgroundWork.reload();
      } catch {
        /* Job may already be finished or cancelled. */
      }
    }
    if (!busy) {
      setStopping(false);
      const latestUser = [...shownMessages].reverse().find(message => message.role === 'user');
      if (latestUser) {
        setFailedTurn({
          text: latestUser.content,
          messageId: latestUser.id,
          logicalId: latestUser.logicalId,
          createdAt: latestUser.createdAt,
          conversationId: selected ?? null,
          reason: 'stopped',
          ...(latestUser.attachments?.length ? { attachments: latestUser.attachments } : {}),
        });
      }
    }
  }

  async function deleteTailMessages(fromMessageId: string) {
    const owner = browserData.getSnapshot().did;
    const convId = selected;
    const idx = shownMessages.findIndex(item => item.id === fromMessageId);
    const tail = idx >= 0 ? shownMessages.slice(idx) : [];
    const removeIds = new Set(tail.map(item => item.id));
    if (owner && convId) {
      const persisted = tail.filter(
        item =>
          !item.id.startsWith('optimistic-') &&
          !item.id.startsWith('stream-') &&
          !item.id.startsWith('pending-') &&
          !item.id.startsWith('failed-'),
      );
      if (persisted.length)
        await browserData.deleteMessages(
          convId,
          persisted.map(item => ({ id: item.id, logicalId: item.logicalId })),
          owner,
        );
    }
    setMessages(previous => previous.filter(item => !removeIds.has(item.id)));
  }

  async function reportJobFailure(job: BackgroundJob) {
    const convId = jobConversationId(job);
    const linkedConv = convId ? conversations.find(c => c.id === convId) : undefined;
    const owner = browserData.getSnapshot().did;
    const linkedMessages =
      linkedConv && linkedConv.id === selected
        ? messages
        : linkedConv && owner
          ? await browserData.messages(linkedConv.id, owner).catch(() => [])
          : [];
    const errorMessage = job.error
      ? errorText(new ApiError(job.error.message, 500, [], job.error.code))
      : 'The background operation could not finish.';
    setFeedbackModal({
      rating: 'down',
      targetTraceId: job.id,
      ...(linkedConv ? { conversation: linkedConv, messages: linkedMessages } : {}),
      failure: {
        source: 'background-job',
        title: job.title,
        jobId: job.id,
        jobKind: job.kind,
        jobStatus: job.status,
        jobStage: job.stage,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        ...(job.error?.code ? { errorCode: job.error.code } : {}),
        errorMessage,
        ...(job.progress?.steps?.length ? { steps: job.progress.steps } : {}),
        occurredAt: job.completedAt || job.updatedAt,
      },
    });
  }

  async function resubmitEdited(targetMsg: Message, rawNext: string, fallbackAttachments?: AttachmentRef[]) {
    const nextText = rawNext.trim();
    const keptAttachments = sanitizeAttachmentRefs(
      targetMsg.attachments?.length ? targetMsg.attachments : fallbackAttachments,
    );
    if ((!nextText && !keptAttachments.length) || busy) return;
    if (conversationFailed) {
      setDismissedFailedJobIds(previous =>
        previous.includes(conversationFailed.id) ? previous : [...previous, conversationFailed.id],
      );
    }
    setEditingMessageId(null);
    setFailedTurn(null);
    clearAppError();
    try {
      await deleteTailMessages(targetMsg.id);
    } catch (e) {
      setError(errorText(e));
      return;
    }
    void send(undefined, nextText, keptAttachments);
  }

  async function regenerateLast() {
    if (busy || conversationWork.length || conversationWaits.length) return;
    const lastAssistantIdx = shownMessages.findLastIndex(message => message.role === 'assistant');
    if (lastAssistantIdx < 0) return;
    const precedingUser = [...shownMessages.slice(0, lastAssistantIdx)]
      .reverse()
      .find(message => message.role === 'user');
    if (!precedingUser) return;
    setFailedTurn(null);
    try {
      await deleteTailMessages(precedingUser.id);
    } catch (e) {
      setError(errorText(e));
      return;
    }
    void send(undefined, precedingUser.content, precedingUser.attachments);
  }

  async function deleteConversation() {
    if (!deleting || deletingBusy) return;
    const target = deleting;
    const owner = browserData.getSnapshot().did;
    if (!owner) return;
    setDeletingBusy(true);
    setDeletingError('');
    try {
      await browserData.deleteConversation(target.id, owner);
      if (browserData.getSnapshot().did !== owner) {
        setDeleting(null);
        return;
      }
      setConversations(prev => prev.filter(c => c.id !== target.id));
      if (conversationView.current.selected === target.id) void selectConversation(null);
      setDeleting(null);
      setDeletingError('');
    } catch (e) {
      if (browserData.getSnapshot().did !== owner) {
        setDeleting(null);
        return;
      }
      const message = errorText(e);
      let stillExists = true;
      try {
        const fresh = await browserData.conversations(owner);
        if (browserData.getSnapshot().did === owner && !fresh.some(c => c.id === target.id)) {
          stillExists = false;
          setConversations(fresh);
          if (conversationView.current.selected === target.id) void selectConversation(null);
          setDeleting(null);
          setDeletingError('');
          setError(message);
        }
      } catch {
        /* Keep modal open with inline error if refreshing conversations also failed. */
      }
      if (stillExists && browserData.getSnapshot().did === owner) {
        setDeletingError(message);
      }
    } finally {
      setDeletingBusy(false);
    }
  }

  async function renameConversation(e: FormEvent) {
    e.preventDefault();
    if (!selected || !newTitle.trim()) return;
    const target = selected;
    const owner = browserData.getSnapshot().did;
    if (!owner) return;
    try {
      const result = await browserData.renameConversation(target, newTitle.trim(), owner);
      if (browserData.getSnapshot().did !== owner) return;
      setConversations(prev => prev.map(c => (c.id === target ? result : c)));
      setRenaming(false);
    } catch (e) {
      if (browserData.getSnapshot().did === owner) setError(errorText(e));
    }
  }

  /** Open a proposed record in the data editor. */
  function editActionInData(action: ProtocolAction) {
    setProtocolAction(action);
    setWorkspaceView('data');
  }

  /** Open an action that needs wallet approval, remembering its draft so it resumes after approval. */
  function reviewActionInData(action: ProtocolAction) {
    const record = action.pendingRecord;
    if (action.type === 'protocol_install' && record && browser.did) {
      void savePendingRecordWorkflow(browserData, {
        ownerDid: browser.did,
        protocolId: action.protocolId,
        draft: {
          path: record.path,
          data: record.data ?? {},
          recordId: record.recordId,
          parentContextId: record.parentContextId,
          recipient: record.recipient,
          protocolRole: record.protocolRole,
          tags: record.tags,
          dataFormat: record.dataFormat,
          idempotencyKey: record.idempotencyKey || action.id,
        },
        status: 'awaiting-wallet',
        failureKind: 'authorization-required',
      }).catch(() => {});
    }
    editActionInData(action);
  }

  async function approveAndSaveModuleAction(action: ProtocolAction) {
    if (approvingModuleActionId) return;
    setApprovingModuleActionId(action.id);
    try {
      const detail = await browserProtocols.describe(action.protocolId);
      if (!detail.authorized || detail.writable === false || detail.installed !== true) {
        await browserProtocols.authorize(action.protocolId);
      }

      const recordsList = actionRecords(action);
      for (let i = 0; i < recordsList.length; i += 1) {
        const rec = recordsList[i];
        const rawKey = (rec.idempotencyKey || `${action.id}-${i}`).replace(/[^a-zA-Z0-9_-]/g, '-');
        const safeKey = (rawKey.length >= 16 ? rawKey : `${rawKey}-0000000000000000`).slice(0, 64);
        const saved = await browserProtocols.save(action.protocolId, {
          path: rec.path,
          ...(rec.recordId ? { recordId: rec.recordId } : {}),
          ...(rec.parentContextId ? { parentContextId: rec.parentContextId } : {}),
          ...(rec.recipient ? { recipient: rec.recipient } : {}),
          ...(rec.protocolRole ? { protocolRole: rec.protocolRole } : {}),
          ...(rec.tags ? { tags: rec.tags } : {}),
          ...(rec.dataFormat ? { dataFormat: rec.dataFormat } : {}),
          data: rec.data ?? {},
          idempotencyKey: safeKey,
        });
        if (!saved.committed) throw new Error(saved.message);
      }
      if (browserData.getSnapshot().did) {
        await clearPendingRecordWorkflow(browserData, browserData.getSnapshot().did!).catch(() => {});
      }

      setApprovedModuleActionIds(prev => ({ ...prev, [action.id]: true }));
      setProtocolRevision(v => v + 1);
      await refreshData();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setApprovingModuleActionId(null);
    }
  }

  async function saveMemory(e: FormEvent) {
    e.preventDefault();
    if (!editingMemory || !editText.trim()) return;
    setMemoryBusy(true);
    try {
      const { created, superseded } = await browserData.supersedeMemory(editingMemory.id, {
        content: editText.trim(),
        status: 'confirmed',
        originClass: 'user',
      });
      setMemories(prev => {
        if (!superseded || created.id === editingMemory.id) {
          return prev.map(m => (m.id === editingMemory.id ? created : m));
        }
        return [created, ...prev.map(m => (m.id === editingMemory.id ? superseded : m))];
      });
      setEditingMemory(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setMemoryBusy(false);
    }
  }

  // Callers that render their own error state (e.g. the Review Inbox) pass `rethrow` so a
  // failed write is reported where the user is looking instead of in the hidden chat view.
  async function confirmMemory(memory: Memory, options?: { rethrow?: boolean }) {
    setMemoryBusy(true);
    try {
      const updated = await browserData.confirmMemory(memory.id);
      setMemories(prev => prev.map(m => (m.id === memory.id ? updated : m)));
    } catch (e) {
      if (options?.rethrow) throw e;
      setError(errorText(e));
    } finally {
      setMemoryBusy(false);
    }
  }

  async function hideMemory(memory: Memory, options?: { rethrow?: boolean }) {
    setMemoryBusy(true);
    try {
      const updated = await browserData.hideMemory(memory.id);
      setMemories(prev => prev.map(m => (m.id === memory.id ? updated : m)));
    } catch (e) {
      if (options?.rethrow) throw e;
      setError(errorText(e));
    } finally {
      setMemoryBusy(false);
    }
  }

  async function applyCleanForgetPlan(plan: PurgePreviewPlan) {
    await executeCleanForget(plan, browser.did);
    const removedIds = new Set(plan.allMemoryIds);
    setMemories(prev => prev.filter(m => !removedIds.has(m.id)));
  }

  async function forgetMemory(memory: Memory) {
    setMemoryBusy(true);
    try {
      const plan = await previewCleanForget(
        { type: 'memory', id: memory.id, label: memory.content.slice(0, 80) },
        browser.did,
      );
      const hasCascadingImpact = plan.derivedMemoryIds.length > 0 || plan.workerNodeImpacts.length > 0;
      if (hasCascadingImpact) {
        setPurgePreview({ memory, plan });
        return;
      }
      await applyCleanForgetPlan(plan);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setMemoryBusy(false);
    }
  }

  async function confirmCleanForget() {
    if (!purgePreview) return;
    setMemoryBusy(true);
    try {
      await applyCleanForgetPlan(purgePreview.plan);
      setPurgePreview(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setMemoryBusy(false);
    }
  }

  async function disconnect(force = false) {
    if (disconnecting) return;
    setDisconnecting(true);
    if (force) setDisconnectWarning(null);
    try {
      await browserData.disconnect({ force });
    } catch (error) {
      setDisconnecting(false);
      if (!force) {
        setDisconnectWarning(errorText(error));
        return;
      }
      setAppError(error);
      return;
    }
    sessionFenceRef.current++;
    connectionAttemptRef.current = null;
    connectedSetupRef.current = null;
    applyingInvitePromiseRef.current = null;
    setPreparingStorage(false);
    setApplyingInvite(false);
    setInviteApplyError('');
    selectionGeneration.current++;
    dataGeneration.current++;
    try {
      await api('/auth/logout', { method: 'POST', body: '{}' });
    } catch {
      /* Browser data access can end while inference is offline. */
    } finally {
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
      setConversations([]);
      setMemories([]);
      setRemoteInboxCounts({ remoteTotal: 0, connectorMemoryIds: [] });
      setWorkspaceView('chat');
      setSelected(null);
      setMessages([]);
      setRuns([]);
      setFeedbacks([]);
      setActivities([]);
      setDismissedFailedJobIds([]);
      setFailedTurn(null);
      setPendingAppIdea(null);
      clearOwnerWorkspaceStores();
      setDraft('');
      setDraftAttachments([]);
      setInviteAppliedNote('');
      setInviteApplyError('');
      setDisconnectWarning(null);
      setDisconnecting(false);
      stopReadAloud();
      setVoiceModeOpen(false);
      clearAppError();
    }
  }

  // Wallet data is readable: connected and the grant has not lapsed.
  // The wallet is connected and its grant is current, so data can be read.
  const dataReady = dataConnected && !needsRenewal && !tenantInactive;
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

  const canManageChatTurns = !busy && !conversationWork.length && !conversationWaits.length;
  const lastUserMessageId = [...shownMessages].reverse().find(message => message.role === 'user')?.id;
  const lastAssistantMessageId = [...shownMessages].reverse().find(message => message.role === 'assistant')?.id;
  const latestSavedMessageId = [...shownMessages]
    .reverse()
    .find(
      message =>
        message.role === 'assistant' &&
        (Array.isArray(message.savedReceipts) && message.savedReceipts.length > 0
          ? message.savedReceipts.some(r => r && r.status === 'saved')
          : Array.isArray(message.savedModules) && message.savedModules.length > 0),
    )?.id;
  const latestAssistantAt = [...shownMessages].reverse().find(message => message.role === 'assistant')?.createdAt ?? '';
  const conversationFailed =
    !failedTurn && !busy
      ? conversationTurns.find(
          job =>
            !dismissedFailedJobIds.includes(job.id) &&
            (job.status === 'failed' || job.status === 'waiting_configuration') &&
            job.createdAt >= latestAssistantAt,
        )
      : undefined;

  async function sendSteering() {
    const targetJobId = activeJobId.current ?? conversationWork[0]?.id;
    const text = draft.trim();
    if (!targetJobId || !text || steerBusy) return;
    setSteerBusy(true);
    try {
      const res = await steerJob(targetJobId, text);
      setDraft(current => (current.trim() === text ? '' : current));
      setTurnSteerings(res.job.progress?.steerings ?? []);
      backgroundWork.reload();
    } catch (problem) {
      setAppError(problem);
    } finally {
      setSteerBusy(false);
    }
  }

  function renderThinking(
    label: string,
    steps: JobProgressStep[],
    showElapsed = false,
    steerings: JobSteeringNote[] = [],
  ) {
    return (
      <div className="thinking-box">
        <div className="thinking">
          <span className="thinking-dot" aria-hidden="true" />
          <span className="thinking-dot" aria-hidden="true" />
          <span className="thinking-dot" aria-hidden="true" />
          <span className="thinking-label" role="status">
            {label}
          </span>
          {showElapsed && elapsedSec >= 2 && (
            <span className="thinking-elapsed" aria-hidden="true">
              · {elapsedSec}s
            </span>
          )}
        </div>
        {steerings.length > 0 && (
          <div className="steering-pills">
            {steerings.map(note => (
              <span key={note.id} className={`steering-pill is-${note.status}`}>
                {note.status === 'applied' ? 'Applied' : 'Queued'}: {note.text}
              </span>
            ))}
          </div>
        )}
        {showElapsed && elapsedSec >= 6 && /workspace|waking|starting/i.test(label) && (
          <p className="thinking-hint">Your Briand workspace is warming up — this usually takes just a moment.</p>
        )}
        {steps.length > 0 && (
          <details className="thinking-steps">
            <summary>
              <ChevronRight size={13} /> Steps ({steps.filter(step => step.status === 'completed').length}/
              {steps.length})
            </summary>
            <ul>
              {steps.map(step => (
                <li key={step.id} className={`is-${step.status}`}>
                  {step.status === 'running' ? (
                    <LoaderCircle size={12} className="spin" />
                  ) : step.status === 'failed' ? (
                    <X size={12} />
                  ) : (
                    <Check size={12} />
                  )}
                  <span>{step.label}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    );
  }

  function renderMessage(raw: Message) {
    const isAssistant = raw.role === 'assistant';
    // Older replies may contain DeepSeek tool-call markup saved before the server filtered it.
    const m = isAssistant && /DSML/i.test(raw.content) ? { ...raw, content: stripDsmlMarkup(raw.content) } : raw;
    const time = new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const hasAttachments = sanitizeAttachmentRefs(m.attachments).length > 0;
    const isEditingThis = !isAssistant && editingMessageId === m.id;
    const isLastUser = !isAssistant && m.id === lastUserMessageId;
    const isLastAssistant = isAssistant && m.id === lastAssistantMessageId;
    const isThisReading = isAssistant && readingMessageId === m.id && readingState !== 'idle';
    const isThisBuffering = isThisReading && readingState === 'buffering';
    const isThisSpeaking = isThisReading && readingState === 'speaking';
    const isCitedMessage = Boolean(
      focusedMessageId && (m.id === focusedMessageId || (Boolean(m.logicalId) && m.logicalId === focusedMessageId)),
    );
    return (
      <article
        key={m.id}
        data-message-id={m.id}
        data-logical-id={m.logicalId}
        data-cited={isCitedMessage ? 'true' : undefined}
        tabIndex={isCitedMessage ? -1 : undefined}
        className={`message message-${m.role}${isThisReading ? ' is-reading' : ''}${isThisSpeaking ? ' is-speaking' : ''}${isCitedMessage ? ' is-cited' : ''}`}
      >
        {isAssistant && (
          <div className="message-avatar">
            <BriandMark
              mood={isThisSpeaking ? 'happy' : 'bright'}
              className={isThisSpeaking ? 'lively' : ''}
              thinking={busy && !m.content}
            />
          </div>
        )}
        <div className="message-body">
          {isAssistant && (
            <div className="message-author">
              Briand <span>{time}</span>
            </div>
          )}
          {m.reasoning && (
            <details className="reasoning">
              <summary>
                <Sparkles size={14} /> Reasoning <ChevronDown size={14} />
              </summary>
              <p>{m.reasoning}</p>
            </details>
          )}
          {isEditingThis ? (
            <div className="inline-prompt-editor">
              <textarea
                aria-label="Edit message"
                value={editingDraft}
                onChange={event => setEditingDraft(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setEditingMessageId(null);
                  } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void resubmitEdited(m, editingDraft);
                  }
                }}
                rows={Math.min(8, Math.max(2, editingDraft.split('\n').length))}
                autoFocus
              />
              <div className="inline-prompt-actions">
                <button type="button" className="button secondary small" onClick={() => setEditingMessageId(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="button primary small"
                  disabled={!editingDraft.trim() && !hasAttachments}
                  onClick={() => void resubmitEdited(m, editingDraft)}
                >
                  Save & send
                </button>
              </div>
            </div>
          ) : (
            (m.content || isAssistant || !hasAttachments) && (
              <div className="markdown">
                {m.content ? (
                  <ReactMarkdown remarkPlugins={markdownPlugins} components={markdownComponents}>
                    {m.content}
                  </ReactMarkdown>
                ) : busy && isAssistant ? (
                  renderThinking(turnStatus, turnSteps, true, turnSteerings)
                ) : (
                  <p className="muted">No response was saved.</p>
                )}
              </div>
            )
          )}
          {browser.did && hasAttachments && (
            <MessageAttachments
              key={browser.did + ':' + m.id}
              attachments={m.attachments}
              ownerDid={browser.did}
              enabled={attachmentsAllowed}
              autoPreview={isAssistant}
            />
          )}
          {m.actions && (
            <MessageActions
              actions={m.actions}
              savedIds={approvedModuleActionIds}
              savingId={approvingModuleActionId}
              onSave={action => void approveAndSaveModuleAction(action)}
              onEdit={editActionInData}
              onReview={reviewActionInData}
              onOpenInbox={() => setWorkspaceView('inbox')}
            />
          )}
          {isAssistant && <MessageSources sources={m.sources} />}
          {isAssistant && browser.did && (
            <InlineSaveReceipt
              ownerDid={browser.did}
              savedModules={m.savedModules}
              savedReceipts={m.savedReceipts}
              jobs={backgroundWork.jobs}
              isLatestSave={m.id === latestSavedMessageId}
              hasLinkedAppJob={
                messageAppJobs(m).length > 0 ||
                backgroundWork.jobs.some(
                  job =>
                    job.kind === 'apps.build' &&
                    job.appContext?.messageId === m.id &&
                    !['failed', 'cancelled'].includes(job.status),
                )
              }
              onOpenModule={openSavedModule}
              onSelectAppIdea={idea => {
                setPendingAppIdea({
                  messageId: m.id,
                  draft: {
                    modules: idea.modules,
                    initialRequest: idea.initialRequest,
                    ...(idea.suggestionId ? { suggestionId: idea.suggestionId } : {}),
                  },
                });
              }}
              onOpenExistingApp={existingApp => {
                const url = new URL(location.href);
                url.searchParams.set('view', 'apps');
                url.searchParams.set('app', existingApp.appId);
                url.searchParams.delete('job');
                history.replaceState(null, '', url);
                setWorkspaceView('apps');
              }}
              onReloadJobs={backgroundWork.reload}
            />
          )}
          {isAssistant &&
            browser.did &&
            messageAppJobs(m).map(id => (
              <AppBuildCard
                key={id}
                owner={browser.did!}
                jobId={id}
                jobs={backgroundWork.jobs}
                reload={backgroundWork.reload}
                onOpenInPane={pane => {
                  setActiveAppPane(pane);
                  setFocusedTraceId(undefined);
                  setDetailsOpen(true);
                }}
              />
            ))}
          {isAssistant &&
            browser.did &&
            !messageAppJobs(m).length &&
            (() => {
              const validModules =
                Array.isArray(m.savedModules) &&
                m.savedModules.length > 0 &&
                m.savedModules.every(module => typeof module === 'string')
                  ? m.savedModules
                  : [
                      ...new Set(
                        (m.savedReceipts ?? [])
                          .filter(item => item && typeof item.module === 'string')
                          .map(item => item.module),
                      ),
                    ];
              if (!validModules.length) return null;
              // Suppress manual Create app on delete-only receipts.
              const hasOnlyDeletes =
                Array.isArray(m.savedReceipts) &&
                m.savedReceipts.length > 0 &&
                m.savedReceipts.every(item => item.status === 'deleted');
              if (hasOnlyDeletes) return null;
              return (
                <CollectionApp
                  key={`${browser.did}:${m.id}`}
                  owner={browser.did}
                  modules={validModules}
                  messageId={m.id}
                  conversationId={m.conversationId ?? selected ?? undefined}
                  jobs={backgroundWork.jobs}
                  reload={backgroundWork.reload}
                  onStart={() => rememberConversation(m.conversationId ?? selected)}
                  externalDraft={pendingAppIdea?.messageId === m.id ? pendingAppIdea.draft : undefined}
                  onExternalDraftHandled={() => setPendingAppIdea(cur => (cur?.messageId === m.id ? null : cur))}
                />
              );
            })()}
          {isAssistant &&
            m.content &&
            (() => {
              const msgFeedback = feedbacks.filter(f => f.targetMessageId === m.id);
              const upActive = msgFeedback.some(f => f.rating === 'up');
              const downActive = msgFeedback.some(f => f.rating === 'down');
              return (
                <div className="message-tools">
                  <CopyButton text={m.content} label="Copy response" />
                  {dataConnected && status?.ttsReady && !m.id.startsWith('stream-') && (
                    <button
                      type="button"
                      className={`text-button voice-read-button${isThisReading ? ' is-active' : ''}`}
                      aria-label={isThisReading ? 'Stop reading aloud' : 'Read aloud'}
                      aria-pressed={isThisReading}
                      title={isThisReading ? 'Stop reading (Esc)' : 'Read aloud'}
                      onClick={() => toggleReadAloud(m.id, m.content)}
                    >
                      {isThisBuffering ? (
                        <LoaderCircle size={14} className="spin" />
                      ) : isThisSpeaking ? (
                        <>
                          <Square size={11} fill="currentColor" />
                          <span className="voice-mini-bars" aria-hidden="true">
                            <i />
                            <i />
                            <i />
                          </span>
                        </>
                      ) : isThisReading ? (
                        <Square size={11} fill="currentColor" />
                      ) : (
                        <Volume2 size={14} />
                      )}
                      <span>{isThisBuffering ? 'Loading…' : isThisReading ? 'Stop' : 'Read aloud'}</span>
                    </button>
                  )}
                  {browser.did && current && (
                    <>
                      <button
                        type="button"
                        className={`text-button ${upActive ? 'is-active' : ''}`}
                        aria-label="Thumbs up"
                        aria-pressed={upActive}
                        onClick={() =>
                          setFeedbackModal({ rating: 'up', targetMessageId: m.id, targetTraceId: m.runId })
                        }
                      >
                        <ThumbsUp size={14} />
                      </button>
                      <button
                        type="button"
                        className={`text-button ${downActive ? 'is-active' : ''}`}
                        aria-label="Thumbs down"
                        aria-pressed={downActive}
                        onClick={() =>
                          setFeedbackModal({ rating: 'down', targetMessageId: m.id, targetTraceId: m.runId })
                        }
                      >
                        <ThumbsDown size={14} />
                      </button>
                    </>
                  )}
                  {isLastAssistant && canManageChatTurns && lastUserMessageId && (
                    <button type="button" className="text-button" onClick={() => void regenerateLast()}>
                      <RotateCcw size={14} /> Regenerate
                    </button>
                  )}
                  {runs.length > 0 &&
                    (() => {
                      const matchedTrace = runs.find(
                        r => (r as AnyTraceRecord).traceId === m.runId || r.id === m.runId,
                      ) as AssistantTurnTrace | undefined;
                      const memCount = matchedTrace?.recalledMemories?.length ?? 0;
                      const recCount = matchedTrace?.referencedRecords?.length ?? 0;
                      const provLabel =
                        memCount || recCount
                          ? `Used ${[
                              memCount ? `${memCount} ${memCount === 1 ? 'memory' : 'memories'}` : '',
                              recCount ? `${recCount} ${recCount === 1 ? 'record' : 'records'}` : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}`
                          : 'Response details';
                      return (
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => {
                            setFocusedTraceId(matchedTrace?.traceId ?? m.runId);
                            setDetailsOpen(true);
                          }}
                        >
                          <Zap size={14} /> {provLabel}
                        </button>
                      );
                    })()}
                </div>
              );
            })()}
          {!isAssistant && !isEditingThis && (
            <div className="user-message-tools">
              {m.content && <CopyButton text={m.content} label="Copy message" />}
              {isLastUser && canManageChatTurns && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setEditingMessageId(m.id);
                    setEditingDraft(m.content);
                  }}
                >
                  <Pencil size={13} /> Edit
                </button>
              )}
              <span className="message-time">{time}</span>
            </div>
          )}
        </div>
      </article>
    );
  }

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      {sidebar && <button className="sidebar-scrim" aria-label="Close navigation" onClick={closeSidebar} />}
      <Sidebar
        open={sidebar}
        closeButton={sidebarClose}
        onClose={closeSidebar}
        active={activeView}
        pending={totalPendingInbox}
        onNavigate={navigate}
        busy={busy}
        canSearch={dataReady}
        onNewChat={() => void selectConversation(null)}
        conversations={conversations}
        selectedId={selected}
        chatVisible={workspaceView === 'chat'}
        loading={loadingData}
        onSelect={id => void selectConversation(id)}
        onDelete={conversation => {
          setDeletingError('');
          setDeleting(conversation);
        }}
        onImport={
          dataReady
            ? () => {
                setSidebar(false);
                setImporting(true);
              }
            : undefined
        }
        wallet={{
          connected: !!status?.connected,
          connecting: browser.phase === 'connecting',
          initializing: browser.phase === 'initializing',
          settingUp: !!status?.connected && backgroundConnection.phase === 'connecting',
          label: walletState,
          warning: walletWarning,
          avatarUrl: profileAvatarUrl,
        }}
        onWallet={() => (status?.connected ? navigate('settings') : void startConnection())}
      />

      <main
        id="main-content"
        tabIndex={-1}
        className="main"
        onDragOver={dragFiles}
        onDrop={dropFiles}
        onDragLeave={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
            setDraggingFiles(false);
        }}
      >
        {draggingFiles && status?.connected && (
          <div className="drop-capture-overlay" aria-hidden="true">
            <div className="drop-capture-card">
              <Sparkles size={22} />
              <strong>Drop to Quick Capture</strong>
              <span>Stage files to auto-detect collections or ask a question</span>
            </div>
          </div>
        )}
        <header className={`topbar ${workspaceView === 'chat' ? '' : 'page-topbar'}`}>
          <div className="topbar-left">
            <button
              ref={menuButton}
              aria-expanded={sidebar}
              aria-controls="workspace-sidebar"
              className="icon-button mobile-menu"
              aria-label="Open navigation"
              onClick={() => setSidebar(true)}
            >
              <Menu size={20} />
            </button>
            {/* Pages carry their own large title, so the mobile bar shows the wordmark instead of repeating it. */}
            {workspaceView === 'chat' ? (
              <span className="topbar-title">{current?.title || 'New chat'}</span>
            ) : (
              <span className="topbar-brand" aria-hidden="true">
                <BriandMark />
                <BriandWordmark />
              </span>
            )}
            {current && workspaceView === 'chat' && (
              <button
                className="icon-button subtle"
                aria-label="Rename conversation"
                disabled={busy}
                onClick={() => {
                  setNewTitle(current.title);
                  setRenaming(true);
                }}
              >
                <Pencil size={14} />
              </button>
            )}
          </div>
          <div className="topbar-actions">
            {workspaceView === 'chat' && selected && current && browser.did && (
              <button
                type="button"
                className="text-button topbar-feedback-btn"
                aria-label="Share feedback and traces"
                title="Share feedback"
                onClick={() => setFeedbackModal({ rating: 'note' })}
              >
                <MessageSquare size={15} /> <span className="topbar-action-label">Share feedback</span>
              </button>
            )}
            {workspaceView === 'chat' && (runs.length > 0 || activities.length > 0) && (
              <button
                type="button"
                className={`icon-button ${detailsOpen ? 'is-active' : ''}`}
                aria-pressed={detailsOpen}
                aria-label={detailsOpen ? 'Hide response details' : 'Show response details'}
                title="Response details"
                onClick={() => setDetailsOpen(open => !open)}
              >
                {detailsOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
              </button>
            )}
            {workspaceView === 'chat' && selected && (
              <button
                type="button"
                className="icon-button mobile-only-new"
                aria-label="New chat"
                disabled={busy}
                onClick={() => void selectConversation(null)}
              >
                <Plus size={18} />
              </button>
            )}
          </div>
        </header>

        <WorkspaceNavigation
          mobile
          inert={sidebar}
          active={activeView}
          onNavigate={navigate}
          pending={totalPendingInbox}
        />

        {offline && (
          <div className="offline-banner" role="status">
            You’re offline. You can read saved chats and memories here — Briand will reply once you’re back online.
          </div>
        )}

        {appUpdate.available && !dismissedUpdate && (
          <div className="app-update-banner" role="status">
            <span>
              {updateBlocked
                ? 'An update is ready. Finish or discard your drafts and pending work first.'
                : 'A new version of Briand is ready.'}
            </span>
            <div>
              <button
                type="button"
                className="button secondary small"
                disabled={updateBlocked || appUpdate.updating}
                onClick={() => void applyAppUpdate()}
              >
                {appUpdate.updating ? 'Updating…' : 'Update now'}
              </button>
              {!appUpdate.updating && (
                <button type="button" className="button ghost small" onClick={() => setDismissedUpdate(true)}>
                  Later
                </button>
              )}
            </div>
            {appUpdate.error && <span className="inline-error">{appUpdate.error}</span>}
          </div>
        )}

        {tenantInactive && (
          <div className="error-banner page-banner" role="alert">
            <span>
              This identity’s Enbox Node isn’t active. Activate storage in Enbox Wallet or disconnect and sign in with
              an active identity.
            </span>
            <div>
              <a href={DEFAULT_WALLET_URL} target="_blank" rel="noreferrer">
                Open Enbox Wallet
              </a>
              <button onClick={() => void disconnect()}>
                Disconnect <ArrowRight size={14} />
              </button>
            </div>
          </div>
        )}

        {definitionOutdated && (
          <div className="notice-banner renewal-banner page-banner" role="status">
            <span>New capabilities are ready. Update your wallet permissions to use them.</span>
            <button onClick={() => void renewBrowser()}>
              Update permissions <ArrowRight size={14} />
            </button>
          </div>
        )}

        {(needsRenewal || status?.connection === 'expiring-soon') && (
          <div className="notice-banner renewal-banner page-banner" role="status">
            <span>
              {needsRenewal
                ? 'Your wallet authorization needs renewing before we can continue.'
                : 'Your wallet authorization expires soon.'}
            </span>
            <button onClick={() => void renewBrowser()}>
              Renew access <ArrowRight size={14} />
            </button>
          </div>
        )}

        {workspaceView !== 'chat' && error && (
          <div className="error-banner page-banner" role="alert">
            <span>{error}</span>
            <div>
              {status?.connected && isTenantInactiveError(error, errorCode) && (
                <button onClick={() => void disconnect()}>Disconnect</button>
              )}
              {status?.connected && isRenewalRequiredError(error, errorCode) && (
                <button onClick={() => void renewBrowser()}>Renew access</button>
              )}
              {isEntitlementErrorCode(errorCode) && (
                <button onClick={() => navigate('settings')}>Open Plan &amp; Credits</button>
              )}
              {!status?.connected && <button onClick={() => void startConnection()}>Connect</button>}
              <button aria-label="Dismiss error" onClick={clearAppError}>
                <X size={15} />
              </button>
            </div>
          </div>
        )}

        {workspaceView !== 'chat' && (
          <div className="view-container">
            {dataOpen && (
              <Suspense fallback={<PanelFallback label="Loading your data…" />}>
                {dataEditorModule !== undefined || protocolAction ? (
                  <ProtocolPanel
                    key={browser.did || 'disconnected'}
                    active={dataOpen}
                    connected={dataConnected}
                    initialModuleId={dataEditorModule}
                    revision={protocolRevision}
                    action={protocolAction}
                    onAuthorize={protocolId => void startConnection(protocolId)}
                    onBack={() => {
                      setDataEditorModule(undefined);
                      setProtocolAction(null);
                    }}
                    onActionHandled={() => {
                      setDataEditorModule('');
                      setProtocolAction(null);
                    }}
                    onCatalogChanged={async () => {
                      setProtocolRevision(value => value + 1);
                    }}
                    onUpdateBlockedChange={setProtocolUpdateBlocked}
                  />
                ) : (
                  <DataDirectoryPanel
                    key={browser.did}
                    connected={dataConnected}
                    ownerDid={browser.did}
                    focusedModuleUri={focusedModuleUri}
                    focusedRecordId={focusedRecordId}
                    focusedRecordPath={focusedRecordPath}
                    focusedRecordParent={focusedRecordParent}
                    onSelectModuleUri={uri => {
                      setFocusedModuleUri(uri);
                      setFocusedRecordId(undefined);
                      setFocusedRecordPath(undefined);
                      setFocusedRecordParent(undefined);
                    }}
                    onConnect={() => void startConnection()}
                    renderApp={module =>
                      browser.did && (
                        <CollectionApp
                          key={module}
                          owner={browser.did}
                          modules={[module]}
                          jobs={backgroundWork.jobs}
                          reload={backgroundWork.reload}
                        />
                      )
                    }
                    onEditModule={id => setDataEditorModule(id ?? '')}
                    onEditProfile={() => setProfileWizardMode('edit')}
                    revision={protocolRevision}
                    onCatalogChanged={() => setProtocolRevision(value => value + 1)}
                  />
                )}
              </Suspense>
            )}

            {appsOpen && (
              <Suspense fallback={<PanelFallback label="Loading your apps…" />}>
                <PersonalAppsPanel
                  key={browser.did}
                  connected={dataConnected}
                  ownerDid={browser.did}
                  onConnect={() => void startConnection()}
                  onActivity={() => openActivity()}
                  onOpenSettings={() => navigate('settings')}
                />
              </Suspense>
            )}

            {inboxOpen && (
              <Suspense fallback={<PanelFallback label="Loading your inbox…" />}>
                <BackgroundActivityPanel
                  key={`${browser.did}:${focusedJobId ?? ''}:${focusedReceiptId ?? ''}`}
                  jobId={focusedJobId}
                  receiptId={focusedReceiptId}
                  initializing={browser.phase === 'initializing'}
                  connected={dataConnected}
                  ownerDid={browser.did}
                  onConnect={() => void startConnection()}
                  onBack={() => openActivity()}
                  onApps={() => setWorkspaceView('apps')}
                  onOpenSettings={() => navigate('settings')}
                  onConversation={id => void selectConversation(id)}
                  onReportFailure={job => void reportJobFailure(job)}
                  memories={memoriesToReview}
                  onConfirmMemory={memory => confirmMemory(memory, { rethrow: true })}
                  onDismissMemory={memory => hideMemory(memory, { rethrow: true })}
                  legacyOpen={workspaceView === 'inbox' || remoteInboxCounts.remoteTotal > 0}
                  legacy={
                    <InboxPanel
                      key={'inbox:' + (browser.did || 'disconnected')}
                      active={inboxOpen}
                      connected={dataConnected}
                      ownerDid={browser.did}
                      onConnect={() => void startConnection()}
                      onMemorySaved={() => void refreshData()}
                      onOpenModule={protocolIdOrUri => void openModuleFromInbox(protocolIdOrUri)}
                      onPendingCountChange={handleInboxPendingCountChange}
                    />
                  }
                />
              </Suspense>
            )}

            {workspaceView === 'memory' && (
              <MemoryPanel
                memories={memories}
                conversations={conversations}
                connected={!!status?.connected}
                ownerDid={browser.did}
                loading={loadingData || (!!status?.connected && !dataSyncedForOwner)}
                busy={busy}
                memoryBusy={memoryBusy}
                focusedMemoryId={focusedMemoryId}
                focusedReviewId={focusedReviewId}
                onSelectMemory={memoryId => {
                  setFocusedMemoryId(memoryId);
                  setFocusedReviewId(undefined);
                  const url = new URL(window.location.href);
                  url.searchParams.set('view', 'memory');
                  url.searchParams.delete('review');
                  if (memoryId) url.searchParams.set('memory', memoryId);
                  else url.searchParams.delete('memory');
                  pushOrReplaceUrl(url, 'push');
                }}
                onConnect={() => void startConnection()}
                onConfirm={memory => confirmMemory(memory, { rethrow: true })}
                onEdit={memory => {
                  setEditingMemory(memory);
                  setEditText(memory.content);
                }}
                onHide={memory => void hideMemory(memory)}
                onForget={memory => void forgetMemory(memory)}
                onOpenConversation={conversationId => void selectConversation(conversationId)}
                onMemoriesChanged={() => void refreshData()}
              />
            )}

            {workspaceView === 'connections' && (
              <Suspense fallback={<PanelFallback label="Loading connected tools…" />}>
                <ConnectorPanel
                  ownerDid={browser.did}
                  connected={!!status?.connected}
                  memories={memories}
                  onConnect={() => void startConnection()}
                  onConfirmMemory={memory => void confirmMemory(memory)}
                  onDismissMemory={memory => void hideMemory(memory)}
                  onMemorySaved={() => void refreshData()}
                />
              </Suspense>
            )}

            {workspaceView === 'search' &&
              (browser.did && dataReady ? (
                <LocalSearchPanel
                  key={browser.did}
                  ownerDid={browser.did}
                  onOpenSource={hit => void openIndexedSource(hit)}
                />
              ) : (
                <section className="page narrow" aria-label="Search your data">
                  <EmptyState
                    icon={<Search size={22} />}
                    title="Connect your wallet to search"
                    action={
                      <button className="button primary" onClick={() => void startConnection()}>
                        {needsRenewal ? 'Renew access' : 'Connect wallet'}
                      </button>
                    }
                  >
                    Search looks through your memories, chats and saved data on this device.
                  </EmptyState>
                </section>
              ))}

            {workspaceView === 'settings' && (
              <Suspense fallback={<PanelFallback label="Loading settings…" />}>
                <SettingsPage
                  connected={!!status?.connected}
                  needsRenewal={needsRenewal}
                  tenantInactive={tenantInactive}
                  ownerDid={browser.did}
                  delegateDid={browser.delegateDid}
                  grantExpiresAt={status?.grantExpiresAt}
                  model={status?.model}
                  models={status?.models}
                  busy={busy}
                  profile={userProfile}
                  avatarUrl={profileAvatarUrl}
                  heroUrl={profileHeroUrl}
                  ttsReady={status?.ttsReady}
                  ttsVoices={status?.ttsVoices}
                  ttsVoice={activeTtsVoice}
                  onSelectTtsVoice={setStoredVoiceId}
                  onPreviewTtsVoice={
                    status?.ttsReady
                      ? (voiceId, signal) => {
                          stopReadAloudRef.current();
                          return handleVoiceSynthesize(
                            'Hi, I’m Briand — ready whenever you want to talk.',
                            voiceId,
                            signal,
                          );
                        }
                      : undefined
                  }
                  onEditProfile={() => setProfileWizardMode('edit')}
                  onConnect={() => void startConnection()}
                  onRenew={() => void renewBrowser()}
                  onDisconnect={() => void disconnect()}
                />
              </Suspense>
            )}
          </div>
        )}

        <div className="workspace" hidden={workspaceView !== 'chat'}>
          <div className="chat-column" onClick={focusComposerFromPane}>
            <div
              className={`chat-scroll ${!shownMessages.length ? 'chat-scroll-empty' : ''}`}
              onScroll={e => {
                const el = e.currentTarget;
                const away = el.scrollHeight - el.scrollTop - el.clientHeight > 120;
                userScrolled.current = away;
                setShowScroll(away);
              }}
            >
              {loadingChat ? (
                <div className="loading-state">
                  <BriandMark thinking />
                  <p>Fetching your conversation…</p>
                </div>
              ) : !shownMessages.length ? (
                <section className="chat-welcome">
                  <span className="welcome-mark">
                    <BriandMark className="lively" title="Briand" mood={justConnected ? 'happy' : 'bright'} follow />
                  </span>
                  <h1>
                    Hi, I’m <em>Briand</em>.
                  </h1>
                  <p>
                    Your personal AI sidekick. Everything you save lives in your own Enbox Node — portable and under
                    your control.
                  </p>
                  {!status?.connected && error && (
                    <div className="error-banner" role="alert">
                      <span>{error}</span>
                      <div>
                        {browser.phase === 'error' && <button onClick={() => void startConnection()}>Connect</button>}
                        <button aria-label="Dismiss error" onClick={clearAppError}>
                          <X size={15} />
                        </button>
                      </div>
                    </div>
                  )}
                  <OnboardingFlow
                    initializing={browser.phase === 'initializing'}
                    connected={!!status?.connected}
                    ownerDid={browser.did}
                    preparingStorage={!status?.connected && preparingStorage}
                    walletConnecting={!status?.connected && browser.phase === 'connecting'}
                    workspacePhase={backgroundConnection.phase}
                    workspaceStage={backgroundConnection.stage}
                    workspaceError={backgroundConnection.error}
                    workspaceErrorCode={backgroundConnection.errorCode}
                    loadingData={loadingData}
                    cancelledNote={connectNote}
                    justConnected={justConnected}
                    pendingInviteCode={pendingInviteCode}
                    pendingInvitePreview={pendingInvitePreview}
                    onboardingCreditsReady={onboardingCreditsReady}
                    storageAlreadySplit={storageAlreadySplit}
                    applyingInvite={applyingInvite}
                    inviteAppliedNote={inviteAppliedNote}
                    inviteApplyError={inviteApplyError}
                    onPendingInviteChange={code => {
                      pendingInviteCodeRef.current = code;
                      setPendingInviteCode(code);
                      setPendingInviteState(code);
                    }}
                    onPendingInvitePreviewChange={preview => {
                      pendingInvitePreviewRef.current = preview;
                      setPendingInvitePreview(preview);
                    }}
                    onConnect={intent => void startConnection(undefined, intent)}
                    onConnectWithoutInvite={connectWithoutInvite}
                    onRetryInvite={() => {
                      if (!browser.did) return;
                      clearAppError();
                      retrySignInNow();
                      void applyOnboardingInvite(browser.did).then(ok => {
                        if (ok) {
                          retrySignInNow();
                          void browserBackground.ensureReady().catch(err => setAppError(err));
                        }
                      });
                    }}
                    onDismissInviteError={() => {
                      clearAppError();
                      retrySignInNow();
                      setPendingInviteCode(null);
                      setPendingInviteState(null);
                      setPendingInvitePreview(null);
                      setInviteApplyError('');
                      setStorageAlreadySplit(hasUnboundOnboardingStorageSplit());
                      void browserBackground.ensureReady().catch(err => setAppError(err));
                    }}
                    onRetryWorkspace={() => {
                      clearAppError();
                      retrySignInNow();
                      const owner = browserData.getSnapshot().did;
                      void (owner ? applyOnboardingInvite(owner) : Promise.resolve(true))
                        .then(ok => {
                          if (ok) {
                            retrySignInNow();
                            return browserBackground.ensureReady();
                          }
                        })
                        .catch(err => setAppError(err));
                    }}
                    onRenewWallet={() => void renewBrowser()}
                    onDisconnect={() => void disconnect()}
                    onOpenSettings={() => navigate('settings')}
                    onDismissReady={() => {
                      setJustConnected(false);
                      setInviteAppliedNote('');
                    }}
                  />
                  {citedConversationMissing && (
                    <div className="inline-warning" role="status" data-testid="citation-unavailable">
                      <strong>This cited conversation is no longer available.</strong>
                      <p className="field-hint">
                        It may have been deleted, forgotten, or belongs to a different wallet account.
                      </p>
                    </div>
                  )}
                  {status?.connected &&
                    !applyingInvite &&
                    !inviteApplyError &&
                    backgroundConnection.phase !== 'connecting' &&
                    backgroundConnection.phase !== 'error' && (
                      <div className="chat-starters">
                        {prompts.map(({ icon: Icon, title, hint, text }) => (
                          <button
                            key={title}
                            type="button"
                            onClick={() => {
                              setDraft(text);
                              composer.current?.focus();
                            }}
                          >
                            <Icon size={18} />
                            <span>
                              {title}
                              <small>{hint}</small>
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                </section>
              ) : (
                <div className="messages">
                  {citedMessageMissing && (
                    <div className="inline-warning" role="status" data-testid="citation-unavailable">
                      <strong>This cited message is no longer available.</strong>
                      <p className="field-hint">
                        It may have been deleted, forgotten, or belongs to another conversation.
                      </p>
                    </div>
                  )}
                  {shownMessages.map(renderMessage)}
                  {/* A turn back at work after its approval: what it is doing, and its reply as it is written. */}
                  {!busy &&
                    conversationWork.map(job => (
                      <article key={job.id} className="message message-assistant" aria-label="Briand is working">
                        <div className="message-avatar">
                          <BriandMark thinking />
                        </div>
                        <div className="message-body">
                          <div className="message-author">Briand</div>
                          <div className="markdown">
                            {job.progress?.text ? (
                              <ReactMarkdown remarkPlugins={markdownPlugins} components={markdownComponents}>
                                {job.progress.text}
                              </ReactMarkdown>
                            ) : (
                              renderThinking(
                                turnStep(job),
                                job.progress?.steps ?? [],
                                false,
                                job.progress?.steerings ?? [],
                              )
                            )}
                          </div>
                        </div>
                      </article>
                    ))}
                  {conversationFailed &&
                    !editingMessageId &&
                    (() => {
                      const jobUserMsg = isRecord(conversationFailed.progress?.userMessage)
                        ? conversationFailed.progress.userMessage
                        : undefined;
                      const jobTarget = [...shownMessages]
                        .reverse()
                        .find(
                          message =>
                            message.role === 'user' &&
                            ((typeof jobUserMsg?.id === 'string' && message.id === jobUserMsg.id) ||
                              message.logicalId === `${conversationFailed.id}-user`),
                        );
                      const failureText = errorText(
                        new ApiError(
                          conversationFailed.error?.message || 'Briand could not finish this reply.',
                          500,
                          [],
                          conversationFailed.error?.code,
                        ),
                      );
                      return (
                        <div className="turn-feedback is-error" role="alert">
                          <span>{failureText}</span>
                          <div className="turn-feedback-actions">
                            {isEntitlementErrorCode(conversationFailed.error?.code) && (
                              <button
                                type="button"
                                className="button primary small"
                                onClick={() => navigate('settings')}
                              >
                                Open Plan &amp; Credits
                              </button>
                            )}
                            <button
                              type="button"
                              className="button secondary small"
                              onClick={() => {
                                void backgroundApi(`/jobs/${encodeURIComponent(conversationFailed.id)}/retry`, {
                                  method: 'POST',
                                })
                                  .then(() => backgroundWork.reload())
                                  .catch(err => setAppError(err));
                              }}
                            >
                              <RotateCcw size={13} /> Retry
                            </button>
                            {browser.did && current && (
                              <button
                                type="button"
                                className="button secondary small"
                                onClick={() =>
                                  setFeedbackModal({
                                    rating: 'down',
                                    targetMessageId: jobTarget?.id,
                                    targetTraceId: conversationFailed.id,
                                    failure: {
                                      source: 'chat-job',
                                      title: conversationFailed.title,
                                      jobId: conversationFailed.id,
                                      jobKind: conversationFailed.kind,
                                      jobStatus: conversationFailed.status,
                                      jobStage: conversationFailed.stage,
                                      attempts: conversationFailed.attempts,
                                      maxAttempts: conversationFailed.maxAttempts,
                                      ...(conversationFailed.error?.code
                                        ? { errorCode: conversationFailed.error.code }
                                        : {}),
                                      errorMessage: failureText,
                                      ...(jobTarget?.content ? { promptPreview: jobTarget.content.slice(0, 400) } : {}),
                                      ...(conversationFailed.progress?.steps?.length
                                        ? { steps: conversationFailed.progress.steps }
                                        : {}),
                                      occurredAt: conversationFailed.completedAt || conversationFailed.updatedAt,
                                    },
                                  })
                                }
                              >
                                <Flag size={13} /> Report issue
                              </button>
                            )}
                            {canManageChatTurns && jobTarget && (
                              <button
                                type="button"
                                className="button secondary small"
                                onClick={() => {
                                  setEditingMessageId(jobTarget.id);
                                  setEditingDraft(jobTarget.content);
                                }}
                              >
                                <Pencil size={13} /> Edit prompt
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  {!busy &&
                    failedTurn &&
                    canManageChatTurns &&
                    !editingMessageId &&
                    (() => {
                      const target = [...shownMessages]
                        .reverse()
                        .find(
                          message =>
                            message.role === 'user' &&
                            ((failedTurn.messageId && message.id === failedTurn.messageId) ||
                              (failedTurn.logicalId && message.logicalId === failedTurn.logicalId)),
                        );
                      const isFailed = failedTurn.reason === 'failed';
                      const failureText = failedTurn.error || 'Briand could not finish this reply.';
                      return (
                        <div
                          className={`turn-feedback${isFailed ? ' is-error' : ''}`}
                          role={isFailed ? 'alert' : undefined}
                        >
                          <span>{isFailed ? failureText : 'Stopped before finishing.'}</span>
                          <div className="turn-feedback-actions">
                            {isFailed && isEntitlementErrorCode(failedTurn.errorCode) && (
                              <button
                                type="button"
                                className="button primary small"
                                onClick={() => navigate('settings')}
                              >
                                Open Plan &amp; Credits
                              </button>
                            )}
                            <button
                              type="button"
                              className="button secondary small"
                              onClick={() => {
                                if (target) void resubmitEdited(target, failedTurn.text, failedTurn.attachments);
                                else {
                                  setFailedTurn(null);
                                  void send(undefined, failedTurn.text, failedTurn.attachments);
                                }
                              }}
                            >
                              <RotateCcw size={13} /> Retry
                            </button>
                            {isFailed && browser.did && current && (
                              <button
                                type="button"
                                className="button secondary small"
                                onClick={() =>
                                  setFeedbackModal({
                                    rating: 'down',
                                    targetMessageId: target?.id ?? failedTurn.messageId,
                                    targetTraceId: failedTurn.jobId,
                                    failure: {
                                      source: 'chat-turn',
                                      ...(failedTurn.jobId ? { jobId: failedTurn.jobId } : {}),
                                      ...(failedTurn.errorCode ? { errorCode: failedTurn.errorCode } : {}),
                                      errorMessage: failureText,
                                      ...(failedTurn.text ? { promptPreview: failedTurn.text.slice(0, 400) } : {}),
                                      occurredAt: failedTurn.createdAt,
                                    },
                                  })
                                }
                              >
                                <Flag size={13} /> Report issue
                              </button>
                            )}
                            <button
                              type="button"
                              className="button secondary small"
                              onClick={() => {
                                if (target) {
                                  setEditingMessageId(target.id);
                                  setEditingDraft(target.content);
                                } else {
                                  setDraft(failedTurn.text);
                                  composer.current?.focus();
                                  setFailedTurn(null);
                                }
                              }}
                            >
                              <Pencil size={13} /> Edit prompt
                            </button>
                            {isFailed && selected && (
                              <button
                                type="button"
                                className="button secondary small"
                                onClick={() => void selectConversation(selected, true)}
                              >
                                Reload
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })()}
                  {/* Approvals this chat asked for appear right here, below any findings/explanation Briand produced; the Inbox shows the same requests. */}
                  {!busy &&
                    conversationWaits.map(job => {
                      const jobReviews = pendingReviews.reviews.filter(review => review.jobId === job.id);
                      const hasFinalReply = shownMessages.some(
                        message =>
                          message.role === 'assistant' &&
                          (message.logicalId === `${job.id}-assistant` || message.runId === job.id),
                      );
                      const draftText =
                        !hasFinalReply && typeof job.progress?.draftText === 'string' && job.progress.draftText.trim()
                          ? job.progress.draftText
                          : undefined;
                      const draftBubble = draftText ? (
                        <article className="message message-assistant" aria-label="Briand">
                          <div className="message-avatar">
                            <BriandMark />
                          </div>
                          <div className="message-body">
                            <div className="message-author">Briand</div>
                            <div className="markdown">
                              <ReactMarkdown remarkPlugins={markdownPlugins} components={markdownComponents}>
                                {draftText}
                              </ReactMarkdown>
                            </div>
                            <MessageSources sources={job.progress?.draftSources} />
                          </div>
                        </article>
                      ) : null;
                      const waitCard = (() => {
                        if (waitsForWallet(job))
                          return (
                            <JobAccessPrompt
                              job={job}
                              reason={lastAsked ? { said: lastAsked } : undefined}
                              onChange={backgroundWork.reload}
                            />
                          );
                        if (job.status === 'waiting_review' && jobModuleProposal(job))
                          return <ModuleProposalCard job={job} inChat onChange={backgroundWork.reload} />;
                        if (jobPlanPreview(job)) return <TurnPlanCard job={job} onChanged={backgroundWork.reload} />;
                        if (jobReviews.length)
                          return (
                            <ReviewRequest
                              inChat
                              reviews={jobReviews}
                              onDecided={() => {
                                backgroundWork.reload();
                                void pendingReviews.refresh();
                              }}
                            />
                          );
                        if (job.status === 'waiting_review' && backgroundConnection.phase === 'connecting') {
                          return (
                            <span className="live-activity" role="status">
                              <LoaderCircle size={15} className="spin" />
                              <span>Loading your review…</span>
                            </span>
                          );
                        }
                        return (
                          <button className="live-activity" onClick={() => openActivity(job.id)}>
                            {job.status === 'waiting_permission' ? <Wallet size={15} /> : <Inbox size={15} />}
                            <span>
                              {job.status === 'waiting_permission' ? 'Review wallet access' : 'Review this save'}
                            </span>
                            <ArrowRight size={15} />
                          </button>
                        );
                      })();
                      return (
                        <Fragment key={job.id}>
                          {draftBubble}
                          {waitCard}
                        </Fragment>
                      );
                    })}
                  {!busy &&
                    passiveConversationReviews.map(reviews => (
                      <ReviewRequest
                        key={reviews[0]?.id ?? reviews[0]?.jobId}
                        inChat
                        reviews={reviews}
                        onDecided={() => {
                          backgroundWork.reload();
                          void pendingReviews.refresh();
                        }}
                      />
                    ))}
                </div>
              )}
              <div ref={messageEnd} />
            </div>

            {status?.connected && (
              <div className="composer-area">
                {showScroll && (
                  <button
                    className="scroll-bottom icon-button"
                    title="Jump to latest"
                    aria-label="Jump to latest"
                    onClick={() => {
                      userScrolled.current = false;
                      messageEnd.current?.scrollIntoView({ behavior: 'smooth' });
                    }}
                  >
                    <ArrowDown size={18} />
                  </button>
                )}
                {error && !(failedTurn?.reason === 'failed' && shownMessages.length > 0) && (
                  <div className="error-banner" role="alert">
                    <span>{error}</span>
                    <div>
                      {isTenantInactiveError(error, errorCode) && (
                        <button onClick={() => void disconnect()}>Disconnect</button>
                      )}
                      {isRenewalRequiredError(error, errorCode) && (
                        <button onClick={() => void renewBrowser()}>Renew access</button>
                      )}
                      {isEntitlementErrorCode(errorCode) && (
                        <button onClick={() => navigate('settings')}>Open Plan &amp; Credits</button>
                      )}
                      {browser.did && (
                        <button
                          type="button"
                          onClick={() =>
                            setFeedbackModal({
                              rating: 'down',
                              failure: {
                                source: 'error-banner',
                                ...(errorCode ? { errorCode } : {}),
                                errorMessage: error,
                                occurredAt: new Date().toISOString(),
                              },
                            })
                          }
                        >
                          Report issue
                        </button>
                      )}
                      {selected && !busy && (
                        <button onClick={() => void selectConversation(selected, true)}>Reload</button>
                      )}
                      <button aria-label="Dismiss error" onClick={clearAppError}>
                        <X size={15} />
                      </button>
                    </div>
                  </div>
                )}
                {backgroundConnection.phase === 'connecting' && shownMessages.length > 0 && (
                  <div className="notice-banner workspace-status-banner" role="status">
                    <LoaderCircle size={14} className="spin" aria-hidden="true" />
                    <span>{describeBackgroundStage(backgroundConnection.stage).title}</span>
                  </div>
                )}
                {serverStatus !== null && !status.inferenceReady && (
                  <div className="notice-banner" role="status">
                    Your wallet is connected, but Briand’s AI service isn’t available right now.
                  </div>
                )}
                {dataConnected &&
                  !attachmentsAllowed &&
                  !draftAttachments.length &&
                  messages.some(message => sanitizeAttachmentRefs(message.attachments).length > 0) && (
                    <div className="notice-banner renewal-banner">
                      <span>Allow attachment access to open the files in this chat.</span>
                      <button disabled={busy || enablingAttachments} onClick={() => void enableAttachments()}>
                        Enable attachments
                      </button>
                    </div>
                  )}
                {shareBanner && (
                  <div className="notice-banner share-banner" role="status">
                    <span>{shareBanner}</span>
                    <button type="button" aria-label="Dismiss notice" onClick={() => setShareBanner('')}>
                      <X size={14} />
                    </button>
                  </div>
                )}
                <form
                  className={`composer ${draggingFiles ? 'attachment-dragging' : ''} ${voice.phase !== 'idle' ? 'voice-active' : ''}`}
                  onSubmit={e => {
                    if (voice.phase !== 'idle') {
                      e.preventDefault();
                      return;
                    }
                    if (busy || conversationWork.length > 0) {
                      e.preventDefault();
                      void sendSteering();
                      return;
                    }
                    void send(e);
                  }}
                >
                  <AttachmentComposer
                    files={draftAttachments}
                    onRemove={id => void removeAttachment(id)}
                    disabled={busy || !!removingAttachment || voice.phase !== 'idle'}
                    authorized={attachmentsAllowed}
                    enabling={enablingAttachments}
                    onEnable={() => void enableAttachments()}
                    connected={dataConnected}
                    onQuickCapture={
                      dataConnected && attachmentsAllowed && draftAttachments.length > 0 && !busy
                        ? () => void send(undefined, undefined, undefined, undefined, { quickCapture: true })
                        : undefined
                    }
                  />
                  <VoiceDictationNotice message={voice.notice} onDismiss={voice.dismissNotice} />
                  <textarea
                    ref={composer}
                    aria-label="Message Briand"
                    placeholder={
                      voice.phase === 'recording'
                        ? 'Listening…'
                        : voice.phase === 'transcribing'
                          ? 'Transcribing…'
                          : busy || conversationWork.length > 0
                            ? 'Send guidance mid-flight (or press Stop)…'
                            : selected
                              ? 'Reply to Briand…'
                              : 'Ask Briand anything, or share something worth remembering…'
                    }
                    value={draft}
                    readOnly={voice.phase !== 'idle'}
                    onChange={e => setDraft(e.target.value)}
                    onPaste={pasteFiles}
                    onKeyDown={e => {
                      if (voice.phase !== 'idle') {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          if (voice.phase === 'recording') void voice.finish({ autoSubmit: true });
                        }
                        return;
                      }
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        if (busy || conversationWork.length > 0) void sendSteering();
                        else void send();
                      } else if (e.key === 'ArrowUp' && !draft && canManageChatTurns && lastUserMessageId) {
                        const lastUser = shownMessages.find(message => message.id === lastUserMessageId);
                        if (lastUser) {
                          e.preventDefault();
                          setEditingMessageId(lastUser.id);
                          setEditingDraft(lastUser.content);
                        }
                      }
                    }}
                    rows={1}
                    maxLength={24000}
                    disabled={loadingChat || (busy && !!draftAttachments.length)}
                  />
                  <div className="composer-bottom">
                    {voice.phase !== 'idle' ? (
                      <VoiceDictationBar
                        phase={voice.phase}
                        elapsedMs={voice.elapsedMs}
                        liveStreaming={voice.liveStreaming}
                        levelRef={voice.levelRef}
                        onCancel={voice.cancel}
                        onFinish={() => void voice.finish()}
                      />
                    ) : (
                      <>
                        <div className="composer-left-actions">
                          <AttachmentPicker
                            onFiles={addFiles}
                            disabled={busy || !!removingAttachment || enablingAttachments}
                          />
                        </div>
                        <div className="composer-right-actions">
                          {voice.available && !(busy || conversationWork.length > 0) && (
                            <VoiceDictationButton
                              disabled={loadingChat || enablingAttachments || !!removingAttachment}
                              onStart={() => void voice.start()}
                            />
                          )}
                          {busy || conversationWork.length > 0 ? (
                            <div className="composer-running-actions">
                              {draft.trim() && (activeJobId.current || conversationWork[0]?.id) && (
                                <button
                                  type="button"
                                  className="button secondary small composer-steer-btn"
                                  disabled={steerBusy}
                                  onClick={() => void sendSteering()}
                                >
                                  {steerBusy ? <LoaderCircle size={13} className="spin" /> : 'Steer'}
                                </button>
                              )}
                              <button
                                type="button"
                                className="send-button stop"
                                disabled={stopping}
                                aria-label="Stop response"
                                title="Stop response"
                                onClick={() => void stopTurn()}
                              >
                                <Square size={14} fill="currentColor" />
                              </button>
                            </div>
                          ) : dataConnected &&
                            !needsRenewal &&
                            status?.speechReady &&
                            status?.ttsReady &&
                            isVoiceCaptureSupported() &&
                            !draft.trim() &&
                            !draftAttachments.length ? (
                            <VoiceModeButton
                              disabled={loadingChat || enablingAttachments || !!removingAttachment}
                              onStart={openVoiceMode}
                            />
                          ) : (
                            <button
                              className="send-button"
                              type="submit"
                              disabled={
                                (!draft.trim() && !draftAttachments.length) ||
                                loadingChat ||
                                enablingAttachments ||
                                !!removingAttachment ||
                                (dataConnected && !!draftAttachments.length && !attachmentsAllowed)
                              }
                              aria-label={needsRenewal ? 'Renew wallet access to send' : 'Send message'}
                            >
                              <ArrowUp size={19} />
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </form>
                <p className="composer-footnote">
                  {browser.pendingSync ? (
                    <>
                      <ShieldCheck size={13} /> Waiting to sync with your Enbox Node.
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() =>
                          void browserData
                            .flushPending()
                            .then(() => refreshData())
                            .catch(error => setError(errorText(error)))
                        }
                      >
                        Sync now
                      </button>
                    </>
                  ) : (
                    <span>Enter to send · Shift + Enter for a new line</span>
                  )}
                </p>
              </div>
            )}
          </div>
          {detailsOpen && (
            <ResponseDetails
              runs={runs}
              activities={activities}
              focusedTraceId={focusedTraceId}
              memories={memories}
              activeApp={activeAppPane}
              onClearApp={() => setActiveAppPane(undefined)}
              onEditApp={(app, buildJobId) => setEditingAppPane({ app, buildJobId })}
              onCorrectMemory={async (memoryId, newContent) => {
                const { created, superseded } = await browserData.supersedeMemory(memoryId, {
                  content: newContent,
                  status: 'confirmed',
                  originClass: 'user',
                });
                setMemories(prev => {
                  if (!superseded || created.id === memoryId) {
                    return prev.map(m => (m.id === memoryId ? created : m));
                  }
                  return [created, ...prev.map(m => (m.id === memoryId ? superseded : m))];
                });
              }}
              onForgetMemory={memory => void forgetMemory(memory)}
              onOpenConversation={conversationId => void selectConversation(conversationId)}
              onOpenModule={openSavedModule}
              onUndoReceipt={async operationId => {
                await browserBackground.submit('capture.undo', { operationId }, `undo:${operationId}`);
                backgroundWork.reload();
              }}
              onShareFeedback={current && browser.did ? () => setFeedbackModal({ rating: 'note' }) : undefined}
              onClose={() => {
                setDetailsOpen(false);
                setFocusedTraceId(undefined);
              }}
            />
          )}
        </div>
      </main>

      {editingAppPane && browser.did && (
        <AppCreator
          owner={browser.did}
          draft={draftFromApp(editingAppPane.app)}
          context={editingAppPane.buildJobId ? { buildJobId: editingAppPane.buildJobId } : undefined}
          onClose={() => setEditingAppPane(undefined)}
          onCreated={() => {
            setEditingAppPane(undefined);
            backgroundWork.reload();
          }}
        />
      )}

      {voiceModeOpen && (
        <VoiceModeOverlay
          open={voiceModeOpen}
          voices={status?.ttsVoices ?? []}
          selectedVoice={activeTtsVoice}
          onSelectVoice={setStoredVoiceId}
          onTranscribe={handleVoiceTranscribe}
          onSynthesize={handleVoiceSynthesize}
          onRunTurn={(transcript, callbacks) =>
            send(undefined, transcript, undefined, { ...callbacks, voiceMode: true })
          }
          onStopTurn={stopTurn}
          onClose={() => setVoiceModeOpen(false)}
        />
      )}

      {feedbackModal && browser.did && (feedbackModal.conversation || current || feedbackModal.failure) && (
        <FeedbackDialog
          owner={browser.did}
          conversation={feedbackModal.conversation ?? current}
          messages={feedbackModal.messages ?? (feedbackModal.conversation ? undefined : current ? messages : undefined)}
          jobs={backgroundWork.jobs}
          briandVersion={serverStatus?.version}
          initialRating={feedbackModal.rating}
          targetMessageId={feedbackModal.targetMessageId}
          targetTraceId={feedbackModal.targetTraceId}
          failure={feedbackModal.failure}
          onSubmitted={record => setFeedbacks(prev => [record, ...prev])}
          onClose={() => setFeedbackModal(null)}
        />
      )}

      {importing && (
        <Modal
          title="Import past conversations"
          description="Bring your ChatGPT or Claude history into Briand."
          onClose={() => setImporting(false)}
          wide
        >
          <ConversationImport />
        </Modal>
      )}

      {editingMemory && (
        <Modal
          title="Edit memory"
          description="Update what Briand remembers across your chats and connected tools."
          onClose={() => setEditingMemory(null)}
        >
          <form className="edit-form" onSubmit={e => void saveMemory(e)}>
            <label htmlFor="memory-content">Memory</label>
            <textarea
              id="memory-content"
              value={editText}
              onChange={e => setEditText(e.target.value)}
              rows={5}
              maxLength={2000}
              autoFocus
            />
            <button className="button primary" disabled={memoryBusy || !editText.trim()}>
              {memoryBusy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />} Save memory
            </button>
          </form>
        </Modal>
      )}

      {purgePreview && (
        <Modal
          title="Forget and remove related items"
          description="Forgetting this also removes everything that was derived from it. Here is what will be cleared."
          onClose={() => setPurgePreview(null)}
        >
          <div className="purge-summary">
            <strong>{purgePreview.plan.summaryText}</strong>
          </div>
          {purgePreview.plan.derivedMemoryIds.length > 0 && (
            <div className="purge-list">
              <strong>Related memories ({purgePreview.plan.derivedMemoryIds.length}):</strong>
              <ul>
                {purgePreview.plan.derivedMemoryIds.map(id => (
                  <li key={id}>{memories.find(item => item.id === id)?.content || id}</li>
                ))}
              </ul>
            </div>
          )}
          {purgePreview.plan.workerNodeImpacts.length > 0 && (
            <div className="purge-list">
              <strong>Background workers:</strong>
              <ul>
                {purgePreview.plan.workerNodeImpacts.map(impact => (
                  <li key={impact.slotIndex}>
                    {impact.workerName} (Slot #{String(impact.slotIndex).padStart(2, '0')}): {impact.proposalsCount}{' '}
                    {impact.proposalsCount === 1 ? 'proposal' : 'proposals'}
                    {impact.contextScrubbed ? ' + active workspace summary' : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="modal-actions">
            <button className="button secondary" disabled={memoryBusy} onClick={() => setPurgePreview(null)}>
              Keep it
            </button>
            <button className="button destructive" disabled={memoryBusy} onClick={() => void confirmCleanForget()}>
              {memoryBusy ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />} Forget permanently
            </button>
          </div>
        </Modal>
      )}

      {disconnectWarning && (
        <Modal
          title="Unsynced changes on this device"
          description={disconnectWarning}
          onClose={() => {
            if (!disconnecting) setDisconnectWarning(null);
          }}
        >
          <p className="field-hint">
            If you disconnect now, any changes that haven’t synced to your Enbox Node yet will be cleared from this
            browser.
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="button secondary"
              disabled={disconnecting}
              onClick={() => setDisconnectWarning(null)}
            >
              Keep connected
            </button>
            <button
              type="button"
              className="button destructive"
              disabled={disconnecting}
              onClick={() => void disconnect(true)}
            >
              {disconnecting ? <LoaderCircle size={15} className="spin" /> : null} Disconnect anyway
            </button>
          </div>
        </Modal>
      )}

      {deleting && (
        <Modal
          title="Delete this conversation?"
          description={`“${deleting.title}” and its messages and unshared files will be removed from your Enbox Node. Memories are kept in Memory.`}
          closeDisabled={deletingBusy}
          onClose={() => {
            if (!deletingBusy) {
              setDeleting(null);
              setDeletingError('');
            }
          }}
        >
          <p className="field-hint">Deleted chats won’t reappear on your other devices.</p>
          {deletingError && (
            <p className="inline-error" role="alert">
              {deletingError}
            </p>
          )}
          <div className="modal-actions">
            <button
              className="button secondary"
              disabled={deletingBusy}
              onClick={() => {
                setDeleting(null);
                setDeletingError('');
              }}
            >
              Keep it
            </button>
            <button className="button destructive" disabled={deletingBusy} onClick={() => void deleteConversation()}>
              {deletingBusy ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />}{' '}
              {deletingBusy ? 'Deleting…' : 'Delete conversation'}
            </button>
          </div>
        </Modal>
      )}

      {renaming && (
        <Modal title="Rename conversation" onClose={() => setRenaming(false)}>
          <form className="edit-form" onSubmit={e => void renameConversation(e)}>
            <label htmlFor="conversation-title">Conversation title</label>
            <input
              id="conversation-title"
              value={newTitle}
              onChange={e => setNewTitle(e.target.value)}
              maxLength={120}
              autoFocus
            />
            <button className="button primary" disabled={!newTitle.trim()}>
              Save title <Check size={15} />
            </button>
          </form>
        </Modal>
      )}

      {mcpApprovalOpen && (linkedDraft || savedDraftModule) && (
        <Modal
          title={savedDraftModule ? 'Record saved' : 'Review this save'}
          description={
            savedDraftModule
              ? undefined
              : 'A connected tool prepared this record. Check the fields, then save it to your Enbox Node or decline.'
          }
          onClose={() => {
            setMcpApprovalOpen(false);
            setMcpApprovalError('');
          }}
        >
          {savedDraftModule ? (
            <>
              <p>Saved to {savedDraftModule}.</p>
              <div className="modal-actions">
                <button className="button primary" onClick={() => setMcpApprovalOpen(false)}>
                  Done
                </button>
              </div>
            </>
          ) : (
            linkedDraft && (
              <>
                <h3 className="save-card-title">
                  <Database size={16} /> {findDirectoryBundle(linkedDraft.protocol)?.label || linkedDraft.protocol}
                </h3>
                <dl className="kv draft-fields">
                  {Object.entries(linkedDraft.data).map(([field, value]) => (
                    <Fragment key={field}>
                      <dt>{field}</dt>
                      <dd>{typeof value === 'object' ? JSON.stringify(value) : String(value ?? '')}</dd>
                    </Fragment>
                  ))}
                </dl>
                {mcpApprovalError && (
                  <p className="inline-error" role="alert">
                    {mcpApprovalError}
                  </p>
                )}
                <div className="modal-actions">
                  <button
                    className="button secondary"
                    disabled={mcpApproving}
                    onClick={() => void resolveLinkedDraft(false)}
                  >
                    Decline
                  </button>
                  <button
                    className="button primary"
                    disabled={mcpApproving}
                    onClick={() => void resolveLinkedDraft(true)}
                  >
                    {mcpApproving ? 'Working…' : 'Save record'}
                  </button>
                </div>
              </>
            )
          )}
        </Modal>
      )}

      {profileWizardMode && browser.did && (
        <Suspense fallback={null}>
          <ProfileWizard
            ownerDid={browser.did}
            mode={profileWizardMode}
            initialProfile={userProfile}
            onSaved={saved => {
              setUserProfile(saved);
              setProfileWizardMode(null);
              void refreshData().catch(() => {});
              setProtocolRevision(value => value + 1);
            }}
            onClose={() => {
              if (profileWizardMode === 'onboarding' && browser.did) {
                void markProfileOnboardingSeen(browser.did);
              }
              setProfileWizardMode(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
