import { lazy, Suspense } from 'react';
import { Sparkles } from 'lucide-react';
import { ChatWorkspace } from './chat/ChatWorkspace';
import { useMobileViewport } from './pwa';
import { PanelFallback } from './shared/ui';
import { AppModals } from './shell/AppModals';
import { Sidebar, WorkspaceNavigation } from './shell/Sidebar';
import { useWorkspaceApp } from './shell/useWorkspaceApp';
import { WorkspaceTopbar } from './shell/WorkspaceTopbar';
import { WorkspaceViews } from './shell/WorkspaceViews';

const ConfidentialOAuthConsentView = lazy(() => import('./confidential/ConfidentialOAuthConsentView'));

export default function App() {
  useMobileViewport();
  const app = useWorkspaceApp();
  const { data, nav, session, attachments, chat } = app;

  const signingIn = !session.status?.connected && nav.workspaceView === 'chat';
  const pendingConsent = app.oauthConsent.pending;
  const showConsentView =
    Boolean(pendingConsent) &&
    session.browser.phase === 'connected' &&
    Boolean(session.browser.did) &&
    !session.needsRenewal &&
    !session.definitionOutdated &&
    !session.tenantInactive;

  const pendingConsentBannerText =
    session.needsRenewal || session.definitionOutdated
      ? 'Reconnect your wallet to continue connecting your tool to Private Briand.'
      : session.tenantInactive
        ? 'Activate your workspace to connect your tool to Private Briand.'
        : session.browser.phase === 'connecting' || session.browser.phase === 'initializing'
          ? 'Finishing wallet sign-in before connecting your tool to Private Briand…'
          : 'Sign in to connect your tool to Private Briand.';

  return (
    <div className={signingIn || showConsentView ? 'app-shell signing-in' : 'app-shell'}>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      {!showConsentView && nav.sidebar && (
        <button className="sidebar-scrim" aria-label="Close navigation" onClick={nav.closeSidebar} />
      )}
      {!showConsentView && (
        <Sidebar
          open={nav.sidebar}
          closeButton={nav.sidebarClose}
          onClose={nav.closeSidebar}
          active={nav.workspaceView}
          pending={data.totalPendingInbox}
          onNavigate={nav.navigate}
          busy={chat.busy}
          onNewChat={() => void chat.selectConversation(null)}
          owner={session.dataReady ? session.browser.did : undefined}
          conversations={data.conversations}
          selectedId={chat.selected}
          chatVisible={nav.workspaceView === 'chat'}
          loading={data.loadingData}
          onSelect={id => void chat.selectConversation(id)}
          onDelete={conversation => {
            chat.setDeletingError('');
            chat.setDeleting(conversation);
          }}
          onImport={
            session.dataReady
              ? () => {
                  nav.setSidebar(false);
                  nav.setImporting(true);
                }
              : undefined
          }
          wallet={{
            connected: !!session.status?.connected,
            connecting: session.browser.phase === 'connecting',
            initializing: session.browser.phase === 'initializing',
            settingUp: !!session.status?.connected && session.backgroundConnection.phase === 'connecting',
            label: session.walletState,
            warning: session.walletWarning,
            avatarUrl: session.profileAvatarUrl,
          }}
          onWallet={() => (session.status?.connected ? nav.navigate('settings') : void session.startConnection())}
          usageOverview={app.usage.overview}
          usageStorage={app.usage.storage}
        />
      )}

      <main
        id="main-content"
        tabIndex={-1}
        className="main"
        onDragOver={attachments.dragFiles}
        onDrop={attachments.dropFiles}
        onDragLeave={attachments.dragLeaveFiles}
      >
        {attachments.draggingFiles && session.status?.connected && (
          <div className="drop-capture-overlay" aria-hidden="true">
            <div className="drop-capture-card">
              <Sparkles size={22} />
              <strong>Drop to Quick Capture</strong>
              <span>Stage files to auto-detect collections or ask a question</span>
            </div>
          </div>
        )}

        {!showConsentView && <WorkspaceTopbar app={app} signingIn={signingIn} />}
        {pendingConsent && !showConsentView && (
          <div className="notice-banner page-banner" role="status" data-testid="confidential-oauth-signin-banner">
            <span>{pendingConsentBannerText}</span>
            <button type="button" className="button ghost small" onClick={app.oauthConsent.dismiss}>
              Cancel
            </button>
          </div>
        )}
        {showConsentView && pendingConsent && session.browser.did ? (
          <div className="view-container">
            <Suspense fallback={<PanelFallback label="Loading connection request…" />}>
              <ConfidentialOAuthConsentView
                key={pendingConsent.txId}
                pending={pendingConsent}
                ownerDid={session.browser.did}
                keyLockerReady={session.status?.keyLockerReady}
                onDone={app.oauthConsent.dismiss}
              />
            </Suspense>
          </div>
        ) : (
          <>
            {nav.workspaceView !== 'chat' && <WorkspaceViews app={app} />}
            <ChatWorkspace app={app} />
          </>
        )}
        {!signingIn && !showConsentView && (
          <WorkspaceNavigation
            mobile
            inert={nav.sidebar}
            active={nav.workspaceView}
            onNavigate={nav.navigate}
            pending={data.totalPendingInbox}
          />
        )}
      </main>

      <AppModals app={app} />
    </div>
  );
}
