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
import type { Conversation, Memory, Message } from '../api';
import {
  confirmStagedConnectorMemory,
  dismissStagedConnectorMemory,
  fetchStagedConnectorProposals,
  type ServerStagedConnectorProposal,
} from '../approval-service';
import { findDirectoryBundle } from '../browser-protocols';
import { watchChanges } from '../change-stream';
import { browserData, browserProtocols } from '../enbox-client';
import { errorText } from '../error-text';
import type { IndexHit } from '../memory-index';
import { executeCleanForget, previewCleanForget } from '../purge-service';
import { useReviews } from '../inbox/ReviewRequest';
import { useBackgroundJobs } from '../use-background-jobs';
import type { PurgePreviewState, WorkspaceView } from './types';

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
  onNavigate: (view: WorkspaceView) => void;
  onOpenIndexedRecord: (target: {
    moduleUri: string;
    recordId: string;
    path?: string;
    parentContextId?: string;
  }) => void;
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

  const [stagedConnectorProposals, setStagedConnectorProposals] = useState<ServerStagedConnectorProposal[]>([]);
  const [protocolRevision, setProtocolRevision] = useState(0);

  const [editingMemory, setEditingMemory] = useState<Memory | null>(null);
  const [editText, setEditText] = useState('');
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [purgePreview, setPurgePreview] = useState<PurgePreviewState | null>(null);

  const bumpProtocolRevision = useCallback(() => setProtocolRevision(value => value + 1), []);
  const bumpDataGeneration = useCallback(() => {
    dataGeneration.current++;
  }, []);

  const refreshInboxBadge = useCallback(async () => {
    const snap = browserData.getSnapshot();
    if (!snap.did || snap.phase !== 'connected') {
      setStagedConnectorProposals([]);
      return;
    }
    try {
      const proposals = await fetchStagedConnectorProposals();
      if (browserData.getSnapshot().did !== snap.did) return;
      setStagedConnectorProposals(proposals);
    } catch {
      /* Non-fatal badge refresh error */
    }
  }, []);

  // Re-read connector staged memory proposals when the Gateway reports a change.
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

  /** Suggested memories awaiting a decision. Server-staged suggestions are counted separately. */
  const memoriesToReview = useMemo(() => {
    const serverIds = new Set(stagedConnectorProposals.map(item => item.memory.id));
    return resolveMemorySet(memories).filter(
      item => isActiveMemory(item) && item.status === 'unreviewed' && !serverIds.has(item.id),
    );
  }, [memories, stagedConnectorProposals]);

  // The badge counts what waits on the owner's decision. Failures and operator setup show in the
  // Inbox and in their chat, but cannot be dismissed, so counting them would never clear.
  const totalPendingInbox = !dataConnected
    ? 0
    : stagedConnectorProposals.length +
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

  const confirmConnectorProposal = useCallback(
    async (proposal: ServerStagedConnectorProposal) => {
      const ownerDid = browserData.getSnapshot().did;
      if (!ownerDid) throw new Error('Connect your Enbox Wallet before approving connector suggestions.');
      await confirmStagedConnectorMemory({
        ownerDid,
        proposalId: proposal.proposalId,
        memory: proposal.memory,
      });
      setStagedConnectorProposals(prev => prev.filter(item => item.proposalId !== proposal.proposalId));
      await refreshData();
    },
    [refreshData],
  );

  const dismissConnectorProposal = useCallback(async (proposal: ServerStagedConnectorProposal) => {
    await dismissStagedConnectorMemory(proposal.proposalId);
    setStagedConnectorProposals(prev => prev.filter(item => item.proposalId !== proposal.proposalId));
  }, []);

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
        bridgeRef.current?.onOpenIndexedRecord({
          moduleUri: bundle.definition.module,
          recordId: hit.recordId,
          path: hit.path,
          parentContextId: record.parentContextId,
        });
      } catch (error) {
        if (browserData.getSnapshot().did === owner) bridgeRef.current?.onError(errorText(error));
      }
    },
    [bridgeRef],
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

  // Callers that render their own error state (e.g. the Inbox) pass `rethrow` so a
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
        const hasCascadingImpact = plan.derivedMemoryIds.length > 0;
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
    setStagedConnectorProposals([]);
  }, []);

  const resetForOwnerSwitch = useCallback(
    (hadPreviousOwner: boolean) => {
      dataGeneration.current++;
      clearOnDisconnect();
      if (hadPreviousOwner) setDataLoadedOwner(null);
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
    stagedConnectorProposals,
    confirmConnectorProposal,
    dismissConnectorProposal,
    refreshInboxBadge,
    memoriesToReview,
    totalPendingInbox,
    protocolRevision,
    setProtocolRevision,
    bumpProtocolRevision,
    editingMemory,
    setEditingMemory,
    editText,
    setEditText,
    memoryBusy,
    purgePreview,
    setPurgePreview,
    refreshData,
    openIndexedSource,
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
