import type { RefObject } from 'react';
import { ArrowRight, Menu, MessageSquare, PanelRightClose, PanelRightOpen, Pencil, Plus, X } from 'lucide-react';
import type { Conversation } from '../api';
import { BriandMark, BriandWordmark } from '../shared/BriandMark';
import type { ServiceWorkerUpdateState } from '../browser-startup';
import type { BrowserSnapshot } from '../enbox-client';
import { WorkspaceNavigation } from './Sidebar';
import { isEntitlementErrorCode, isRenewalRequiredError, isTenantInactiveError } from '../shared/ui';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import type { PrimaryView, WorkspaceView } from './types';

export interface WorkspaceTopbarProps {
  workspaceView: WorkspaceView;
  activeView: PrimaryView;
  sidebarOpen: boolean;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  currentConversation?: Conversation;
  selectedConversationId: string | null;
  ownerDid?: string;
  connected: boolean;
  connectionState?: BrowserSnapshot['connection'];
  busy: boolean;
  hasDetails: boolean;
  detailsOpen: boolean;
  totalPendingInbox: number;
  offline: boolean;
  appUpdate: ServiceWorkerUpdateState;
  dismissedUpdate: boolean;
  updateBlocked: boolean;
  tenantInactive: boolean;
  definitionOutdated: boolean;
  needsRenewal: boolean;
  error: string;
  errorCode?: string;
  onOpenSidebar: () => void;
  onStartRename: (title: string) => void;
  onShareFeedback: () => void;
  onToggleDetails: () => void;
  onNewChat: () => void;
  onNavigate: (view: PrimaryView) => void;
  onApplyUpdate: () => void;
  onDismissUpdate: () => void;
  onDisconnect: () => void;
  onRenew: () => void;
  onConnect: () => void;
  onDismissError: () => void;
}

export function WorkspaceTopbar({
  workspaceView,
  activeView,
  sidebarOpen,
  menuButtonRef,
  currentConversation,
  selectedConversationId,
  ownerDid,
  connected,
  connectionState,
  busy,
  hasDetails,
  detailsOpen,
  totalPendingInbox,
  offline,
  appUpdate,
  dismissedUpdate,
  updateBlocked,
  tenantInactive,
  definitionOutdated,
  needsRenewal,
  error,
  errorCode,
  onOpenSidebar,
  onStartRename,
  onShareFeedback,
  onToggleDetails,
  onNewChat,
  onNavigate,
  onApplyUpdate,
  onDismissUpdate,
  onDisconnect,
  onRenew,
  onConnect,
  onDismissError,
}: WorkspaceTopbarProps) {
  return (
    <>
      <header className={`topbar ${workspaceView === 'chat' ? '' : 'page-topbar'}`}>
        <div className="topbar-left">
          <button
            ref={menuButtonRef}
            aria-expanded={sidebarOpen}
            aria-controls="workspace-sidebar"
            className="icon-button mobile-menu"
            aria-label="Open navigation"
            onClick={onOpenSidebar}
          >
            <Menu size={20} />
          </button>
          {/* Pages carry their own large title, so the mobile bar shows the wordmark instead of repeating it. */}
          {workspaceView === 'chat' ? (
            <span className="topbar-title">{currentConversation?.title || 'New chat'}</span>
          ) : (
            <span className="topbar-brand" aria-hidden="true">
              <BriandMark />
              <BriandWordmark />
            </span>
          )}
          {currentConversation && workspaceView === 'chat' && (
            <button
              className="icon-button subtle"
              aria-label="Rename conversation"
              disabled={busy}
              onClick={() => onStartRename(currentConversation.title)}
            >
              <Pencil size={14} />
            </button>
          )}
        </div>
        <div className="topbar-actions">
          {workspaceView === 'chat' && selectedConversationId && currentConversation && ownerDid && (
            <button
              type="button"
              className="text-button topbar-feedback-btn"
              aria-label="Share feedback and traces"
              title="Share feedback"
              onClick={onShareFeedback}
            >
              <MessageSquare size={15} /> <span className="topbar-action-label">Share feedback</span>
            </button>
          )}
          {workspaceView === 'chat' && hasDetails && (
            <button
              type="button"
              className={`icon-button ${detailsOpen ? 'is-active' : ''}`}
              aria-pressed={detailsOpen}
              aria-label={detailsOpen ? 'Hide response details' : 'Show response details'}
              title="Response details"
              onClick={onToggleDetails}
            >
              {detailsOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
            </button>
          )}
          {workspaceView === 'chat' && selectedConversationId && (
            <button
              type="button"
              className="icon-button mobile-only-new"
              aria-label="New chat"
              disabled={busy}
              onClick={onNewChat}
            >
              <Plus size={18} />
            </button>
          )}
        </div>
      </header>

      <WorkspaceNavigation
        mobile
        inert={sidebarOpen}
        active={activeView}
        onNavigate={onNavigate}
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
              onClick={onApplyUpdate}
            >
              {appUpdate.updating ? 'Updating…' : 'Update now'}
            </button>
            {!appUpdate.updating && (
              <button type="button" className="button ghost small" onClick={onDismissUpdate}>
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
            This identity’s Enbox Node isn’t active. Activate storage in Enbox Wallet or disconnect and sign in with an
            active identity.
          </span>
          <div>
            <a href={DEFAULT_WALLET_URL} target="_blank" rel="noreferrer">
              Open Enbox Wallet
            </a>
            <button onClick={onDisconnect}>
              Disconnect <ArrowRight size={14} />
            </button>
          </div>
        </div>
      )}

      {definitionOutdated && (
        <div className="notice-banner renewal-banner page-banner" role="status">
          <span>New capabilities are ready. Update your wallet permissions to use them.</span>
          <button onClick={onRenew}>
            Update permissions <ArrowRight size={14} />
          </button>
        </div>
      )}

      {(needsRenewal || connectionState === 'expiring-soon') && (
        <div className="notice-banner renewal-banner page-banner" role="status">
          <span>
            {needsRenewal
              ? 'Your wallet authorization needs renewing before we can continue.'
              : 'Your wallet authorization expires soon.'}
          </span>
          <button onClick={onRenew}>
            Renew access <ArrowRight size={14} />
          </button>
        </div>
      )}

      {workspaceView !== 'chat' && error && (
        <div className="error-banner page-banner" role="alert">
          <span>{error}</span>
          <div>
            {connected && isTenantInactiveError(error, errorCode) && <button onClick={onDisconnect}>Disconnect</button>}
            {connected && isRenewalRequiredError(error, errorCode) && <button onClick={onRenew}>Renew access</button>}
            {isEntitlementErrorCode(errorCode) && (
              <button onClick={() => onNavigate('settings')}>Open Plan &amp; Credits</button>
            )}
            {!connected && <button onClick={onConnect}>Connect</button>}
            <button aria-label="Dismiss error" onClick={onDismissError}>
              <X size={15} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
