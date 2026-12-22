import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type RefObject,
} from 'react';
import { isActiveMemory, resolveMemorySet } from '@briand/shared/memory';
import type { PurgePreviewPlan } from '@briand/shared/purge-plan';
import type { Conversation, Memory, Message, ProtocolAction } from '../api';
import { confirmPreparedConnectorDraft, gatewayApi } from '../approval-service';
import { findDirectoryBundle } from '../browser-protocols';
import { watchChanges } from '../change-stream';
import { browserData, browserProtocols } from '../enbox-client';
import { errorText } from '../error-text';
import { fetchRemoteInboxSnapshot, type PreparedConnectorModuleDraft } from '../inbox-service';
import type { IndexHit } from '../memory-index';
import { actionRecords } from '../chat/MessageActions';
import { executeCleanForget, previewCleanForget } from '../purge-service';
import {
  clearPendingRecordWorkflow,
  loadPendingRecordWorkflow,
  savePendingRecordWorkflow,
  toResumedProtocolAction,
} from '../record-workflow';
import { useReviews } from '../inbox/ReviewRequest';
import { useBackgroundJobs } from '../use-background-jobs';
import type { PrimaryView, PurgePreviewState, RemoteInboxCounts, WorkspaceView } from './types';

function mergeSupersededMemory(
  list: Memory[],
  targetId: string,
  created: Memory,
  superseded: Memory | undefined,
): Memory[] {
  if (!superseded || created.id === targetId) {
    return list.map(m => (m.id === targetId ? created : m));
  }
  return [created, ...list.map(m => (m.id === targetId ? superseded : m))];
}

export interface WorkspaceDataBridge {
  onError: (message: string) => void;
  onSetDetailsOpen: (open: boolean) => void;
  onSetWorkspaceView: (view: WorkspaceView) => void;
  onNavigate: (view: PrimaryView) => void;
  onSelectConversation: (id: string | null) => void;
  onSetMessages: (messages: Message[]) => void;
  getActiveChat: () => { selected: string | null; busy: boolean };
}

export type WorkspaceDataController = ReturnType<typeof useWorkspaceData>;

export function useWorkspaceData(bridgeRef: RefObject<WorkspaceDataBridge | null>) {
  const browser = useSyncExternalStore(browserData.subscribe, browserData.getSnapshot, browserData.getSnapshot);
  // A wallet approval for one more collection passes through "connecting" with the same identity. The work
  // on screen stays as it is meanwhile: dropping it would unmount the card that asked for the approval.
  const dataConnected = !!browser.did && (browser.phase === 'connected' || browser.phase === 'connecting');
  const backgroundWork = useBackgroundJobs(browser.did, dataConnected);
  const pendingReviews = useReviews(browser.did, dataConnected);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [dataLoadedOwner, setDataLoadedOwner] = useState<string | null>(null);
  const dataSyncedForOwner = Boolean(browser.did && dataLoadedOwner === browser.did && !loadingData);
  const dataGeneration = useRef(0);

  const [remoteInboxCounts, setRemoteInboxCounts] = useState<RemoteInboxCounts>({
    remoteTotal: 0,
    connectorMemoryIds: [],
  });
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
  const [purgePreview, setPurgePreview] = useState<PurgePreviewState | null>(null);

  const bumpProtocolRevision = useCallback(() => setProtocolRevision(value => value + 1), []);
  const bumpDataGeneration = useCallback(() => {
    dataGeneration.current++;
  }, []);

  const clearDataEditor = useCallback(() => {
    setDataEditorModule(undefined);
    setProtocolAction(null);
  }, []);

  const updateRemoteInboxCounts = useCallback((next: RemoteInboxCounts) => {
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
          const activeSelected = bridgeRef.current?.getActiveChat().selected ?? null;
          if (activeSelected) {
            if (!list.some(c => c.id === activeSelected)) {
              bridgeRef.current?.onSelectConversation(null);
              return;
            }
            return browserData.messages(activeSelected, snap.did).then(msgs => bridgeRef.current?.onSetMessages(msgs));
          }
        })
        .catch(() => {});
    };
    window.addEventListener('enbox:conversations-updated', onConversationsUpdated);
    return () => window.removeEventListener('enbox:conversations-updated', onConversationsUpdated);
  }, [bridgeRef]);

  const resolveLinkedDraft = useCallback(
    async (approve: boolean) => {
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
    },
    [linkedDraft, mcpApproving, refreshInboxBadge],
  );

  const handleInboxPendingCountChange = useCallback(
    (_count: number, remoteCounts?: RemoteInboxCounts) => {
      if (remoteCounts) updateRemoteInboxCounts(remoteCounts);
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
    const active = bridgeRef.current?.getActiveChat();
    if (active?.selected && !active.busy) {
      void browserData
        .messages(active.selected, owner)
        .then(records => {
          if (browserData.getSnapshot().did === owner) bridgeRef.current?.onSetMessages(records);
        })
        .catch(() => {});
    }
  }, [backgroundWork.jobs, browser.did, refreshData, bridgeRef]);

  const resumePendingWorkflow = useCallback(
    async (expectedOwner?: string) => {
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
        bridgeRef.current?.onSetDetailsOpen(false);
        setProtocolAction(toResumedProtocolAction(wf));
        bridgeRef.current?.onSetWorkspaceView('data');
      } catch {
        /* Retain pending workflow if describe transiently fails. */
      }
    },
    [bridgeRef],
  );

  const openIndexedSource = useCallback(
    async (hit: IndexHit) => {
      const owner = browserData.getSnapshot().did;
      if (!owner) return;
      if (hit.conversationId) {
        bridgeRef.current?.onSelectConversation(hit.conversationId);
        bridgeRef.current?.onSetDetailsOpen(false);
        return;
      }
      try {
        const bundles = await browserData.approvedBundles();
        if (browserData.getSnapshot().did !== owner) return;
        const bundle = findDirectoryBundle(hit.protocol, bundles);
        if (!bundle) {
          bridgeRef.current?.onNavigate('memory');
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
        bridgeRef.current?.onSetWorkspaceView('data');
        bridgeRef.current?.onSetDetailsOpen(false);
      } catch (error) {
        if (browserData.getSnapshot().did === owner) bridgeRef.current?.onError(errorText(error));
      }
    },
    [bridgeRef],
  );

  const openModuleFromInbox = useCallback(
    async (protocolIdOrUri?: string) => {
      bridgeRef.current?.onSetDetailsOpen(false);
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
      bridgeRef.current?.onSetWorkspaceView('data');
    },
    [bridgeRef],
  );

  /** Open a proposed record in the data editor. */
  const editActionInData = useCallback(
    (action: ProtocolAction) => {
      setProtocolAction(action);
      bridgeRef.current?.onSetWorkspaceView('data');
    },
    [bridgeRef],
  );

  /** Open an action that needs wallet approval, remembering its draft so it resumes after approval. */
  const reviewActionInData = useCallback(
    (action: ProtocolAction) => {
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
    },
    [browser.did, editActionInData],
  );

  const approveAndSaveModuleAction = useCallback(
    async (action: ProtocolAction) => {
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
        const owner = browserData.getSnapshot().did;
        if (owner) {
          await clearPendingRecordWorkflow(browserData, owner).catch(() => {});
        }

        setApprovedModuleActionIds(prev => ({ ...prev, [action.id]: true }));
        setProtocolRevision(v => v + 1);
        await refreshData();
      } catch (e) {
        bridgeRef.current?.onError(errorText(e));
      } finally {
        setApprovingModuleActionId(null);
      }
    },
    [approvingModuleActionId, bridgeRef, refreshData],
  );

  const saveMemory = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!editingMemory || !editText.trim()) return;
      setMemoryBusy(true);
      try {
        const { created, superseded } = await browserData.supersedeMemory(editingMemory.id, {
          content: editText.trim(),
          status: 'confirmed',
          originClass: 'user',
        });
        setMemories(prev => mergeSupersededMemory(prev, editingMemory.id, created, superseded));
        setEditingMemory(null);
      } catch (err) {
        bridgeRef.current?.onError(errorText(err));
      } finally {
        setMemoryBusy(false);
      }
    },
    [bridgeRef, editText, editingMemory],
  );

  const correctMemory = useCallback(async (memoryId: string, newContent: string) => {
    const { created, superseded } = await browserData.supersedeMemory(memoryId, {
      content: newContent,
      status: 'confirmed',
      originClass: 'user',
    });
    setMemories(prev => mergeSupersededMemory(prev, memoryId, created, superseded));
  }, []);

  // Callers that render their own error state (e.g. the Review Inbox) pass `rethrow` so a
  // failed write is reported where the user is looking instead of in the hidden chat view.
  const confirmMemory = useCallback(
    async (memory: Memory, options?: { rethrow?: boolean }) => {
      setMemoryBusy(true);
      try {
        const updated = await browserData.confirmMemory(memory.id);
        setMemories(prev => prev.map(m => (m.id === memory.id ? updated : m)));
      } catch (e) {
        if (options?.rethrow) throw e;
        bridgeRef.current?.onError(errorText(e));
      } finally {
        setMemoryBusy(false);
      }
    },
    [bridgeRef],
  );

  const hideMemory = useCallback(
    async (memory: Memory, options?: { rethrow?: boolean }) => {
      setMemoryBusy(true);
      try {
        const updated = await browserData.hideMemory(memory.id);
        setMemories(prev => prev.map(m => (m.id === memory.id ? updated : m)));
      } catch (e) {
        if (options?.rethrow) throw e;
        bridgeRef.current?.onError(errorText(e));
      } finally {
        setMemoryBusy(false);
      }
    },
    [bridgeRef],
  );

  const applyCleanForgetPlan = useCallback(
    async (plan: PurgePreviewPlan) => {
      await executeCleanForget(plan, browser.did);
      const removedIds = new Set(plan.allMemoryIds);
      setMemories(prev => prev.filter(m => !removedIds.has(m.id)));
    },
    [browser.did],
  );

  const forgetMemory = useCallback(
    async (memory: Memory) => {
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
        bridgeRef.current?.onError(errorText(e));
      } finally {
        setMemoryBusy(false);
      }
    },
    [applyCleanForgetPlan, bridgeRef, browser.did],
  );

  const confirmCleanForget = useCallback(async () => {
    if (!purgePreview) return;
    setMemoryBusy(true);
    try {
      await applyCleanForgetPlan(purgePreview.plan);
      setPurgePreview(null);
    } catch (e) {
      bridgeRef.current?.onError(errorText(e));
    } finally {
      setMemoryBusy(false);
    }
  }, [applyCleanForgetPlan, bridgeRef, purgePreview]);

  const clearLoadedRecords = useCallback(() => {
    setConversations([]);
    setMemories([]);
  }, []);

  const clearOnDisconnect = useCallback(() => {
    setConversations([]);
    setMemories([]);
    setRemoteInboxCounts({ remoteTotal: 0, connectorMemoryIds: [] });
  }, []);

  const resetForOwnerSwitch = useCallback(
    (hadPreviousOwner: boolean) => {
      dataGeneration.current++;
      clearOnDisconnect();
      if (hadPreviousOwner) setDataLoadedOwner(null);
      setProtocolAction(null);
      setDataEditorModule(undefined);
      setEditingMemory(null);
      setLoadingData(false);
    },
    [clearOnDisconnect],
  );

  return {
    conversations,
    setConversations,
    memories,
    setMemories,
    loadingData,
    dataSyncedForOwner,
    backgroundWork,
    pendingReviews,
    remoteInboxCounts,
    linkedDraft,
    mcpApprovalOpen,
    setMcpApprovalOpen,
    mcpApproving,
    savedDraftModule,
    mcpApprovalError,
    setMcpApprovalError,
    resolveLinkedDraft,
    handleInboxPendingCountChange,
    refreshInboxBadge,
    memoriesToReview,
    totalPendingInbox,
    approvingModuleActionId,
    approvedModuleActionIds,
    protocolRevision,
    setProtocolRevision,
    bumpProtocolRevision,
    protocolAction,
    setProtocolAction,
    dataEditorModule,
    setDataEditorModule,
    clearDataEditor,
    editingMemory,
    setEditingMemory,
    editText,
    setEditText,
    memoryBusy,
    purgePreview,
    setPurgePreview,
    refreshData,
    resumePendingWorkflow,
    openIndexedSource,
    openModuleFromInbox,
    editActionInData,
    reviewActionInData,
    approveAndSaveModuleAction,
    saveMemory,
    correctMemory,
    confirmMemory,
    hideMemory,
    forgetMemory,
    confirmCleanForget,
    bumpDataGeneration,
    clearLoadedRecords,
    resetForOwnerSwitch,
    clearOnDisconnect,
  };
}
