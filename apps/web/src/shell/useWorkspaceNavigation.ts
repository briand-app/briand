import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { Conversation } from '../api';
import { initialView } from './Sidebar';
import type { ActiveAppPane, EditingAppPane, UrlLocators, WorkspaceView } from './types';

const VIEW_LOCATORS: Record<WorkspaceView, readonly string[]> = {
  chat: ['conversation', 'message'],
  activity: ['job', 'receipt', 'tab'],
  memory: ['memory', 'review'],
  data: ['module', 'record', 'path', 'parent'],
  apps: ['app', 'version', 'job'],
  connections: [],
  search: [],
  settings: [],
};

const ALL_URL_LOCATORS = [...new Set(Object.values(VIEW_LOCATORS).flat())];

const LOCATOR_PARAMS: ReadonlyArray<readonly [Exclude<keyof UrlLocators, 'view'>, string]> = [
  ['jobId', 'job'],
  ['receiptId', 'receipt'],
  ['memoryId', 'memory'],
  ['reviewId', 'review'],
  ['moduleUri', 'module'],
  ['recordId', 'record'],
  ['recordPath', 'path'],
  ['recordParent', 'parent'],
  ['conversationId', 'conversation'],
  ['messageId', 'message'],
];

function clearUrlLocators(url: URL, keep: readonly string[] = []): void {
  const kept = new Set(keep);
  for (const key of ALL_URL_LOCATORS) {
    if (!kept.has(key)) url.searchParams.delete(key);
  }
}

function parseUrlLocators(): UrlLocators {
  const params = new URLSearchParams(window.location.search);
  const view = initialView();
  const allowed = new Set(VIEW_LOCATORS[view]);
  const read = (param: string) => (allowed.has(param) ? params.get(param)?.trim() || undefined : undefined);
  return {
    view,
    jobId: read('job'),
    receiptId: read('receipt'),
    memoryId: read('memory'),
    reviewId: read('review'),
    moduleUri: read('module'),
    recordId: read('record'),
    recordPath: read('path'),
    recordParent: read('parent'),
    conversationId: read('conversation'),
    messageId: read('message'),
  };
}

function keepViewLocators(prev: UrlLocators, view: WorkspaceView): UrlLocators {
  const allowed = new Set(VIEW_LOCATORS[view]);
  const next: UrlLocators = { view };
  for (const [key, param] of LOCATOR_PARAMS) {
    if (allowed.has(param) && prev[key] !== undefined) next[key] = prev[key];
  }
  return next;
}

function syncActiveAppPane(pane: ActiveAppPane, jobs: readonly BackgroundJob[]): ActiveAppPane | undefined {
  const latestOf = (
    kind: 'apps.build' | 'apps.publish',
    match: (res: Record<string, unknown>, job: BackgroundJob) => boolean,
  ) =>
    jobs
      .filter(j => j.kind === kind && j.status === 'succeeded' && isRecord(j.result) && match(j.result, j))
      .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt))[0];

  const latestBuild = latestOf('apps.build', (res, job) => {
    const app = isRecord(res.app) ? res.app : undefined;
    return (
      app?.appId === pane.appId &&
      typeof res.versionId === 'string' &&
      Boolean(pane.openedAt && (job.updatedAt || job.createdAt) > pane.openedAt)
    );
  });
  const latestPublish = latestOf('apps.publish', res => {
    const app = isRecord(res.app) ? res.app : undefined;
    const pub = isRecord(res.publication) ? res.publication : undefined;
    const url = typeof app?.publishedUrl === 'string' ? app.publishedUrl : typeof pub?.url === 'string' ? pub.url : '';
    return (app?.appId === pane.appId || pub?.appId === pane.appId) && url.startsWith('https://');
  });

  const buildRes = latestBuild && isRecord(latestBuild.result) ? latestBuild.result : undefined;
  const pubRes = latestPublish && isRecord(latestPublish.result) ? latestPublish.result : undefined;
  const pubApp = pubRes && isRecord(pubRes.app) ? pubRes.app : undefined;
  const pubInfo = pubRes && isRecord(pubRes.publication) ? pubRes.publication : undefined;

  const versionId = typeof buildRes?.versionId === 'string' ? buildRes.versionId : pane.versionId;
  const publishedUrl =
    (typeof pubApp?.publishedUrl === 'string' && pubApp.publishedUrl) ||
    (typeof pubInfo?.url === 'string' && pubInfo.url) ||
    pane.publishedUrl;
  const publishedVersion =
    (typeof pubApp?.publishedVersion === 'string' && pubApp.publishedVersion) ||
    (typeof pubInfo?.versionId === 'string' && pubInfo.versionId) ||
    pane.publishedVersion;

  if (
    versionId === pane.versionId &&
    publishedUrl === pane.publishedUrl &&
    publishedVersion === pane.publishedVersion
  ) {
    return undefined;
  }
  const editableApp =
    buildRes && isRecord(buildRes.app) && isRecord(buildRes.app.manifest)
      ? (buildRes.app as unknown as PersonalApp)
      : pane.editableApp;
  return {
    ...pane,
    versionId,
    publishedUrl,
    publishedVersion,
    editableApp,
    ...(latestBuild
      ? { buildJobId: latestBuild.id, openedAt: latestBuild.updatedAt || latestBuild.createdAt || pane.openedAt }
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

  const [locators, setLocators] = useState<UrlLocators>(parseUrlLocators);
  const workspaceView = locators.view;
  const conversationLink = useRef<string | null>(locators.conversationId ?? null);
  const suppressHistoryRef = useRef(false);
  const [popSeq, setPopSeq] = useState(0);
  const prevWorkspaceViewRef = useRef<WorkspaceView>(workspaceView);

  const setWorkspaceView = useCallback((view: WorkspaceView) => {
    setLocators(prev => (prev.view === view ? prev : keepViewLocators(prev, view)));
  }, []);

  const setLocator = useCallback(<K extends Exclude<keyof UrlLocators, 'view'>>(key: K, value: UrlLocators[K]) => {
    setLocators(prev => (prev[key] === value ? prev : { ...prev, [key]: value }));
  }, []);

  const setFocusedMemoryId = useCallback((v: string | undefined) => setLocator('memoryId', v), [setLocator]);
  const setFocusedReviewId = useCallback((v: string | undefined) => setLocator('reviewId', v), [setLocator]);
  const setFocusedModuleUri = useCallback((v: string | undefined) => setLocator('moduleUri', v), [setLocator]);
  const setFocusedRecordId = useCallback((v: string | undefined) => setLocator('recordId', v), [setLocator]);
  const setFocusedRecordPath = useCallback((v: string | undefined) => setLocator('recordPath', v), [setLocator]);
  const setFocusedRecordParent = useCallback((v: string | undefined) => setLocator('recordParent', v), [setLocator]);
  const setFocusedMessageId = useCallback((v: string | undefined) => setLocator('messageId', v), [setLocator]);
  const setPendingConversationId = useCallback(
    (v: string | undefined) => setLocator('conversationId', v),
    [setLocator],
  );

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
    if (suppressHistoryRef.current) {
      suppressHistoryRef.current = false;
      return;
    }
    const url = new URL(window.location.href);
    const target = url.searchParams.get('view');
    if (workspaceView === target || (!target && workspaceView === 'chat')) return;
    clearUrlLocators(url, workspaceView === 'apps' ? [] : VIEW_LOCATORS[workspaceView]);
    if (workspaceView === 'chat') url.searchParams.delete('view');
    else url.searchParams.set('view', workspaceView);
    pushOrReplaceUrl(url, prev !== workspaceView ? 'push' : 'replace');
  }, [workspaceView, popSeq, pushOrReplaceUrl]);

  const navigateTo = useCallback(
    (
      next: UrlLocators,
      options?: { extraParams?: Record<string, string | undefined>; mode?: 'push' | 'replace'; clearAppPane?: boolean },
    ) => {
      if (next.view !== 'chat') bridgeRef.current?.onStopReadAloud();
      const url = new URL(window.location.href);
      clearUrlLocators(url);
      if (next.view === 'chat') url.searchParams.delete('view');
      else url.searchParams.set('view', next.view);
      for (const [key, param] of LOCATOR_PARAMS) {
        if (next[key]) url.searchParams.set(param, next[key]!);
      }
      if (options?.extraParams) {
        for (const [param, value] of Object.entries(options.extraParams)) {
          if (value) url.searchParams.set(param, value);
        }
      }
      pushOrReplaceUrl(url, options?.mode ?? 'push');
      setLocators(next);
      setDetailsOpen(false);
      if (options?.clearAppPane !== false) setActiveAppPane(undefined);
      setSidebar(false);
    },
    [bridgeRef, pushOrReplaceUrl],
  );

  const openActivity = useCallback(
    (jobId?: string) => navigateTo({ view: 'activity', ...(jobId ? { jobId } : {}) }),
    [navigateTo],
  );

  const openApp = useCallback(
    (appId: string) => navigateTo({ view: 'apps' }, { extraParams: { app: appId } }),
    [navigateTo],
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
    [bridgeRef, openActivity, setWorkspaceView],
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
    (moduleUri: string) => navigateTo({ view: 'data', moduleUri }, { clearAppPane: false }),
    [navigateTo],
  );

  const openModuleRecord = useCallback(
    (target: { moduleUri: string; recordId: string; path?: string; parentContextId?: string }) =>
      navigateTo(
        {
          view: 'data',
          moduleUri: target.moduleUri,
          recordId: target.recordId,
          ...(target.path ? { recordPath: target.path } : {}),
          ...(target.parentContextId ? { recordParent: target.parentContextId } : {}),
        },
        { clearAppPane: false },
      ),
    [navigateTo],
  );

  const rememberConversation = useCallback(
    (id: string | null, options?: { messageId?: string; mode?: 'push' | 'replace' }) => {
      const url = new URL(window.location.href);
      if (id) {
        clearUrlLocators(url, ['conversation', 'message']);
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
      setLocators(next);
      setPopSeq(n => n + 1);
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
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [bridgeRef]);

  // Auto-refresh the open live app split pane when a newer rebuild or publish completes for that app.
  useEffect(() => {
    if (!activeAppPane) return;
    const updated = syncActiveAppPane(activeAppPane, jobs);
    if (updated) setActiveAppPane(prev => (prev && prev.appId === activeAppPane.appId ? updated : prev));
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
    setLocators({ view: 'chat' });
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('view');
    clearUrlLocators(cleanUrl);
    window.history.replaceState(null, '', cleanUrl);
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
    dataOpen: workspaceView === 'data',
    appsOpen: workspaceView === 'apps',
    inboxOpen: workspaceView === 'activity',
    focusedJobId: locators.jobId,
    focusedReceiptId: locators.receiptId,
    focusedMemoryId: locators.memoryId,
    setFocusedMemoryId,
    focusedReviewId: locators.reviewId,
    setFocusedReviewId,
    focusedModuleUri: locators.moduleUri,
    setFocusedModuleUri,
    focusedRecordId: locators.recordId,
    setFocusedRecordId,
    focusedRecordPath: locators.recordPath,
    setFocusedRecordPath,
    focusedRecordParent: locators.recordParent,
    setFocusedRecordParent,
    focusedMessageId: locators.messageId,
    setFocusedMessageId,
    pendingConversationId: locators.conversationId,
    setPendingConversationId,
    conversationLink,
    pushOrReplaceUrl,
    navigateTo,
    openActivity,
    openApp,
    navigate,
    openSavedModule,
    openModuleRecord,
    rememberConversation,
    resetForOwnerSwitch,
    clearOnDisconnect,
  };
}
