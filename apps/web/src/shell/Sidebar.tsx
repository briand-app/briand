import { useState, type RefObject } from 'react';
import { BriandMark, BriandWordmark } from '../shared/BriandMark';
import { ThemeToggle } from '../shared/ThemeToggle';
import {
  BookOpen,
  ChevronRight,
  Database,
  Inbox,
  LayoutGrid,
  LoaderCircle,
  MessageCircle,
  Plug,
  Plus,
  Search,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import type { Conversation } from '../api';

/** Every view the workspace can show. `inbox` and `workers` are legacy URL aliases. */
export type WorkspaceView =
  'chat' | 'activity' | 'memory' | 'data' | 'apps' | 'connections' | 'search' | 'settings' | 'workers' | 'inbox';

const destinations = [
  { view: 'chat', label: 'Chat', icon: MessageCircle, mobile: true },
  { view: 'activity', label: 'Inbox', icon: Inbox, mobile: true },
  { view: 'memory', label: 'Memory', icon: BookOpen, mobile: true },
  { view: 'data', label: 'Data', icon: Database, mobile: true },
  { view: 'apps', label: 'Apps', icon: LayoutGrid, mobile: true },
  { view: 'connections', label: 'Connected tools', icon: Plug, mobile: false },
] as const;

/** A view as it appears in navigation, with legacy aliases resolved. */
export type PrimaryView = (typeof destinations)[number]['view'] | 'search' | 'settings';

const pageTitles: Record<Exclude<PrimaryView, 'chat'>, string> = {
  activity: 'Inbox',
  memory: 'Your memory',
  data: 'Your data',
  apps: 'Your apps',
  connections: 'Connected tools',
  search: 'Search',
  settings: 'Settings',
};

export function primaryView(view: WorkspaceView): PrimaryView {
  if (view === 'workers') return 'apps';
  if (view === 'inbox') return 'activity';
  return view;
}

export function initialView(): WorkspaceView {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view');
  if (params.get('approveDraft') || view === 'inbox') return 'inbox';
  if (view === 'workers') return 'apps';
  if (view === 'usage') return 'settings';
  if (view && Object.prototype.hasOwnProperty.call(pageTitles, view)) return view as WorkspaceView;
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
  active: PrimaryView;
  onNavigate(view: PrimaryView): void;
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
            type="button"
            aria-current={view === active ? 'page' : undefined}
            className={view === active ? 'nav-button active' : 'nav-button'}
            onClick={() => onNavigate(view)}
          >
            <Icon size={mobile ? 19 : 17} />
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
  active: PrimaryView;
  pending: number;
  onNavigate(view: PrimaryView): void;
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
  const shown = conversations.filter(c => c.title.toLowerCase().includes(filter.trim().toLowerCase()));

  return (
    <aside
      id="workspace-sidebar"
      className={`sidebar ${open ? 'sidebar-open' : ''}`}
      {...(open ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Navigation' } : {})}
      onKeyDown={event => {
        if (!open) return;
        if (event.key === 'Escape') {
          onClose();
          return;
        }
        if (event.key !== 'Tab') return;
        const controls = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button:enabled, a[href], input:enabled, textarea:enabled, select:enabled, summary, [tabindex="0"]',
          ),
        ].filter(node => node.getClientRects().length > 0);
        if (!controls.length) return;
        const first = controls[0],
          last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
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
      </div>
      <div className="sidebar-actions">
        <button type="button" className="new-chat-button" disabled={busy} onClick={onNewChat}>
          <Plus size={17} /> New chat
        </button>
        <button
          type="button"
          className={`search-trigger ${active === 'search' ? 'active' : ''}`}
          disabled={!canSearch}
          aria-current={active === 'search' ? 'page' : undefined}
          onClick={() => onNavigate('search')}
        >
          <Search size={16} /> Search <kbd aria-hidden="true">{shortcut}</kbd>
        </button>
      </div>
      <WorkspaceNavigation active={active} onNavigate={onNavigate} pending={pending} />
      <div className="sidebar-section-heading">
        <span>Chats</span>
        {onImport && (
          <button type="button" className="text-button" onClick={onImport}>
            Import
          </button>
        )}
      </div>
      {conversations.length > 6 && (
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
        <ChevronRight size={16} />
      </button>
    </aside>
  );
}
