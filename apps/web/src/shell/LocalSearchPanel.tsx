import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Search } from 'lucide-react';
import { isActiveMemory, resolveMemorySet } from '@briand/shared/memory';
import type { Conversation, Memory, Message } from '../api';
import { BriandMark } from '../shared/BriandMark';
import { PageHeader } from '../shared/ui';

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
  memoryId?: string;
}

const KINDS: ReadonlyArray<[SearchKind, string]> = [
  ['', 'Everything'],
  ['memory', 'Memories'],
  ['conversation', 'Conversations'],
];

const MAX_RESULTS = 50;

/** Lightweight in-memory filter over already-loaded memories, conversations, and loaded messages. */
export function LocalSearchPanel({
  conversations,
  memories,
  messages,
  onOpenConversation,
  onOpenMemory,
}: {
  conversations: Conversation[];
  memories: Memory[];
  messages: Message[];
  onOpenConversation: (id: string) => void;
  onOpenMemory: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<SearchKind>('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const entries = useMemo<SearchEntry[]>(() => {
    const activeMemories = resolveMemorySet(memories).filter(isActiveMemory);
    const items: SearchEntry[] = [];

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

    for (const msg of messages) {
      if (!msg.content?.trim() || !msg.conversationId) continue;
      items.push({
        id: `msg:${msg.id}`,
        kind: 'conversation',
        label: msg.role === 'assistant' ? 'Assistant reply' : 'Your message',
        text: msg.content,
        haystack: msg.content.toLowerCase(),
        updatedAt: msg.createdAt,
        conversationId: msg.conversationId,
      });
    }

    items.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    return items;
  }, [conversations, memories, messages]);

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

  const openEntry = (entry: SearchEntry) => {
    if (entry.conversationId) onOpenConversation(entry.conversationId);
    else if (entry.memoryId) onOpenMemory(entry.memoryId);
  };

  return (
    <section className="page narrow" aria-label="Search your data">
      <PageHeader title="Search" description="Filter your loaded memories and conversations privately in memory." />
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

      <div className="search-meta">
        <span>
          {query.trim()
            ? `${hits.length} ${hits.length === 1 ? 'result' : 'results'}`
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
        {!hits.length && (
          <div className="empty-state">
            <div className="empty-briand">
              <BriandMark className="lively" follow />
            </div>
            <h3>{query.trim() ? 'No matches' : 'Start typing to search'}</h3>
            <p>
              {query.trim()
                ? 'Try another phrase or switch the filter above.'
                : 'Matches across your memories and loaded conversations appear as you type.'}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
