import { Fragment, useEffect, useMemo, useState } from 'react';
import { Import, LoaderCircle, MessageSquare, Pin, PinOff, Search, Trash2 } from 'lucide-react';
import type { Conversation } from '../api';
import { dayNumber } from '../chat/chat-dates';
import { browserData } from '../enbox';

const pinKey = 'pinned-chats';
const importedTitle = /^\[(Claude|ChatGPT)\]\s*/;

function groupChats(chats: Conversation[], pins: string[], filter: string, today: number) {
  const groups: Record<string, Conversation[]> = {
    Pinned: [],
    Today: [],
    Yesterday: [],
    'Previous 7 days': [],
    Earlier: [],
  };
  const pinned = new Set(pins);
  const term = filter.trim().toLowerCase();
  for (const chat of chats) {
    if (term && !chat.title.toLowerCase().includes(term)) continue;
    const age = today - dayNumber(new Date(chat.updatedAt || chat.createdAt));
    const group = pinned.has(chat.id)
      ? 'Pinned'
      : age <= 0
        ? 'Today'
        : age === 1
          ? 'Yesterday'
          : age <= 7
            ? 'Previous 7 days'
            : 'Earlier';
    groups[group].push(chat);
  }
  return Object.entries(groups).filter(([, items]) => items.length);
}

/** Keyed by wallet in Sidebar. Only IDs go into the owner's local secret store. */
export function ChatHistory({
  owner,
  conversations,
  selectedId,
  loading,
  busy,
  onSelect,
  onDelete,
  onImport,
}: {
  owner?: string;
  conversations: Conversation[];
  selectedId: string | null;
  loading: boolean;
  busy: boolean;
  onSelect(id: string): void;
  onDelete(conversation: Conversation): void;
  onImport?: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [pins, setPins] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!owner) return;
    let active = true;
    browserData
      .readLocalState<unknown>(owner, pinKey)
      .then(value => {
        if (!active) return;
        if (Array.isArray(value)) setPins(value.filter(id => typeof id === 'string'));
        setReady(true);
      })
      .catch(() => {
        if (active) setError('Couldn’t load pins on this device.');
      });
    return () => {
      active = false;
    };
  }, [owner]);

  useEffect(() => {
    if (!conversations.length) setFilter('');
  }, [conversations.length]);

  async function togglePin(id: string, pinned: boolean) {
    if (!owner || !ready || saving) return;
    const next = pinned ? pins.filter(pin => pin !== id) : [id, ...pins];
    setSaving(true);
    try {
      await browserData.writeLocalState(owner, pinKey, next);
      setPins(next);
      setError('');
    } catch {
      setError('Couldn’t save pins on this device. Try again.');
    } finally {
      setSaving(false);
    }
  }

  const today = dayNumber(new Date());
  const groups = useMemo(() => groupChats(conversations, pins, filter, today), [conversations, pins, filter, today]);
  return (
    <>
      <div className="sidebar-section-heading">
        <span>Chats</span>
        {onImport && (
          <button type="button" className="text-button" onClick={onImport}>
            <Import size={14} /> Import
          </button>
        )}
      </div>
      {(conversations.length > 6 || filter) && (
        <label className="sidebar-filter">
          <Search size={14} />
          <input
            type="search"
            aria-label="Search conversations"
            placeholder="Filter chats"
            value={filter}
            onChange={e => setFilter(e.target.value)}
          />
        </label>
      )}
      <div className="conversation-list">
        {error && (
          <div className="sidebar-empty" role="alert">
            {error}
          </div>
        )}
        {loading && !conversations.length ? (
          <div className="sidebar-empty">
            <LoaderCircle className="spin" size={15} /> Loading chats…
          </div>
        ) : !groups.length ? (
          <div className="sidebar-empty">{filter ? 'No chats match.' : 'Your chats will appear here.'}</div>
        ) : (
          groups.flatMap(([group, chats]) => {
            const pinned = group === 'Pinned';
            return chats.map((chat, index) => {
              const source = importedTitle.exec(chat.title);
              const active = selectedId === chat.id;
              return (
                <Fragment key={chat.id}>
                  {index === 0 && <h3 className="history-group">{group}</h3>}
                  <div className={`conversation-row${active ? ' selected' : ''}${pinned ? ' pinned' : ''}`}>
                    <button
                      type="button"
                      aria-current={active || undefined}
                      disabled={busy && !active}
                      onClick={() => onSelect(chat.id)}
                      title={chat.title}
                    >
                      {pinned ? <Pin size={15} aria-hidden="true" /> : <MessageSquare size={15} aria-hidden="true" />}
                      <span>{source ? chat.title.slice(source[0].length) : chat.title}</span>
                      {source && <span className="conversation-source">{source[1]}</span>}
                    </button>
                    <div className="history-actions">
                      {ready && (
                        <button
                          type="button"
                          className="conversation-pin"
                          aria-label={`${pinned ? 'Unpin' : 'Pin'} ${chat.title}`}
                          title={pinned ? 'Unpin chat' : 'Pin on this device'}
                          disabled={saving}
                          onClick={() => void togglePin(chat.id, pinned)}
                        >
                          {pinned ? <PinOff size={14} /> : <Pin size={14} />}
                        </button>
                      )}
                      <button
                        type="button"
                        className="conversation-delete"
                        title="Delete chat"
                        disabled={busy}
                        aria-label={`Delete ${chat.title}`}
                        onClick={() => onDelete(chat)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                </Fragment>
              );
            });
          })
        )}
      </div>
    </>
  );
}
