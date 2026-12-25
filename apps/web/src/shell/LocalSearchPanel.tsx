import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  ArrowUpRight,
  BookOpen,
  CornerDownLeft,
  History,
  Layers,
  LockKeyhole,
  MessageSquare,
  MessagesSquare,
  Search,
  X,
} from 'lucide-react';
import { isActiveMemory, resolveMemorySet } from '@briand/shared/memory';
import type { Message } from '../api';
import { browserData } from '../enbox';
import { errorText, timeAgo } from '../shared/ui';
import { SectionIllustration } from '../shared/SectionIllustration';
import type { WorkspaceAppState } from './useWorkspaceApp';
import './search.css';

type SearchKind = '' | 'memory' | 'conversation';

interface SearchEntry {
  id: string;
  kind: 'memory' | 'conversation';
  label: string;
  badge?: string;
  text: string;
  haystack: string;
  updatedAt?: string;
  conversationId?: string;
  messageId?: string;
  memoryId?: string;
}

const KINDS = [
  ['', 'All', Layers],
  ['conversation', 'Chats', MessageSquare],
  ['memory', 'Memories', BookOpen],
] as const;
const shortcut = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘ K' : 'Ctrl K';
const MAX_RECENT = 6;
const MAX_RESULTS = 50;
const MAX_INDEXED_MESSAGES = 5_000;

function hasSearchableText(
  msg: Message | undefined | null,
): msg is Message & { conversationId: string; content: string } {
  return Boolean(msg?.id && msg.conversationId && typeof msg.content === 'string' && msg.content.trim());
}

/** Show the matching passage even when it's far down a long message.
 * Search remains literal and React escapes every piece of the original text. */
function excerpt(text: string, pattern: RegExp) {
  const match = pattern.exec(text);
  const start = Math.max(0, (match?.index ?? 0) - 80);
  const end = start + Math.max(280, (match?.[0].length ?? 0) + 160);
  return (
    <>
      {start > 0 && '…'}
      {text
        .slice(start, end)
        .split(pattern)
        .map((piece, i) => (i % 2 ? <mark key={i}>{piece}</mark> : piece))}
      {end < text.length && '…'}
    </>
  );
}

type SearchProps = { app: WorkspaceAppState; ownerDid: string };

/** Opening search leaves the current pane, draft and scroll position intact. */
export function WorkspaceSearch({ app, ownerDid }: SearchProps) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  function close() {
    // Close before React unmounts the dialog so the browser restores the
    // original control (including the insertion point in an unsent draft).
    dialog.current?.close();
    setOpen(false);
  }

  useEffect(() => {
    function onShortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      event.preventDefault();
      setOpen(true);
    }
    window.addEventListener('keydown', onShortcut);
    window.addEventListener('popstate', close);
    return () => {
      window.removeEventListener('keydown', onShortcut);
      window.removeEventListener('popstate', close);
    };
  }, []);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!open || !node) return;
    node.showModal();
    // A mobile keyboard can shrink the visual viewport without resizing the page.
    const viewport = window.visualViewport;
    const resize = () => node.style.setProperty('--visible-height', (viewport?.height ?? window.innerHeight) + 'px');
    resize();
    viewport?.addEventListener('resize', resize);
    return () => {
      viewport?.removeEventListener('resize', resize);
      node.close();
    };
  }, [open]);

  return (
    <>
      <button
        type="button"
        className="workspace-search"
        aria-haspopup="dialog"
        aria-label="Search chats and memories"
        aria-keyshortcuts="Control+k Meta+k"
        title={`Search chats and memories (${shortcut})`}
        onClick={() => setOpen(true)}
      >
        <Search size={18} aria-hidden="true" />
        <span>
          Search<span className="search-scope"> chats and memories</span>
        </span>
        <kbd aria-hidden="true">{shortcut}</kbd>
      </button>
      {open && (
        <dialog
          ref={dialog}
          aria-label="Search chats and memories"
          className="search-dialog"
          onCancel={close}
          onClick={event => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <LocalSearchPanel app={app} ownerDid={ownerDid} onClose={close} />
        </dialog>
      )}
    </>
  );
}

/** The dialog and existing ?view=search links share one local search surface. */
export function LocalSearchPanel({ app, ownerDid, onClose }: SearchProps & { onClose(): void }) {
  const {
    chat,
    nav,
    data: { conversations, memories, loadingData: loading },
  } = app;
  const resultsRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<SearchKind>('');
  const [loadedMessages, setLoadedMessages] = useState<Message[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(true);
  const [messagesError, setMessagesError] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onConversationsUpdated = () => setReloadNonce(n => n + 1);
    window.addEventListener('enbox:conversations-updated', onConversationsUpdated);
    return () => window.removeEventListener('enbox:conversations-updated', onConversationsUpdated);
  }, []);

  const conversationIdsKey = useMemo(
    () => [...new Set(conversations.map(c => c.id))].sort().join('\0'),
    [conversations],
  );

  useEffect(() => {
    let active = true;
    const activeConversations = conversationIdsKey ? conversationIdsKey.split('\0').map(id => ({ id })) : [];
    setLoadingMessages(true);
    setMessagesError('');
    void browserData
      .listAllProjectedMessages(activeConversations, ownerDid)
      .then(rows => {
        if (!active || browserData.getSnapshot().did !== ownerDid) return;
        const list = (Array.isArray(rows) ? rows : [])
          .filter(hasSearchableText)
          .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
          .slice(0, MAX_INDEXED_MESSAGES);
        setLoadedMessages(list);
        setMessagesError('');
      })
      .catch(err => {
        if (!active || browserData.getSnapshot().did !== ownerDid) return;
        setLoadedMessages([]);
        const detail = errorText(err);
        setMessagesError(
          detail ? `Couldn’t load conversation messages: ${detail}` : 'Couldn’t load conversation messages.',
        );
      })
      .finally(() => {
        if (active) setLoadingMessages(false);
      });
    return () => {
      active = false;
    };
  }, [ownerDid, conversationIdsKey, reloadNonce]);

  const entries = useMemo<SearchEntry[]>(() => {
    const activeMemories = resolveMemorySet(memories).filter(isActiveMemory);
    const items: SearchEntry[] = [];
    const conversationTitles = new Map<string, string>();

    for (const memory of activeMemories) {
      const category = memory.category || memory.kind;
      items.push({
        id: `memory:${memory.id}`,
        kind: 'memory',
        label: 'Memory',
        badge: category,
        text: memory.content,
        haystack: `${memory.content} ${category ?? ''}`.toLowerCase(),
        updatedAt: memory.updatedAt || memory.createdAt,
        memoryId: memory.id,
      });
    }

    for (const conv of conversations) {
      const title = conv.title?.trim() || 'Untitled conversation';
      conversationTitles.set(conv.id, title);
      items.push({
        id: `conv:${conv.id}`,
        kind: 'conversation',
        label: 'Conversation',
        text: title,
        haystack: title.toLowerCase(),
        updatedAt: conv.updatedAt || conv.createdAt,
        conversationId: conv.id,
      });
    }

    const seenMessages = new Set<string>();
    for (const msg of loadedMessages) {
      if (!hasSearchableText(msg) || !conversationTitles.has(msg.conversationId)) continue;
      const key = msg.logicalId || msg.id;
      if (seenMessages.has(key)) continue;
      seenMessages.add(key);
      const convTitle = conversationTitles.get(msg.conversationId);
      items.push({
        id: `msg:${msg.id}`,
        kind: 'conversation',
        label: msg.role === 'assistant' ? 'Briand’s reply' : 'Your message',
        badge: convTitle,
        text: msg.content,
        haystack: `${msg.content} ${convTitle ?? ''}`.toLowerCase(),
        updatedAt: msg.createdAt,
        conversationId: msg.conversationId,
        messageId: msg.id,
      });
    }

    items.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    return items;
  }, [conversations, loadedMessages, memories]);

  const term = query.trim().toLowerCase();
  const { hits, pattern, hasMore } = useMemo(() => {
    const scoped = kind ? entries.filter(entry => entry.kind === kind) : entries;
    if (!term) {
      // Show recent destinations, not individual messages or a saved query history.
      const recent = scoped.filter(entry => !entry.messageId).slice(0, MAX_RECENT);
      return { hits: recent, pattern: null, hasMore: false };
    }
    const tokens = [...new Set(term.split(/\s+/))];
    const matches = (text: string) => tokens.every(token => text.includes(token));
    const matched: SearchEntry[] = [];
    for (const entry of scoped) {
      if (!matches(entry.haystack)) continue;
      // A title hit already has its own row. Keep replies only if their body
      // contributes to the match, including combined title + message queries.
      if (entry.messageId && entry.badge && matches(entry.badge.toLowerCase()) && !matches(entry.text.toLowerCase()))
        continue;
      matched.push(entry);
      if (matched.length > MAX_RESULTS) break;
    }
    const literals = tokens
      .sort((a, b) => b.length - a.length)
      .map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return {
      hits: matched.slice(0, MAX_RESULTS),
      pattern: new RegExp('(' + literals.join('|') + ')', 'iu'),
      hasMore: matched.length > MAX_RESULTS,
    };
  }, [entries, kind, term]);

  useEffect(() => {
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  }, [term, kind]);

  const pending = loading || loadingMessages;
  function openEntry(entry: SearchEntry) {
    onClose();
    if (entry.conversationId) {
      void chat.selectConversation(
        entry.conversationId,
        false,
        entry.messageId ? { messageId: entry.messageId } : undefined,
      );
      nav.setDetailsOpen(false);
    } else if (entry.memoryId) {
      nav.navigateTo({ view: 'memory', memoryId: entry.memoryId });
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.select();
      return;
    }
    const fromInput = event.target === inputRef.current;
    if (fromInput && event.key === 'Enter' && hits[0]) {
      event.preventDefault();
      openEntry(hits[0]);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = Array.from(resultsRef.current?.querySelectorAll<HTMLButtonElement>('.search-result') ?? []);
    const index = rows.findIndex(row => row === event.target);
    if ((!fromInput && index < 0) || !rows.length) return;
    event.preventDefault();
    const next = event.key === 'ArrowDown' ? index + 1 : fromInput ? rows.length - 1 : index - 1;
    if (next < 0) inputRef.current?.focus();
    else rows[next]?.focus();
  }

  return (
    <section className="search-panel" aria-label="Search your data" onKeyDown={onKeyDown}>
      <div className="search-field">
        <Search size={21} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          aria-label="Search"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search chats and memories"
          maxLength={1000}
        />
        {query && (
          <button
            type="button"
            className="icon-button"
            aria-label="Clear search"
            onClick={() => {
              setQuery('');
              inputRef.current?.focus();
            }}
          >
            <X size={17} />
          </button>
        )}
        <button type="button" className="search-close" aria-label="Close search" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="search-filters" role="group" aria-label="Search in">
        {KINDS.map(([value, label, Icon]) => (
          <button
            key={label}
            type="button"
            aria-pressed={kind === value}
            onClick={() => {
              setKind(value);
              inputRef.current?.focus();
            }}
          >
            <Icon size={15} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
      {messagesError && (
        <div className="error-banner" role="alert">
          <span>{messagesError}</span>
          <button type="button" disabled={loadingMessages} onClick={() => setReloadNonce(n => n + 1)}>
            Retry
          </button>
        </div>
      )}
      <div className={term ? 'search-results' : 'search-results is-recent'} ref={resultsRef}>
        <div className="search-meta" role="status">
          {!term && hits.length > 0 && (
            <>
              <History size={14} />{' '}
              {kind === 'conversation' ? 'Recent chats' : kind === 'memory' ? 'Recent memories' : 'Recent'}
            </>
          )}
          {term &&
            hits.length > 0 &&
            (hasMore ? `First ${MAX_RESULTS} matches` : `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`)}
          {pending && <span>{term ? 'Searching…' : 'Loading…'}</span>}
          {!pending && !hits.length && <span className="sr-only">{term ? 'No matches' : 'No recent items'}</span>}
        </div>
        {hits.map(hit => {
          const isMemory = hit.kind === 'memory';
          const title = hit.messageId ? hit.label : isMemory ? 'Memory' : hit.text;
          const Icon = isMemory ? BookOpen : hit.messageId ? MessagesSquare : MessageSquare;
          return (
            <button type="button" className="search-result" key={hit.id} onClick={() => openEntry(hit)}>
              <span className="sr-only">Open </span>
              <span
                className={
                  isMemory ? 'result-icon is-memory' : hit.messageId ? 'result-icon is-message' : 'result-icon'
                }
              >
                <Icon size={18} aria-hidden="true" />
              </span>
              <span className="result-body">
                <span className="result-title">
                  <strong>{pattern && !isMemory && !hit.messageId ? excerpt(title, pattern) : title}</strong>
                  {hit.badge && <small>{pattern ? excerpt(hit.badge, pattern) : hit.badge}</small>}
                  {hit.updatedAt && <time dateTime={hit.updatedAt}>{timeAgo(hit.updatedAt)}</time>}
                </span>
                {(hit.messageId || isMemory) && (
                  <span className="result-excerpt">{pattern ? excerpt(hit.text, pattern) : hit.text}</span>
                )}
              </span>
              <ArrowUpRight className="result-arrow" size={16} aria-hidden="true" />
            </button>
          );
        })}
        {!pending && !hits.length && (
          <div className="search-empty">
            <SectionIllustration section="search" />
            <h2>
              {term
                ? 'No matches'
                : kind === 'memory'
                  ? 'No saved memories yet'
                  : kind === 'conversation'
                    ? 'No chats yet'
                    : 'Nothing to search yet'}
            </h2>
            <p>
              {term ? 'Try a shorter phrase or a different filter.' : 'Your chats and saved memories will appear here.'}
            </p>
          </div>
        )}
      </div>
      <footer className="search-footer">
        <span>
          <LockKeyhole size={13} /> Search stays on this device
        </span>
        <span className="search-keys" aria-hidden="true">
          <kbd>↑</kbd>
          <kbd>↓</kbd> Navigate{' '}
          <kbd>
            <CornerDownLeft size={12} />
          </kbd>{' '}
          Open <kbd>Esc</kbd> Close
        </span>
      </footer>
    </section>
  );
}
