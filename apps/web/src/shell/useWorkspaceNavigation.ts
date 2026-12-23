import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { Conversation } from '../api';
import { initialView } from './Sidebar';
import type { ActiveAppPane, EditingAppPane, UrlLocators, WorkspaceView } from './types';

function parseUrlLocators(): UrlLocators {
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
}

function nextActiveAppPaneFromJobs(
  activeAppPane: ActiveAppPane,
  jobs: readonly BackgroundJob[],
): ActiveAppPane | undefined {
  const openedAt = activeAppPane.openedAt || '';
  const latestBuild = jobs
    .filter(job => {
      if (job.kind !== 'apps.build' || job.status !== 'succeeded' || !isRecord(job.result)) return false;
      const appObj = isRecord(job.result.app) ? job.result.app : undefined;
      if (appObj?.appId !== activeAppPane.appId || typeof job.result.versionId !== 'string') return false;
      const finishedAt = job.updatedAt || job.createdAt || '';
      return Boolean(openedAt && finishedAt > openedAt);
    })
    .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt))[0];

  const latestPublish = jobs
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
    nextVersionId === activeAppPane.versionId &&
    nextPublishedUrl === activeAppPane.publishedUrl &&
    nextPublishedVersion === activeAppPane.publishedVersion
  ) {
    return undefined;
  }

  return {
    ...activeAppPane,
    versionId: nextVersionId,
    publishedUrl: nextPublishedUrl,
    publishedVersion: nextPublishedVersion,
    editableApp: buildApp ?? activeAppPane.editableApp,
    ...(latestBuild
      ? {
          buildJobId: latestBuild.id,
          openedAt: latestBuild.updatedAt || latestBuild.createdAt || activeAppPane.openedAt,
        }
      : {}),
  };
}

export interface WorkspaceNavigationBridge {
  onStopReadAloud: () => void;
  getConversations: () => readonly Conversation[];
  onSelectConversation: (
    id: string | null,
    force?: boolean,
    options?: { keepMessageFocus?: boolean; messageId?: string; historyMode?: 'push' | 'replace' },
  ) => void;
  onClearSelectedChat: () => void;
}

export interface UseWorkspaceNavigationOptions {
  jobs: readonly BackgroundJob[];
  bridgeRef: RefObject<WorkspaceNavigationBridge | null>;
}

export type WorkspaceNavigationController = ReturnType<typeof useWorkspaceNavigation>;

export function useWorkspaceNavigation({ jobs, bridgeRef }: UseWorkspaceNavigationOptions) {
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

  const closeSidebar = useCallback(() => {
    setSidebar(false);
    menuButton.current?.focus();
  }, []);

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [activeAppPane, setActiveAppPane] = useState<ActiveAppPane | undefined>(undefined);
  const activeAppPaneRef = useRef(activeAppPane);
  activeAppPaneRef.current = activeAppPane;
  const closeAppPane = useCallback((appId?: string) => {
    if (appId && activeAppPaneRef.current?.appId !== appId) return;
    setActiveAppPane(undefined);
    setDetailsOpen(false);
  }, []);
  const [editingAppPane, setEditingAppPane] = useState<EditingAppPane | undefined>(undefined);
  const [focusedTraceId, setFocusedTraceId] = useState<string | undefined>(undefined);
  const [importing, setImporting] = useState(false);

  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>(initialView);
  const dataOpen = workspaceView === 'data';
  const appsOpen = workspaceView === 'apps';
  const inboxOpen = workspaceView === 'activity';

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
  const conversationLink = useRef<string | null>(initialLocators.conversationId ?? null);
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

  const openActivity = useCallback(
    (jobId?: string) => {
      bridgeRef.current?.onStopReadAloud();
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
    },
    [bridgeRef, pushOrReplaceUrl],
  );

  const navigate = useCallback(
    (view: WorkspaceView) => {
      if (view === 'activity') {
        openActivity();
        return;
      }
      if (view !== 'chat') bridgeRef.current?.onStopReadAloud();
      setDetailsOpen(false);
      setActiveAppPane(undefined);
      setSidebar(false);
      setWorkspaceView(view);
    },
    [bridgeRef, openActivity],
  );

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

  const openSavedModule = useCallback(
    (module: string) => {
      bridgeRef.current?.onStopReadAloud();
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
      setDetailsOpen(false);
      setWorkspaceView('data');
      setSidebar(false);
    },
    [bridgeRef, pushOrReplaceUrl],
  );

  const openModuleRecord = useCallback(
    (target: { moduleUri: string; recordId: string; path?: string; parentContextId?: string }) => {
      bridgeRef.current?.onStopReadAloud();
      const url = new URL(window.location.href);
      url.searchParams.set('view', 'data');
      url.searchParams.set('module', target.moduleUri);
      url.searchParams.set('record', target.recordId);
      if (target.path) url.searchParams.set('path', target.path);
      else url.searchParams.delete('path');
      if (target.parentContextId) url.searchParams.set('parent', target.parentContextId);
      else url.searchParams.delete('parent');
      for (const k of ['job', 'receipt', 'memory', 'review', 'conversation', 'message', 'app', 'version']) {
        url.searchParams.delete(k);
      }
      pushOrReplaceUrl(url, 'push');
      setFocusedModuleUri(target.moduleUri);
      setFocusedRecordId(target.recordId);
      setFocusedRecordPath(target.path);
      setFocusedRecordParent(target.parentContextId);
      setDetailsOpen(false);
      setWorkspaceView('data');
      setSidebar(false);
    },
    [bridgeRef, pushOrReplaceUrl],
  );

  const rememberConversation = useCallback(
    (id: string | null, options?: { messageId?: string; mode?: 'push' | 'replace' }) => {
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
    },
    [pushOrReplaceUrl],
  );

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
        const conversations = bridgeRef.current?.getConversations() ?? [];
        if (next.conversationId && conversations.some(c => c.id === next.conversationId)) {
          bridgeRef.current?.onSelectConversation(next.conversationId, false, {
            keepMessageFocus: true,
            historyMode: 'replace',
          });
        } else {
          bridgeRef.current?.onClearSelectedChat();
        }
      }
      queueMicrotask(() => {
        suppressHistoryRef.current = false;
      });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [bridgeRef]);

  // Auto-refresh the open live app split pane when a newer rebuild or publish completes for that app.
  useEffect(() => {
    if (!activeAppPane) return;
    const updated = nextActiveAppPaneFromJobs(activeAppPane, jobs);
    if (!updated) return;
    setActiveAppPane(prev =>
      prev && prev.appId === activeAppPane.appId
        ? {
            ...prev,
            versionId: updated.versionId,
            publishedUrl: updated.publishedUrl,
            publishedVersion: updated.publishedVersion,
            editableApp: updated.editableApp ?? prev.editableApp,
            ...(updated.buildJobId !== activeAppPane.buildJobId
              ? { buildJobId: updated.buildJobId, openedAt: updated.openedAt ?? prev.openedAt }
              : {}),
          }
        : prev,
    );
  }, [jobs, activeAppPane]);

  const resetForOwnerSwitch = useCallback((hadPreviousOwner: boolean) => {
    setDetailsOpen(false);
    setActiveAppPane(undefined);
    setEditingAppPane(undefined);
    setFocusedTraceId(undefined);
    setImporting(false);
    // Initial wallet restoration can finish after a collection link renders.
    // Leave that destination in place. Clear it when leaving an actual owner.
    if (!hadPreviousOwner) return;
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
  }, []);

  const clearOnDisconnect = useCallback(() => {
    resetForOwnerSwitch(true);
  }, [resetForOwnerSwitch]);

  return {
    sidebar,
    setSidebar,
    sidebarClose,
    menuButton,
    closeSidebar,
    detailsOpen,
    setDetailsOpen,
    activeAppPane,
    setActiveAppPane,
    closeAppPane,
    editingAppPane,
    setEditingAppPane,
    focusedTraceId,
    setFocusedTraceId,
    importing,
    setImporting,
    workspaceView,
    setWorkspaceView,
    dataOpen,
    appsOpen,
    inboxOpen,
    focusedJobId,
    focusedReceiptId,
    focusedMemoryId,
    setFocusedMemoryId,
    focusedReviewId,
    setFocusedReviewId,
    focusedModuleUri,
    setFocusedModuleUri,
    focusedRecordId,
    setFocusedRecordId,
    focusedRecordPath,
    setFocusedRecordPath,
    focusedRecordParent,
    setFocusedRecordParent,
    focusedMessageId,
    setFocusedMessageId,
    pendingConversationId,
    setPendingConversationId,
    conversationLink,
    pushOrReplaceUrl,
    openActivity,
    navigate,
    openSavedModule,
    openModuleRecord,
    rememberConversation,
    resetForOwnerSwitch,
    clearOnDisconnect,
  };
}
