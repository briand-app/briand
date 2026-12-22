import { lazy, Suspense } from 'react';
import { Search } from 'lucide-react';
import { CollectionApp } from '../apps/ContextApp';
import MemoryPanel from '../memory/MemoryPanel';
import { EmptyState, PanelFallback } from '../shared/ui';
import { LocalSearchPanel } from './LocalSearchPanel';
import type { WorkspaceAppState } from './useWorkspaceApp';

const ProtocolPanel = lazy(() => import('../data/ProtocolPanel'));
const PersonalAppsPanel = lazy(() => import('../apps/PersonalAppsPanel'));
const DataDirectoryPanel = lazy(() => import('../data/DataDirectoryPanel'));
const BackgroundActivityPanel = lazy(() => import('../inbox/BackgroundActivityPanel'));
const InboxPanel = lazy(() => import('../inbox/InboxPanel'));
const ConnectorPanel = lazy(() => import('../connectors/ConnectorPanel'));
const SettingsPage = lazy(() => import('../settings/SettingsPage'));

export function WorkspaceViews({ app }: { app: WorkspaceAppState }) {
  const { data, nav, session, chat, voice } = app;
  if (nav.workspaceView === 'chat') return null;

  const connected = !!session.status?.connected;
  const ownerDid = session.browser.did;
  const onConnect = () => void session.startConnection();
  const onSelectConversation = (id: string) => void chat.selectConversation(id);
  const onRefreshData = () => void data.refreshData();

  return (
    <div className="view-container">
      {nav.dataOpen && (
        <Suspense fallback={<PanelFallback label="Loading your data…" />}>
          {data.dataEditorModule !== undefined || data.protocolAction ? (
            <ProtocolPanel
              key={ownerDid || 'disconnected'}
              active={nav.dataOpen}
              connected={session.dataConnected}
              initialModuleId={data.dataEditorModule}
              revision={data.protocolRevision}
              action={data.protocolAction}
              onAuthorize={protocolId => void session.startConnection(protocolId)}
              onBack={data.clearDataEditor}
              onActionHandled={() => {
                data.setDataEditorModule('');
                data.setProtocolAction(null);
              }}
              onCatalogChanged={async () => {
                data.bumpProtocolRevision();
              }}
              onUpdateBlockedChange={session.setProtocolUpdateBlocked}
            />
          ) : (
            <DataDirectoryPanel
              key={ownerDid}
              connected={session.dataConnected}
              ownerDid={ownerDid}
              focusedModuleUri={nav.focusedModuleUri}
              focusedRecordId={nav.focusedRecordId}
              focusedRecordPath={nav.focusedRecordPath}
              focusedRecordParent={nav.focusedRecordParent}
              onSelectModuleUri={uri => {
                nav.setFocusedModuleUri(uri);
                nav.setFocusedRecordId(undefined);
                nav.setFocusedRecordPath(undefined);
                nav.setFocusedRecordParent(undefined);
              }}
              onConnect={onConnect}
              renderApp={module =>
                ownerDid && (
                  <CollectionApp
                    key={module}
                    owner={ownerDid}
                    modules={[module]}
                    jobs={data.backgroundWork.jobs}
                    reload={data.backgroundWork.reload}
                  />
                )
              }
              onEditModule={id => data.setDataEditorModule(id ?? '')}
              onEditProfile={() => session.setProfileWizardMode('edit')}
              revision={data.protocolRevision}
              onCatalogChanged={data.bumpProtocolRevision}
            />
          )}
        </Suspense>
      )}

      {nav.appsOpen && (
        <Suspense fallback={<PanelFallback label="Loading your apps…" />}>
          <PersonalAppsPanel
            key={ownerDid}
            connected={session.dataConnected}
            ownerDid={ownerDid}
            onConnect={onConnect}
            onActivity={() => nav.openActivity()}
            onOpenSettings={() => nav.navigate('settings')}
          />
        </Suspense>
      )}

      {nav.inboxOpen && (
        <Suspense fallback={<PanelFallback label="Loading your inbox…" />}>
          <BackgroundActivityPanel
            key={`${ownerDid}:${nav.focusedJobId ?? ''}:${nav.focusedReceiptId ?? ''}`}
            jobId={nav.focusedJobId}
            receiptId={nav.focusedReceiptId}
            initializing={session.browser.phase === 'initializing'}
            connected={session.dataConnected}
            ownerDid={ownerDid}
            onConnect={onConnect}
            onBack={() => nav.openActivity()}
            onApps={() => nav.setWorkspaceView('apps')}
            onOpenSettings={() => nav.navigate('settings')}
            onConversation={onSelectConversation}
            onReportFailure={job => void chat.reportJobFailure(job)}
            memories={data.memoriesToReview}
            onConfirmMemory={memory => data.confirmMemory(memory, { rethrow: true })}
            onDismissMemory={memory => data.hideMemory(memory, { rethrow: true })}
            legacyOpen={nav.workspaceView === 'inbox' || data.remoteInboxCounts.remoteTotal > 0}
            legacy={
              <InboxPanel
                key={`inbox:${ownerDid || 'disconnected'}`}
                active={nav.inboxOpen}
                connected={session.dataConnected}
                ownerDid={ownerDid}
                onConnect={onConnect}
                onMemorySaved={onRefreshData}
                onOpenModule={idOrUri => void data.openModuleFromInbox(idOrUri)}
                onPendingCountChange={data.handleInboxPendingCountChange}
              />
            }
          />
        </Suspense>
      )}

      {nav.workspaceView === 'memory' && (
        <MemoryPanel
          memories={data.memories}
          conversations={data.conversations}
          connected={connected}
          ownerDid={ownerDid}
          loading={data.loadingData || (connected && !data.dataSyncedForOwner)}
          busy={chat.busy}
          memoryBusy={data.memoryBusy}
          focusedMemoryId={nav.focusedMemoryId}
          focusedReviewId={nav.focusedReviewId}
          onSelectMemory={memoryId => {
            nav.setFocusedMemoryId(memoryId);
            nav.setFocusedReviewId(undefined);
            const url = new URL(window.location.href);
            url.searchParams.set('view', 'memory');
            url.searchParams.delete('review');
            if (memoryId) url.searchParams.set('memory', memoryId);
            else url.searchParams.delete('memory');
            nav.pushOrReplaceUrl(url, 'push');
          }}
          onConnect={onConnect}
          onConfirm={memory => data.confirmMemory(memory, { rethrow: true })}
          onEdit={memory => {
            data.setEditingMemory(memory);
            data.setEditText(memory.content);
          }}
          onHide={memory => void data.hideMemory(memory)}
          onForget={memory => void data.forgetMemory(memory)}
          onOpenConversation={onSelectConversation}
          onMemoriesChanged={onRefreshData}
        />
      )}

      {nav.workspaceView === 'connections' && (
        <Suspense fallback={<PanelFallback label="Loading connected tools…" />}>
          <ConnectorPanel
            ownerDid={ownerDid}
            connected={connected}
            memories={data.memories}
            onConnect={onConnect}
            onConfirmMemory={memory => void data.confirmMemory(memory)}
            onDismissMemory={memory => void data.hideMemory(memory)}
            onMemorySaved={onRefreshData}
          />
        </Suspense>
      )}

      {nav.workspaceView === 'search' &&
        (ownerDid && session.dataReady ? (
          <LocalSearchPanel key={ownerDid} ownerDid={ownerDid} onOpenSource={hit => void data.openIndexedSource(hit)} />
        ) : (
          <section className="page narrow" aria-label="Search your data">
            <EmptyState
              icon={<Search size={22} />}
              title="Connect your wallet to search"
              action={
                <button className="button primary" onClick={onConnect}>
                  {session.needsRenewal ? 'Renew access' : 'Connect wallet'}
                </button>
              }
            >
              Search looks through your memories, chats and saved data on this device.
            </EmptyState>
          </section>
        ))}

      {nav.workspaceView === 'settings' && (
        <Suspense fallback={<PanelFallback label="Loading settings…" />}>
          <SettingsPage
            connected={connected}
            needsRenewal={session.needsRenewal}
            tenantInactive={session.tenantInactive}
            ownerDid={ownerDid}
            delegateDid={session.browser.delegateDid}
            grantExpiresAt={session.status?.grantExpiresAt}
            model={session.status?.model}
            models={session.status?.models}
            busy={chat.busy}
            profile={session.userProfile}
            avatarUrl={session.profileAvatarUrl}
            heroUrl={session.profileHeroUrl}
            ttsReady={session.status?.ttsReady}
            ttsVoices={session.status?.ttsVoices}
            ttsVoice={voice.activeTtsVoice}
            onSelectTtsVoice={voice.selectTtsVoice}
            onPreviewTtsVoice={session.status?.ttsReady ? voice.previewTtsVoice : undefined}
            onEditProfile={() => session.setProfileWizardMode('edit')}
            onConnect={onConnect}
            onRenew={() => void session.renewBrowser()}
            onDisconnect={() => void session.disconnect()}
          />
        </Suspense>
      )}
    </div>
  );
}
