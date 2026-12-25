import { useEffect, useRef, useState, type RefObject } from 'react';
import { BriandMark, BriandWordmark } from '../shared/BriandMark';
import { ThemeToggle } from '../shared/ThemeToggle';
import { useFocusTrap } from '../shared/ui';
import {
  BookOpen,
  ChevronRight,
  Database,
  Inbox,
  LayoutGrid,
  LoaderCircle,
  MessageCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  MessageSquare,
  Import,
  Plug,
  Plus,
  Search,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import type { Conversation } from '../api';
import type { WorkspaceView } from './types';

export type { WorkspaceView };

const destinations = [
  { view: 'chat', label: 'Chat', icon: MessageCircle, mobile: true },
  { view: 'activity', label: 'Inbox', icon: Inbox, mobile: true },
  { view: 'memory', label: 'Memory', icon: BookOpen, mobile: true },
  { view: 'data', label: 'Data', icon: Database, mobile: true },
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
function readCompactPreference() {
  try {
    return localStorage.getItem(compactKey) === 'true';
  } catch {
    return false;
  }
}

const shortcut = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K';
const importedTitle = /^\[(Claude|ChatGPT)\]\s*/;

export function Sidebar({
  open,
  closeButton,
  onClose,
  active,
  pending,
  onNavigate,
  busy,
  canSearch,
  onNewChat,
  conversations,
  selectedId,
  chatVisible,
  loading,
  onSelect,
  onDelete,
  onImport,
  wallet,
  onWallet,
}: {
  /** Whether the sidebar is open as a drawer (small screens). */
  open: boolean;
  closeButton: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  active: WorkspaceView;
  pending: number;
  onNavigate(view: WorkspaceView): void;
  busy: boolean;
  canSearch: boolean;
  onNewChat(): void;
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
}) {
  const [filter, setFilter] = useState('');
  const [compact, setCompact] = useState(readCompactPreference);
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
  useEffect(() => {
    if (conversations.length === 0 && filter) setFilter('');
  }, [conversations.length, filter]);
  useFocusTrap(sidebarRef, {
    active: open,
    onEscape: onClose,
    autoFocus: false,
    restoreFocus: false,
    stopEscapePropagation: false,
  });
  const shown = conversations.filter(c => c.title.toLowerCase().includes(filter.trim().toLowerCase()));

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
        <button
          type="button"
          className={`search-trigger ${active === 'search' ? 'active' : ''}`}
          title="Search"
          disabled={!canSearch}
          aria-current={active === 'search' ? 'page' : undefined}
          onClick={() => onNavigate('search')}
        >
          <Search size={17} /> <span>Search</span> <kbd aria-hidden="true">{shortcut}</kbd>
        </button>
      </div>
      <WorkspaceNavigation active={active} onNavigate={onNavigate} pending={pending} />
      <div className="sidebar-section-heading">
        <span>Recent chats</span>
        {onImport && (
          <button type="button" className="text-button" onClick={onImport}>
            <Import size={14} /> Import
          </button>
        )}
      </div>
      {(conversations.length > 6 || filter.length > 0) && (
        <label className="sidebar-filter">
          <Search size={14} />
          <input
            aria-label="Search conversations"
            placeholder="Filter chats"
            value={filter}
            onChange={event => setFilter(event.target.value)}
          />
        </label>
      )}
      <div className="conversation-list">
        {loading && !conversations.length ? (
          <div className="sidebar-empty">
            <LoaderCircle className="spin" size={15} /> Loading chats…
          </div>
        ) : shown.length ? (
          shown.map(conversation => {
            const source = importedTitle.exec(conversation.title);
            return (
              <div
                key={conversation.id}
                className={`conversation-row ${chatVisible && selectedId === conversation.id ? 'selected' : ''}`}
              >
                <button
                  disabled={busy && selectedId !== conversation.id}
                  onClick={() => onSelect(conversation.id)}
                  title={conversation.title}
                >
                  <MessageSquare size={15} aria-hidden="true" />
                  <span>{source ? conversation.title.slice(source[0].length) : conversation.title}</span>
                  {source && <span className="conversation-source">{source[1]}</span>}
                </button>
                <button
                  className="conversation-delete"
                  disabled={busy}
                  aria-label={`Delete ${conversation.title}`}
                  onClick={() => onDelete(conversation)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            );
          })
        ) : (
          <div className="sidebar-empty">{filter ? 'No chats match.' : 'Your chats will appear here.'}</div>
        )}
      </div>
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
