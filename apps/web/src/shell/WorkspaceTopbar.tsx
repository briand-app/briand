import { useSyncExternalStore } from 'react';
import { ArrowRight, Menu, MessageSquare, PanelRightClose, PanelRightOpen, Pencil, Plus, X } from 'lucide-react';
import { browserBackground } from '../background-client';
import { retrySignInNow } from '../inference-auth';
import { ConfidentialBadge } from '../confidential/ConfidentialBadge';
import { useKeyLockerLiveStatus } from '../confidential/KeyLockerSettingsSection';
import { PausedCheckpointsBanner } from '../confidential/PausedCheckpointsBanner';
import { confidentialTransport } from '../confidential/transport';
import { dismissStaleReviewNotice, getStaleReviewNotice, subscribeStaleReviewNotice } from '../inbox/review-store';
import { BriandMark, BriandWordmark } from '../shared/BriandMark';
import { ThemeToggle } from '../shared/ThemeToggle';
import { isEntitlementErrorCode, isRenewalRequiredError, isTenantInactiveError } from '../shared/ui';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { WorkspaceSearch } from './LocalSearchPanel';
import type { WorkspaceAppState } from './useWorkspaceApp';

export function WorkspaceTopbar({ app, signingIn }: { app: WorkspaceAppState; signingIn: boolean }) {
  const { nav, session, chat, invite, updateBlocked } = app;
  const connected = !!session.status?.connected;
  const ownerDid = session.browser.did;
  // Keep silent background-access auto-enrollment and focus auto-heal active on every tab (including Chat).
  useKeyLockerLiveStatus(connected ? ownerDid : undefined, session.status?.keyLockerReady);
  const hasDetails = chat.runs.length > 0;
  const showThread = nav.workspaceView === 'chat' && (!!chat.selected || hasDetails);
  const searchable = ownerDid && session.dataReady && nav.workspaceView !== 'search';
  const overCoast = searchable && nav.workspaceView === 'chat' && !showThread;
  const staleReviewNotice = useSyncExternalStore(
    subscribeStaleReviewNotice,
    getStaleReviewNotice,
    getStaleReviewNotice,
  );

  const handleRetryPausedCheckpoints = async (items: readonly Record<string, unknown>[]) => {
    const permissionModules = [
      ...new Set(
        items
          .filter(item => (item.state ?? item.status ?? item.outcome) === 'paused_permission')
          .map(item => (typeof item.module === 'string' && item.module ? item.module : undefined))
          .filter((uri): uri is string => uri !== undefined),
      ),
    ];
    if (permissionModules.length > 0) {
      await browserBackground.authorize(permissionModules, true);
    } else {
      await browserBackground.sync();
    }
    if (ownerDid) {
      await confidentialTransport.reconcilePendingCheckpoints(ownerDid);
    }
  };

  return (
    <>
      {signingIn ? (
        <header className="welcome-header">
          <BriandWordmark />
          <ConfidentialBadge onRetry={forceNew => void browserBackground.retry(Boolean(forceNew)).catch(() => {})} />
          <ThemeToggle />
        </header>
      ) : (
        <header
          className={`topbar ${showThread ? 'thread-topbar' : 'page-topbar'}${overCoast ? ' coast-topbar' : ''}${searchable ? ' with-search' : ''}`}
        >
          <div className="topbar-left">
            <button
              ref={nav.menuButton}
              aria-expanded={nav.sidebar}
              aria-controls="workspace-sidebar"
              className="icon-button mobile-menu"
              aria-label="Open navigation"
              onClick={() => nav.setSidebar(true)}
            >
              <Menu size={20} />
            </button>

            {showThread && chat.current ? (
              <button
                type="button"
                className="topbar-rename"
                aria-label="Rename conversation"
                aria-describedby="topbar-conversation-name"
                title={chat.current.title}
                disabled={chat.busy}
                onClick={() => {
                  chat.setNewTitle(chat.current!.title);
                  chat.setRenaming(true);
                }}
              >
                <span id="topbar-conversation-name" className="topbar-title">
                  {chat.current.title || 'New chat'}
                </span>
                <Pencil size={14} />
              </button>
            ) : showThread ? (
              <span className="topbar-title">New chat</span>
            ) : (
              !searchable && (
                <span className="topbar-brand" aria-hidden="true">
                  <BriandMark />
                  <BriandWordmark />
                </span>
              )
            )}
          </div>
          {searchable && <WorkspaceSearch key={ownerDid} ownerDid={ownerDid} app={app} />}
          <div className="topbar-actions">
            <ConfidentialBadge
              compact
              onRetry={forceNew => void browserBackground.retry(Boolean(forceNew)).catch(() => {})}
            />
            {nav.workspaceView === 'chat' && chat.selected && chat.current && ownerDid && (
              <button
                type="button"
                className="text-button topbar-feedback-btn"
                aria-label="Share feedback and traces"
                title="Share feedback"
                onClick={() => {
                  const conv = chat.current;
                  if (!conv) return;
                  chat.setFeedbackModal({
                    scope: { kind: 'conversation', conversationId: conv.id },
                    conversation: conv,
                    messages: [...chat.messages],
                    rating: 'note',
                    source: 'topbar',
                  });
                }}
              >
                <MessageSquare size={15} /> <span className="topbar-action-label">Share feedback</span>
              </button>
            )}
            {nav.workspaceView === 'chat' && hasDetails && (
              <button
                type="button"
                className={`icon-button ${nav.detailsOpen ? 'is-active' : ''}`}
                aria-pressed={nav.detailsOpen}
                aria-label={nav.detailsOpen ? 'Hide response details' : 'Show response details'}
                title="Response details"
                onClick={() => nav.setDetailsOpen(open => !open)}
              >
                {nav.detailsOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
              </button>
            )}
            {nav.workspaceView === 'chat' && chat.selected && (
              <button
                type="button"
                className="icon-button mobile-action"
                aria-label="New chat"
                disabled={chat.busy}
                onClick={() => void chat.selectConversation(null)}
              >
                <Plus size={18} />
              </button>
            )}
          </div>
        </header>
      )}
      {session.offline && (
        <div className="offline-banner" role="status">
          You’re offline. You can read saved chats and memories here — Briand will reply once you’re back online.
        </div>
      )}

      {session.appUpdate.available && !session.dismissedUpdate && (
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
              disabled={updateBlocked || session.appUpdate.updating}
              onClick={() => void session.applyAppUpdate(updateBlocked)}
            >
              {session.appUpdate.updating ? 'Updating…' : 'Update now'}
            </button>
            {!session.appUpdate.updating && (
              <button type="button" className="button ghost small" onClick={() => session.setDismissedUpdate(true)}>
                Later
              </button>
            )}
          </div>
          {session.appUpdate.error && <span className="inline-error">{session.appUpdate.error}</span>}
        </div>
      )}

      <PausedCheckpointsBanner
        onRetry={items => void handleRetryPausedCheckpoints(items).catch(() => {})}
        onDismiss={items => {
          if (ownerDid) {
            void confidentialTransport.acknowledgeInterruptedCheckpoints(ownerDid, items).catch(() => {});
          } else {
            confidentialTransport.clearPausedCheckpoints();
          }
        }}
      />

      {staleReviewNotice && (
        <div className="paused-checkpoints-banner" role="alert" data-testid="stale-review-notice">
          <span className="paused-checkpoints-message">
            <span>{staleReviewNotice}</span>
          </span>
          <div className="paused-checkpoints-actions">
            <button type="button" className="button ghost small" onClick={dismissStaleReviewNotice}>
              <X size={13} aria-hidden="true" /> Dismiss
            </button>
          </div>
        </div>
      )}

      {session.tenantInactive && (
        <div className="error-banner page-banner" role="alert">
          <span>
            This identity’s Enbox Node isn’t active. Activate storage in Enbox Wallet or disconnect and sign in with an
            active identity.
          </span>
          <div>
            <a href={DEFAULT_WALLET_URL} target="_blank" rel="noopener noreferrer">
              Open Enbox Wallet
            </a>
            <button onClick={() => void session.disconnect()}>
              Disconnect <ArrowRight size={14} />
            </button>
          </div>
        </div>
      )}

      {session.definitionOutdated && (
        <div className="notice-banner renewal-banner page-banner" role="status">
          <span>New capabilities are ready. Update your wallet permissions to use them.</span>
          <button onClick={() => void session.renewBrowser()}>
            Update permissions <ArrowRight size={14} />
          </button>
        </div>
      )}

      {(session.needsRenewal || session.status?.connection === 'expiring-soon') && (
        <div className="notice-banner renewal-banner page-banner" role="status">
          <span>
            {session.needsRenewal
              ? 'Your wallet authorization needs renewing before we can continue.'
              : 'Your wallet authorization expires soon.'}
          </span>
          <button onClick={() => void session.renewBrowser()}>
            Renew access <ArrowRight size={14} />
          </button>
        </div>
      )}

      {connected && ownerDid && invite.inviteApplyError && (
        <div className="notice-banner page-banner" role="status" data-testid="pending-invite-retry-banner">
          <span>Couldn’t finish activating your invite yet: {invite.inviteApplyError}</span>
          <div>
            <button
              type="button"
              onClick={() => {
                retrySignInNow();
                void invite.applyOnboardingInvite(ownerDid);
              }}
            >
              Retry
            </button>
            <button type="button" onClick={() => nav.navigate('settings')}>
              Plan &amp; Usage
            </button>
            <button type="button" aria-label="Dismiss invite notice" onClick={invite.dismissInviteError}>
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {nav.workspaceView !== 'chat' && session.error && (
        <div className="error-banner page-banner" role="alert">
          <span>{session.error}</span>
          <div>
            {connected && isTenantInactiveError(session.error, session.errorCode) && (
              <button onClick={() => void session.disconnect()}>Disconnect</button>
            )}
            {connected && isRenewalRequiredError(session.error, session.errorCode) && (
              <button onClick={() => void session.renewBrowser()}>Renew access</button>
            )}
            {isEntitlementErrorCode(session.errorCode) && (
              <button onClick={() => nav.navigate('settings')}>Open Plan &amp; Usage</button>
            )}
            {!connected && <button onClick={() => void session.startConnection()}>Connect</button>}
            <button aria-label="Dismiss error" onClick={session.clearAppError}>
              <X size={15} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
