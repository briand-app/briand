import { useRef, useState, type RefObject } from 'react';
import { BriandMark, BriandWordmark } from '../shared/BriandMark';
import { ThemeToggle } from '../shared/ThemeToggle';
import { useFocusTrap } from '../shared/ui';
import {
  BookOpen,
  ChevronRight,
  Download,
  Library,
  Inbox,
  LayoutGrid,
  LoaderCircle,
  MessageCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Plug,
  Plus,
  Wallet,
  X,
} from 'lucide-react';
import { usePwaInstall } from '../pwa';
import { ChatHistory } from './ChatHistory';
import type { AccountOverviewResponse, Conversation } from '../api';
import type { DwnStorageEstimate } from './useAccountUsage';
import { UsageWidget } from './UsageWidget';
import type { WorkspaceView } from './types';

export type { WorkspaceView };

const destinations = [
  { view: 'chat', label: 'Chat', icon: MessageCircle, mobile: true },
  { view: 'activity', label: 'Inbox', icon: Inbox, mobile: true },
  { view: 'memory', label: 'Memory', icon: BookOpen, mobile: true },
  { view: 'data', label: 'Library', icon: Library, mobile: true },
  { view: 'apps', label: 'Apps', icon: LayoutGrid, mobile: true },
  { view: 'connections', label: 'Connected tools', icon: Plug, mobile: false },
] as const;

const VALID_VIEWS = new Set<WorkspaceView>(['activity', 'memory', 'data', 'apps', 'connections', 'search', 'settings']);

export function initialView(): WorkspaceView {
  const view = new URLSearchParams(window.location.search).get('view');
  if (view && VALID_VIEWS.has(view as WorkspaceView)) return view as WorkspaceView;
  return 'chat';
}

export function WorkspaceNavigation({
  mobile,
  inert,
  active,
  onNavigate,
  pending,
}: {
  mobile?: boolean;
  inert?: boolean;
  active: WorkspaceView;
  onNavigate(view: WorkspaceView): void;
  pending: number;
}) {
  return (
    <nav
      aria-label="Workspace"
      inert={inert || undefined}
      aria-hidden={inert || undefined}
      className={mobile ? 'mobile-workspace-nav' : 'primary-workspace-nav'}
    >
      {destinations
        .filter(item => !mobile || item.mobile)
        .map(({ view, label, icon: Icon }) => (
          <button
            key={view}
            title={label}
            type="button"
            aria-current={view === active ? 'page' : undefined}
            className={view === active ? 'nav-button active' : 'nav-button'}
            onClick={() => onNavigate(view)}
          >
            <Icon size={mobile ? 20 : 18} />
            <span>{label}</span>
            {view === 'activity' && pending > 0 && (
              <span className="count alert-pill" data-testid={mobile ? undefined : 'sidebar-inbox-count'}>
                {pending}
              </span>
            )}
          </button>
        ))}
    </nav>
  );
}

const compactKey = 'briand:compact-sidebar';
const installDismissedKey = 'briand:pwa-install-dismissed';
function readBoolPreference(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

export function Sidebar({
  open,
  closeButton,
  onClose,
  active,
  pending,
  onNavigate,
  busy,
  onNewChat,
  owner,
  conversations,
  selectedId,
  chatVisible,
  loading,
  onSelect,
  onDelete,
  onImport,
  wallet,
  onWallet,
  usageOverview,
  usageStorage,
}: {
  /** Whether the sidebar is open as a drawer (small screens). */
  open: boolean;
  closeButton: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  active: WorkspaceView;
  pending: number;
  onNavigate(view: WorkspaceView): void;
  busy: boolean;
  onNewChat(): void;
  owner?: string;
  conversations: Conversation[];
  selectedId: string | null;
  /** Highlight the selected chat only while the chat view is showing. */
  chatVisible: boolean;
  loading: boolean;
  onSelect(id: string): void;
  onDelete(conversation: Conversation): void;
  onImport?: () => void;
  wallet: {
    connected: boolean;
    connecting?: boolean;
    initializing?: boolean;
    settingUp?: boolean;
    label: string;
    warning: boolean;
    avatarUrl?: string;
  };
  onWallet(): void;
  usageOverview?: AccountOverviewResponse | null;
  usageStorage?: DwnStorageEstimate;
}) {
  const [compact, setCompact] = useState(() => readBoolPreference(compactKey));
  const [installDismissed, setInstallDismissed] = useState(() => readBoolPreference(installDismissedKey));
  const pwa = usePwaInstall();
  const showInstallCard = !pwa.isStandalone && !installDismissed && (pwa.canPrompt || pwa.isIosSafari);
  const installAppTitle = 'Install Private Briand';
  function dismissInstallCard() {
    setInstallDismissed(true);
    try {
      localStorage.setItem(installDismissedKey, 'true');
    } catch {
      // Still hides the card for this session if storage is blocked.
    }
  }
  const toggleLabel = compact ? 'Expand sidebar' : 'Collapse sidebar';
  function toggleCompact() {
    setCompact(!compact);
    try {
      localStorage.setItem(compactKey, String(!compact));
    } catch {
      // The current session still works if browser storage is unavailable.
    }
  }
  const sidebarRef = useRef<HTMLElement>(null);
  useFocusTrap(sidebarRef, {
    active: open,
    onEscape: onClose,
    autoFocus: false,
    restoreFocus: false,
    stopEscapePropagation: false,
  });
  return (
    <aside
      ref={sidebarRef}
      id="workspace-sidebar"
      data-compact={compact}
      className={`sidebar ${open ? 'sidebar-open' : ''}`}
      {...(open ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Navigation' } : {})}
    >
      {open && (
        <button
          type="button"
          ref={closeButton}
          className="icon-button drawer-close"
          aria-label="Close menu"
          onClick={onClose}
        >
          <X size={18} />
        </button>
      )}
      <div className="sidebar-head">
        <a
          aria-label="Briand"
          className="brand"
          href="#"
          onClick={event => {
            event.preventDefault();
            onNavigate('chat');
          }}
        >
          <BriandMark />
          <BriandWordmark />
        </a>
        <ThemeToggle />
        <button
          type="button"
          className="icon-button sidebar-toggle"
          aria-expanded={!compact}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={toggleCompact}
        >
          {compact ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
        </button>
      </div>
      <div className="sidebar-actions">
        <button type="button" className="new-chat-button" title="New chat" disabled={busy} onClick={onNewChat}>
          <Plus size={18} /> <span>New chat</span>
        </button>
      </div>
      <WorkspaceNavigation active={active} onNavigate={onNavigate} pending={pending} />
      <ChatHistory
        key={owner}
        owner={owner}
        conversations={conversations}
        selectedId={chatVisible ? selectedId : null}
        busy={busy}
        loading={loading}
        onDelete={onDelete}
        onSelect={onSelect}
        onImport={onImport}
      />
      {showInstallCard && (
        <div className="sidebar-install-card">
          {pwa.canPrompt ? (
            <button
              type="button"
              className="sidebar-install-main"
              disabled={pwa.installing}
              onClick={() => void pwa.promptInstall()}
            >
              <Download size={15} aria-hidden="true" />
              <span>
                <strong>{installAppTitle}</strong>
                <small>App icon &amp; faster launch</small>
              </span>
            </button>
          ) : (
            <div className="sidebar-install-main">
              <Download size={15} aria-hidden="true" />
              <span>
                <strong>{installAppTitle}</strong>
                <small>Tap Share → Add to Home Screen</small>
              </span>
            </div>
          )}
          <button
            type="button"
            className="icon-button subtle sidebar-install-dismiss"
            aria-label="Dismiss install prompt"
            onClick={dismissInstallCard}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {wallet.connected && usageOverview && usageStorage && (
        <UsageWidget
          overview={usageOverview}
          storage={usageStorage}
          compact={compact}
          onOpenSettings={() => {
            onClose();
            onNavigate('settings');
          }}
        />
      )}
      <button
        type="button"
        className={`sidebar-account ${active === 'settings' ? 'active' : ''}`}
        title={wallet.connected ? 'Settings and identity' : 'Connect wallet'}
        aria-current={active === 'settings' ? 'page' : undefined}
        disabled={!wallet.connected && (wallet.connecting || wallet.initializing)}
        onClick={onWallet}
      >
        <span className={`account-avatar ${wallet.connected ? 'connected' : ''}`}>
          {wallet.initializing || (!wallet.connected && wallet.connecting) || wallet.settingUp ? (
            <LoaderCircle size={17} className="spin" />
          ) : wallet.connected && wallet.avatarUrl ? (
            <img src={wallet.avatarUrl} alt="" className="account-avatar-img" />
          ) : (
            <Wallet size={17} />
          )}
          {wallet.connected && <span className={`status-dot ${wallet.warning ? 'warn' : ''}`} />}
        </span>
        <span className="account-text">
          <strong>
            {wallet.initializing
              ? 'Checking session…'
              : wallet.connected
                ? wallet.label
                : wallet.connecting
                  ? 'Opening wallet…'
                  : 'Connect wallet'}
          </strong>
          <small>
            {wallet.initializing
              ? 'Looking for an active sign-in'
              : wallet.settingUp
                ? 'Preparing your Briand workspace'
                : wallet.connected
                  ? 'Settings and identity'
                  : wallet.connecting
                    ? 'Finish in Enbox Wallet'
                    : 'Sign in with Enbox Wallet'}
          </small>
        </span>
        {wallet.connected ? <Settings size={18} /> : <ChevronRight size={16} />}
      </button>
    </aside>
  );
}
