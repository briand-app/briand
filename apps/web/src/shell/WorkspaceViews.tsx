import { lazy, Suspense } from 'react';
import { Search } from 'lucide-react';
import { CollectionApp } from '../apps/ContextApp';
import { EmptyState, PanelFallback } from '../shared/ui';
import { LocalSearchPanel } from './LocalSearchPanel';
import type { WorkspaceAppState } from './useWorkspaceApp';

const PersonalAppsPanel = lazy(() => import('../apps/PersonalAppsPanel'));
const DataDirectoryPanel = lazy(() => import('../data/DataDirectoryPanel'));
const BackgroundActivityPanel = lazy(() => import('../inbox/BackgroundActivityPanel'));
const MemoryPanel = lazy(() => import('../memory/MemoryPanel'));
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
        <Suspense fallback={<PanelFallback label="Loading your library…" />}>
          <DataDirectoryPanel
            key={ownerDid}
            connected={session.dataReady}
            onAsk={
              !chat.busy && !chat.draft && !app.attachments.draftAttachments.length && voice.voice.phase === 'idle'
                ? prompt => {
                    chat.startNewChatWithDraft(prompt);
                    requestAnimationFrame(() => chat.composerRef.current?.focus());
                  }
                : undefined
            }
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
            onEditProfile={() => session.setProfileWizardMode('edit')}
            revision={data.protocolRevision}
            onCatalogChanged={data.bumpProtocolRevision}
          />
        </Suspense>
      )}

      {nav.appsOpen && (
        <Suspense fallback={<PanelFallback label="Loading your apps…" />}>
          <PersonalAppsPanel
            key={ownerDid}
            connected={session.dataConnected}
            ownerDid={ownerDid}
            jobs={data.backgroundWork.jobs}
            onReloadJobs={data.backgroundWork.reload}
            onConnect={onConnect}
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
            backgroundWork={data.backgroundWork}
            onConnect={onConnect}
            onBack={() => nav.openActivity()}
            onApps={() => nav.setWorkspaceView('apps')}
            onOpenSettings={() => nav.navigate('settings')}
            onConversation={onSelectConversation}
            onReportFailure={job => void chat.reportJobFailure(job)}
            memories={data.memoriesToReview}
            onConfirmMemory={memory => data.confirmMemory(memory, { rethrow: true })}
            onDismissMemory={memory => data.hideMemory(memory, { rethrow: true })}
            keyLockerReady={session.status?.keyLockerReady}
            plan={app.usage.plan}
          />
        </Suspense>
      )}

      {nav.workspaceView === 'memory' && (
        <Suspense fallback={<PanelFallback label="Loading memory…" />}>
          <MemoryPanel
            key={ownerDid}
            memories={data.memories}
            conversations={data.conversations}
            connected={connected}
            ownerDid={ownerDid}
            loading={data.loadingData || (connected && !data.dataSyncedForOwner)}
            busy={chat.busy}
            memoryBusy={data.memoryBusy}
            focusedMemoryId={nav.focusedMemoryId}
            focusedReviewId={nav.focusedReviewId}
            onChat={() => nav.navigate('chat')}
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
        </Suspense>
      )}

      {nav.workspaceView === 'connections' && (
        <Suspense fallback={<PanelFallback label="Loading connected tools…" />}>
          <ConnectorPanel
            key={ownerDid}
            ownerDid={ownerDid}
            connected={connected}
            memories={data.memories}
            keyLockerReady={session.status?.keyLockerReady}
            mcpReady={session.status?.mcpReady}
            onConnect={onConnect}
            onOpenSettings={() => nav.navigate('settings')}
            onConfirmMemory={memory => void data.confirmMemory(memory)}
            onDismissMemory={memory => void data.hideMemory(memory)}
          />
        </Suspense>
      )}

      {nav.workspaceView === 'search' &&
        (ownerDid && session.dataReady ? (
          <div className="search-page">
            <LocalSearchPanel app={app} key={ownerDid} ownerDid={ownerDid} onClose={() => nav.navigate('chat')} />
          </div>
        ) : (
          <section className="page narrow" aria-label="Search your data">
            <EmptyState
              icon={<Search size={22} />}
              title="Connect your wallet to search"
              action={
                <button
                  className="button primary"
                  onClick={
                    session.needsRenewal
                      ? () =>
                          void session.renewBrowser({ purpose: 'Renew your Enbox Wallet access to search your data.' })
                      : onConnect
                  }
                >
                  {session.needsRenewal ? 'Renew access' : 'Connect wallet'}
                </button>
              }
            >
              Search filters your loaded memories and conversations on this device.
            </EmptyState>
          </section>
        ))}

      {nav.workspaceView === 'settings' && (
        <Suspense fallback={<PanelFallback label="Loading settings…" />}>
          <SettingsPage
            key={ownerDid}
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
            usage={app.usage}
            ttsReady={session.status?.ttsReady}
            ttsVoices={session.status?.ttsVoices}
            ttsVoice={voice.activeTtsVoice}
            keyLockerReady={session.status?.keyLockerReady}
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
