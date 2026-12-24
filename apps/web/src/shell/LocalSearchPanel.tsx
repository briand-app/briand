import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Search } from 'lucide-react';
import { isActiveMemory, resolveMemorySet } from '@briand/shared/memory';
import type { Conversation, Memory, Message } from '../api';
import { browserData } from '../enbox';
import { BriandMark } from '../shared/BriandMark';
import { errorText, PageHeader, PanelFallback } from '../shared/ui';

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

const KINDS: ReadonlyArray<[SearchKind, string]> = [
  ['', 'Everything'],
  ['memory', 'Memories'],
  ['conversation', 'Conversations'],
];

const MAX_RESULTS = 50;
const MAX_INDEXED_MESSAGES = 5_000;

function hasSearchableText(
  msg: Message | undefined | null,
): msg is Message & { conversationId: string; content: string } {
  return Boolean(msg?.id && msg.conversationId && typeof msg.content === 'string' && msg.content.trim());
}

/** Lightweight in-memory filter over memories, conversations, and on-demand conversation messages. */
export function LocalSearchPanel({
  ownerDid,
  loading = false,
  conversations,
  memories,
  messages,
  onOpenConversation,
  onOpenMemory,
}: {
  ownerDid: string;
  loading?: boolean;
  conversations: Conversation[];
  memories: Memory[];
  messages: Message[];
  onOpenConversation: (id: string, messageId?: string) => void;
  onOpenMemory: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<SearchKind>('');
  const [loadedMessages, setLoadedMessages] = useState<Message[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(true);
  const [messagesError, setMessagesError] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const loadedForOwnerRef = useRef(ownerDid);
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
    if (loadedForOwnerRef.current !== ownerDid) {
      loadedForOwnerRef.current = ownerDid;
      setLoadedMessages([]);
    }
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

    const mergedMessages = new Map<string, Message>();
    for (const msg of loadedMessages) {
      if (!hasSearchableText(msg) || !conversationTitles.has(msg.conversationId)) continue;
      const key = msg.logicalId || msg.id;
      if (!mergedMessages.has(key)) mergedMessages.set(key, msg);
    }
    for (const msg of messages) {
      if (!hasSearchableText(msg) || msg.id.startsWith('stream-') || !conversationTitles.has(msg.conversationId)) {
        continue;
      }
      mergedMessages.set(msg.logicalId || msg.id, msg);
    }

    for (const msg of mergedMessages.values()) {
      if (!hasSearchableText(msg)) continue;
      const convTitle = conversationTitles.get(msg.conversationId);
      items.push({
        id: `msg:${msg.id}`,
        kind: 'conversation',
        label: msg.role === 'assistant' ? 'Assistant reply' : 'Your message',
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
  }, [conversations, loadedMessages, memories, messages]);

  const hits = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return [];
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const matched: SearchEntry[] = [];
    for (const entry of entries) {
      if (kind && entry.kind !== kind) continue;
      if (tokens.every(token => entry.haystack.includes(token))) {
        matched.push(entry);
        if (matched.length >= MAX_RESULTS) break;
      }
    }
    return matched;
  }, [entries, kind, query]);

  const isLoading = Boolean(loading || loadingMessages);

  const openEntry = (entry: SearchEntry) => {
    if (entry.conversationId) onOpenConversation(entry.conversationId, entry.messageId);
    else if (entry.memoryId) onOpenMemory(entry.memoryId);
  };

  return (
    <section className="page narrow" aria-label="Search your data">
      <PageHeader title="Search" description="Filter your memories and conversations privately on this device." />
      <label className="search-box">
        <Search size={19} aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          aria-label="Search"
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="A person, project, place or phrase…"
          maxLength={1000}
        />
      </label>
      <div className="search-controls">
        <div className="chip-row" role="tablist" aria-label="Sources">
          {KINDS.map(([value, label]) => (
            <button
              key={label}
              type="button"
              role="tab"
              className="chip"
              aria-selected={kind === value}
              onClick={() => setKind(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {messagesError && (
        <div className="error-banner" role="alert" style={{ marginBottom: 12 }}>
          <span>{messagesError}</span>
          <div>
            <button type="button" disabled={loadingMessages} onClick={() => setReloadNonce(n => n + 1)}>
              Retry
            </button>
          </div>
        </div>
      )}

      <div className="search-meta">
        <span>
          {query.trim()
            ? isLoading && !hits.length
              ? 'Searching…'
              : `${hits.length} ${hits.length === 1 ? 'result' : 'results'}${isLoading ? ' · Loading messages…' : ''}`
            : isLoading
              ? entries.length > 0
                ? `${entries.length} ${entries.length === 1 ? 'item' : 'items'} loaded · Loading messages…`
                : 'Loading your memories and conversations…'
              : `${entries.length} ${entries.length === 1 ? 'item' : 'items'} loaded`}
        </span>
      </div>

      <div className="search-results" aria-live="polite">
        {hits.map(hit => (
          <article className="card search-result" key={hit.id}>
            <div className="memory-meta">
              <span className="memory-kind-pill">{hit.label}</span>
              {hit.badge && <span className="pill muted">{hit.badge}</span>}
              {hit.updatedAt && <time dateTime={hit.updatedAt}>{new Date(hit.updatedAt).toLocaleDateString()}</time>}
            </div>
            <p>{hit.text}</p>
            <div className="search-result-footer">
              <button type="button" className="button secondary small" onClick={() => openEntry(hit)}>
                Open <ArrowRight size={14} />
              </button>
            </div>
          </article>
        ))}
        {!hits.length &&
          (isLoading && (query.trim() || !entries.length) ? (
            <PanelFallback
              label={query.trim() ? 'Searching your conversations…' : 'Loading your memories and conversations…'}
            />
          ) : (
            <div className="empty-state">
              <div className="empty-briand">
                <BriandMark className="lively" follow />
              </div>
              <h3>{query.trim() ? 'No matches' : 'Start typing to search'}</h3>
              <p>
                {query.trim()
                  ? 'Try another phrase or switch the filter above.'
                  : 'Matches across your memories and conversations appear as you type.'}
              </p>
            </div>
          ))}
      </div>
    </section>
  );
}
