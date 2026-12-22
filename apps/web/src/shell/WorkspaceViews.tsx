import { lazy, Suspense } from 'react';
import { Search } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { Conversation, Memory, ModelRouting, ProtocolAction, SpeechVoiceOption } from '../api';
import { CollectionApp } from '../apps/ContextApp';
import { LocalSearchPanel } from './LocalSearchPanel';
import type { IndexHit } from '../memory-index';
import MemoryPanel from '../memory/MemoryPanel';
import type { UserProfile } from '../profile-service';
import { EmptyState, PanelFallback } from '../shared/ui';
import type { PrimaryView, RemoteInboxCounts, WorkspaceView } from './types';

const ProtocolPanel = lazy(() => import('../data/ProtocolPanel'));
const PersonalAppsPanel = lazy(() => import('../apps/PersonalAppsPanel'));
const DataDirectoryPanel = lazy(() => import('../data/DataDirectoryPanel'));
const BackgroundActivityPanel = lazy(() => import('../inbox/BackgroundActivityPanel'));
const InboxPanel = lazy(() => import('../inbox/InboxPanel'));
const ConnectorPanel = lazy(() => import('../connectors/ConnectorPanel'));
const SettingsPage = lazy(() => import('../settings/SettingsPage'));

export interface WorkspaceViewsProps {
  workspaceView: WorkspaceView;
  activeView: PrimaryView;
  initializing: boolean;
  connected: boolean;
  dataConnected: boolean;
  dataReady: boolean;
  needsRenewal: boolean;
  tenantInactive: boolean;
  ownerDid?: string;
  delegateDid?: string;
  grantExpiresAt?: string;
  model?: string;
  models?: Partial<ModelRouting>;
  ttsReady?: boolean;
  ttsVoices?: readonly SpeechVoiceOption[];
  activeTtsVoice: string;
  userProfile: UserProfile | null;
  profileAvatarUrl?: string;
  profileHeroUrl?: string;
  busy: boolean;
  memoryBusy: boolean;
  loadingData: boolean;
  dataSyncedForOwner: boolean;
  conversations: Conversation[];
  memories: Memory[];
  memoriesToReview: Memory[];
  jobs: BackgroundJob[];
  remoteInboxTotal: number;
  protocolRevision: number;
  protocolAction: ProtocolAction | null;
  dataEditorModule?: string;
  focusedJobId?: string;
  focusedReceiptId?: string;
  focusedMemoryId?: string;
  focusedReviewId?: string;
  focusedModuleUri?: string;
  focusedRecordId?: string;
  focusedRecordPath?: string;
  focusedRecordParent?: string;
  onConnect: () => void;
  onAuthorizeProtocol: (protocolId?: string) => void;
  onCloseProtocolEditor: () => void;
  onProtocolActionHandled: () => void;
  onCatalogChanged: () => void;
  onProtocolUpdateBlockedChange: (blocked: boolean) => void;
  onSelectModuleUri: (uri?: string) => void;
  onEditModule: (id?: string) => void;
  onEditProfile: () => void;
  onReloadJobs: () => void;
  onOpenActivity: (jobId?: string) => void;
  onNavigate: (view: PrimaryView) => void;
  onSelectView: (view: WorkspaceView) => void;
  onSelectConversation: (conversationId: string) => void;
  onReportJobFailure: (job: BackgroundJob) => void;
  onConfirmMemory: (memory: Memory, options?: { rethrow?: boolean }) => Promise<void>;
  onHideMemory: (memory: Memory, options?: { rethrow?: boolean }) => Promise<void>;
  onEditMemory: (memory: Memory) => void;
  onForgetMemory: (memory: Memory) => void;
  onRefreshData: () => void;
  onOpenModuleFromInbox: (protocolIdOrUri?: string) => void;
  onInboxPendingCountChange: (count: number, remoteCounts?: RemoteInboxCounts) => void;
  onSelectMemory: (memoryId?: string) => void;
  onOpenIndexedSource: (hit: IndexHit) => void;
  onSelectTtsVoice: (voiceId: string) => void;
  onPreviewTtsVoice?: (voiceId: string, signal: AbortSignal) => Promise<{ audio: ArrayBuffer; contentType: string }>;
  onRenew: () => void;
  onDisconnect: () => void;
}

export function WorkspaceViews({
  workspaceView,
  activeView,
  initializing,
  connected,
  dataConnected,
  dataReady,
  needsRenewal,
  tenantInactive,
  ownerDid,
  delegateDid,
  grantExpiresAt,
  model,
  models,
  ttsReady,
  ttsVoices,
  activeTtsVoice,
  userProfile,
  profileAvatarUrl,
  profileHeroUrl,
  busy,
  memoryBusy,
  loadingData,
  dataSyncedForOwner,
  conversations,
  memories,
  memoriesToReview,
  jobs,
  remoteInboxTotal,
  protocolRevision,
  protocolAction,
  dataEditorModule,
  focusedJobId,
  focusedReceiptId,
  focusedMemoryId,
  focusedReviewId,
  focusedModuleUri,
  focusedRecordId,
  focusedRecordPath,
  focusedRecordParent,
  onConnect,
  onAuthorizeProtocol,
  onCloseProtocolEditor,
  onProtocolActionHandled,
  onCatalogChanged,
  onProtocolUpdateBlockedChange,
  onSelectModuleUri,
  onEditModule,
  onEditProfile,
  onReloadJobs,
  onOpenActivity,
  onNavigate,
  onSelectView,
  onSelectConversation,
  onReportJobFailure,
  onConfirmMemory,
  onHideMemory,
  onEditMemory,
  onForgetMemory,
  onRefreshData,
  onOpenModuleFromInbox,
  onInboxPendingCountChange,
  onSelectMemory,
  onOpenIndexedSource,
  onSelectTtsVoice,
  onPreviewTtsVoice,
  onRenew,
  onDisconnect,
}: WorkspaceViewsProps) {
  if (workspaceView === 'chat') return null;

  const dataOpen = activeView === 'data';
  const appsOpen = activeView === 'apps';
  const inboxOpen = activeView === 'activity';

  return (
    <div className="view-container">
      {dataOpen && (
        <Suspense fallback={<PanelFallback label="Loading your data…" />}>
          {dataEditorModule !== undefined || protocolAction ? (
            <ProtocolPanel
              key={ownerDid || 'disconnected'}
              active={dataOpen}
              connected={dataConnected}
              initialModuleId={dataEditorModule}
              revision={protocolRevision}
              action={protocolAction}
              onAuthorize={onAuthorizeProtocol}
              onBack={onCloseProtocolEditor}
              onActionHandled={onProtocolActionHandled}
              onCatalogChanged={async () => {
                onCatalogChanged();
              }}
              onUpdateBlockedChange={onProtocolUpdateBlockedChange}
            />
          ) : (
            <DataDirectoryPanel
              key={ownerDid}
              connected={dataConnected}
              ownerDid={ownerDid}
              focusedModuleUri={focusedModuleUri}
              focusedRecordId={focusedRecordId}
              focusedRecordPath={focusedRecordPath}
              focusedRecordParent={focusedRecordParent}
              onSelectModuleUri={onSelectModuleUri}
              onConnect={onConnect}
              renderApp={module =>
                ownerDid && (
                  <CollectionApp key={module} owner={ownerDid} modules={[module]} jobs={jobs} reload={onReloadJobs} />
                )
              }
              onEditModule={onEditModule}
              onEditProfile={onEditProfile}
              revision={protocolRevision}
              onCatalogChanged={onCatalogChanged}
            />
          )}
        </Suspense>
      )}

      {appsOpen && (
        <Suspense fallback={<PanelFallback label="Loading your apps…" />}>
          <PersonalAppsPanel
            key={ownerDid}
            connected={dataConnected}
            ownerDid={ownerDid}
            onConnect={onConnect}
            onActivity={() => onOpenActivity()}
            onOpenSettings={() => onNavigate('settings')}
          />
        </Suspense>
      )}

      {inboxOpen && (
        <Suspense fallback={<PanelFallback label="Loading your inbox…" />}>
          <BackgroundActivityPanel
            key={`${ownerDid}:${focusedJobId ?? ''}:${focusedReceiptId ?? ''}`}
            jobId={focusedJobId}
            receiptId={focusedReceiptId}
            initializing={initializing}
            connected={dataConnected}
            ownerDid={ownerDid}
            onConnect={onConnect}
            onBack={() => onOpenActivity()}
            onApps={() => onSelectView('apps')}
            onOpenSettings={() => onNavigate('settings')}
            onConversation={onSelectConversation}
            onReportFailure={onReportJobFailure}
            memories={memoriesToReview}
            onConfirmMemory={memory => onConfirmMemory(memory, { rethrow: true })}
            onDismissMemory={memory => onHideMemory(memory, { rethrow: true })}
            legacyOpen={workspaceView === 'inbox' || remoteInboxTotal > 0}
            legacy={
              <InboxPanel
                key={`inbox:${ownerDid || 'disconnected'}`}
                active={inboxOpen}
                connected={dataConnected}
                ownerDid={ownerDid}
                onConnect={onConnect}
                onMemorySaved={onRefreshData}
                onOpenModule={onOpenModuleFromInbox}
                onPendingCountChange={onInboxPendingCountChange}
              />
            }
          />
        </Suspense>
      )}

      {workspaceView === 'memory' && (
        <MemoryPanel
          memories={memories}
          conversations={conversations}
          connected={connected}
          ownerDid={ownerDid}
          loading={loadingData || (connected && !dataSyncedForOwner)}
          busy={busy}
          memoryBusy={memoryBusy}
          focusedMemoryId={focusedMemoryId}
          focusedReviewId={focusedReviewId}
          onSelectMemory={onSelectMemory}
          onConnect={onConnect}
          onConfirm={memory => onConfirmMemory(memory, { rethrow: true })}
          onEdit={onEditMemory}
          onHide={memory => void onHideMemory(memory)}
          onForget={onForgetMemory}
          onOpenConversation={onSelectConversation}
          onMemoriesChanged={onRefreshData}
        />
      )}

      {workspaceView === 'connections' && (
        <Suspense fallback={<PanelFallback label="Loading connected tools…" />}>
          <ConnectorPanel
            ownerDid={ownerDid}
            connected={connected}
            memories={memories}
            onConnect={onConnect}
            onConfirmMemory={memory => void onConfirmMemory(memory)}
            onDismissMemory={memory => void onHideMemory(memory)}
            onMemorySaved={onRefreshData}
          />
        </Suspense>
      )}

      {workspaceView === 'search' &&
        (ownerDid && dataReady ? (
          <LocalSearchPanel key={ownerDid} ownerDid={ownerDid} onOpenSource={onOpenIndexedSource} />
        ) : (
          <section className="page narrow" aria-label="Search your data">
            <EmptyState
              icon={<Search size={22} />}
              title="Connect your wallet to search"
              action={
                <button className="button primary" onClick={onConnect}>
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
            connected={connected}
            needsRenewal={needsRenewal}
            tenantInactive={tenantInactive}
            ownerDid={ownerDid}
            delegateDid={delegateDid}
            grantExpiresAt={grantExpiresAt}
            model={model}
            models={models}
            busy={busy}
            profile={userProfile}
            avatarUrl={profileAvatarUrl}
            heroUrl={profileHeroUrl}
            ttsReady={ttsReady}
            ttsVoices={ttsVoices}
            ttsVoice={activeTtsVoice}
            onSelectTtsVoice={onSelectTtsVoice}
            onPreviewTtsVoice={onPreviewTtsVoice}
            onEditProfile={onEditProfile}
            onConnect={onConnect}
            onRenew={onRenew}
            onDisconnect={onDisconnect}
          />
        </Suspense>
      )}
    </div>
  );
}
