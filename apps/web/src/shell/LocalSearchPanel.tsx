import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronDown, RefreshCw, Search, SlidersHorizontal } from 'lucide-react';
import { LocalMemoryIndex, type IndexCoverage, type IndexHit, type IndexKind } from '../memory-index';
import { browserData, browserProtocols } from '../enbox-client';
import { attachBrowserIndexUpdates, needsBrowserIndexRefresh, refreshBrowserIndex } from '../index-data';
import { PageHeader, errorText } from '../shared/ui';
import { BriandMark } from '../shared/BriandMark';

const kinds: Array<[IndexKind | '', string]> = [
  ['', 'Everything'],
  ['memory', 'Memories'],
  ['message', 'Conversations'],
  ['record', 'Saved data'],
];

function hitLabel(hit: IndexHit) {
  if (hit.path === 'conversation' && hit.recordId === hit.conversationId) return 'Conversation title';
  if (hit.kind === 'memory') return 'Memory';
  if (hit.kind === 'message') return hit.trust === 'assistant' ? 'Assistant reply' : 'Your message';
  return 'Saved record';
}

/** The readable part of a hit. The index appends field lines ("kind: fact") for matching;
 * memories and messages show those as tags instead. Saved records keep their field summary. */
function readableText(hit: IndexHit): string {
  if (hit.kind === 'record') return hit.text;
  const fieldLines = new Set(
    Object.entries(hit.fields).flatMap(([key, values]) => values.map(value => `${key}: ${value}`)),
  );
  return hit.text
    .split('\n')
    .filter(line => !fieldLines.has(line))
    .join('\n')
    .trim();
}

/** Full-page, on-device search across memories, conversations and saved records. */
export function LocalSearchPanel({
  ownerDid,
  onOpenSource,
}: {
  ownerDid: string;
  onOpenSource?: (hit: IndexHit) => void;
}) {
  const [index, setIndex] = useState<LocalMemoryIndex>();
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<IndexKind | ''>('');
  const [protocol, setProtocol] = useState('');
  const [after, setAfter] = useState('');
  const [before, setBefore] = useState('');
  const [includeAssistant, setIncludeAssistant] = useState(false);
  const [hits, setHits] = useState<IndexHit[]>([]);
  const [coverage, setCoverage] = useState<IndexCoverage>();
  const [collections, setCollections] = useState<Array<{ protocol: string; label: string }>>([]);
  const [searchError, setSearchError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const error = refreshError || searchError;

  useEffect(() => {
    mountedRef.current = true;
    input.current?.focus();
    return () => {
      mountedRef.current = false;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
    };
  }, []);

  const runRefresh = useCallback(
    async (targetIndex: LocalMemoryIndex, targetOwner: string, outerSignal?: AbortSignal) => {
      if (refreshAbortRef.current) return;
      const controller = new AbortController();
      refreshAbortRef.current = controller;
      const onOuterAbort = () => controller.abort();
      outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
      setRefreshing(true);
      setRefreshError('');
      try {
        await refreshBrowserIndex(targetIndex, targetOwner, { signal: controller.signal, background: true });
        if (!mountedRef.current || controller.signal.aborted || browserData.getSnapshot().did !== targetOwner) return;
        setRevision(rev => rev + 1);
        if (needsBrowserIndexRefresh(targetOwner)) {
          await refreshBrowserIndex(targetIndex, targetOwner, { signal: controller.signal, background: true });
          if (!mountedRef.current || controller.signal.aborted || browserData.getSnapshot().did !== targetOwner) return;
          setRevision(rev => rev + 1);
        }
      } catch (err) {
        if (mountedRef.current && !controller.signal.aborted && browserData.getSnapshot().did === targetOwner) {
          setRefreshError(errorText(err));
        }
      } finally {
        outerSignal?.removeEventListener('abort', onOuterAbort);
        if (refreshAbortRef.current === controller) {
          refreshAbortRef.current = null;
          if (mountedRef.current) setRefreshing(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    let active = true;
    void browserProtocols
      .list()
      .then(list => {
        if (!active) return;
        const seen = new Map<string, string>();
        for (const item of list) {
          if (!seen.has(item.protocol)) seen.set(item.protocol, item.label);
        }
        setCollections(
          [...seen.entries()]
            .map(([uri, label]) => ({ protocol: uri, label }))
            .sort((a, b) => a.label.localeCompare(b.label)),
        );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [ownerDid]);
  useEffect(() => {
    let stopped = false;
    let opened: LocalMemoryIndex | undefined;
    const abort = new AbortController();
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    const stopUpdates = attachBrowserIndexUpdates(ownerDid, undefined, () => {
      if (!stopped) setRevision(rev => rev + 1);
    });
    setIndex(undefined);
    setHits([]);
    setCoverage(undefined);
    setSearchError('');
    setRefreshError('');
    setRefreshing(false);
    void LocalMemoryIndex.open(ownerDid)
      .then(async value => {
        opened = value;
        if (stopped) {
          value.close();
          return;
        }
        setIndex(value);
        // Lazy-index on first Search open, and refresh again on reopen if data changed while Search was closed.
        if (needsBrowserIndexRefresh(ownerDid)) {
          await runRefresh(value, ownerDid, abort.signal);
        }
      })
      .catch(err => {
        if (!stopped) setSearchError(errorText(err));
      });
    return () => {
      stopped = true;
      abort.abort();
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      stopUpdates();
      opened?.close();
    };
  }, [ownerDid, runRefresh]);
  useEffect(() => {
    if (!index) return;
    const recheck = () => {
      if (document.visibilityState === 'visible' && needsBrowserIndexRefresh(ownerDid)) {
        void runRefresh(index, ownerDid);
      }
    };
    const onConversationsUpdated = () => {
      if (needsBrowserIndexRefresh(ownerDid)) void runRefresh(index, ownerDid);
    };
    if (needsBrowserIndexRefresh(ownerDid)) void runRefresh(index, ownerDid);
    document.addEventListener('visibilitychange', recheck);
    window.addEventListener('enbox:conversations-updated', onConversationsUpdated);
    return () => {
      document.removeEventListener('visibilitychange', recheck);
      window.removeEventListener('enbox:conversations-updated', onConversationsUpdated);
    };
  }, [index, ownerDid, runRefresh]);
  useEffect(() => {
    if (!index) return;
    let stopped = false;
    const timeout = setTimeout(() => {
      void index
        .search(query, {
          limit: 30,
          ...(kind ? { kind } : {}),
          ...(protocol.trim() ? { protocol: protocol.trim() } : {}),
          ...(after ? { after } : {}),
          ...(before ? { before: before + 'T23:59:59.999Z' } : {}),
          includeAssistant,
        })
        .then(result => {
          if (!stopped) {
            setHits(result.hits);
            setCoverage(result.coverage);
            setSearchError('');
          }
        })
        .catch(err => {
          if (!stopped) setSearchError(errorText(err));
        });
    }, 150);
    return () => {
      stopped = true;
      clearTimeout(timeout);
    };
  }, [index, query, kind, protocol, after, before, includeAssistant, revision]);

  const update = () => {
    if (!index || refreshing) return;
    void runRefresh(index, ownerDid);
  };
  const latest = coverage?.scopes
    .map(scope => scope.updatedAt)
    .sort()
    .at(-1);
  const advancedActive = !!(protocol || after || before || includeAssistant);

  return (
    <section className="page narrow" aria-label="Search your data">
      <PageHeader
        title="Search"
        description="Search your chats, memories, and saved data — privately on this device."
      />
      <label className="search-box">
        <Search size={19} aria-hidden="true" />
        <input
          ref={input}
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
          {kinds.map(([value, label]) => (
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
        <button type="button" className="text-button" disabled={!index || refreshing} onClick={() => void update()}>
          <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
          {refreshing ? 'Refreshing…' : 'Refresh index'}
        </button>
      </div>
      <details className="collapsible search-advanced" open={advancedActive || undefined}>
        <summary>
          <SlidersHorizontal size={16} /> More filters
          <ChevronDown size={16} className="chevron" />
        </summary>
        <div className="collapsible-body">
          <div className="search-advanced-grid">
            <label className="field">
              From
              <input type="date" value={after} onChange={event => setAfter(event.target.value)} />
            </label>
            <label className="field">
              Through
              <input type="date" value={before} onChange={event => setBefore(event.target.value)} />
            </label>
            <label className="field">
              Collection
              <select value={protocol} onChange={event => setProtocol(event.target.value)}>
                <option value="">Any collection</option>
                {collections.map(item => (
                  <option key={item.protocol} value={item.protocol}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={includeAssistant}
              onChange={event => setIncludeAssistant(event.target.checked)}
            />{' '}
            Include assistant replies and response summaries
          </label>
          <p className="field-hint">
            Dates match dates mentioned in the content, or when the item was last updated. Dates are in UTC.
          </p>
        </div>
      </details>

      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}

      <div className="search-meta">
        <span>
          {!coverage
            ? 'Opening search on this device…'
            : query.trim()
              ? `${hits.length} ${hits.length === 1 ? 'result' : 'results'}`
              : `${coverage.indexedSources} items searchable`}
        </span>
        {coverage && (
          <details className="search-coverage">
            <summary>{coverage.complete ? 'Everything is indexed' : 'Some data is not indexed yet'}</summary>
            <p className="field-hint">
              Results use the last data your wallet allowed this device to read
              {latest ? ` (${new Date(latest).toLocaleString()})` : ''}.
            </p>
            {coverage.truncatedSources > 0 && (
              <p className="field-hint">{coverage.truncatedSources} large items are only partly indexed.</p>
            )}
            <ul>
              {coverage.scopes.map(scope => (
                <li key={scope.scope}>
                  <code>{scope.scope}</code>
                  <span>
                    {scope.recordCount} records · {scope.status || (scope.complete ? 'complete' : 'partial')}
                  </span>
                  {scope.reason && <span>{scope.reason}</span>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      <div className="search-results" aria-live="polite">
        {hits.map(hit => (
          <article className="card search-result" key={hit.id}>
            <div className="memory-meta">
              <span className="memory-kind-pill">{hitLabel(hit)}</span>
              {hit.kind === 'memory' && hit.fields.category?.[0] && (
                <span className="pill muted">{hit.fields.category[0]}</span>
              )}
              {hit.updatedAt && <time dateTime={hit.updatedAt}>{new Date(hit.updatedAt).toLocaleDateString()}</time>}
            </div>
            <p>{readableText(hit)}</p>
            <div className="search-result-footer">
              {onOpenSource && (
                <button className="button secondary small" onClick={() => onOpenSource(hit)}>
                  Open <ArrowRight size={14} />
                </button>
              )}
              <details>
                <summary>Source details</summary>
                <dl className="kv">
                  <dt>Collection</dt>
                  <dd>{hit.protocol}</dd>
                  <dt>Path</dt>
                  <dd>{hit.path}</dd>
                  <dt>Record</dt>
                  <dd>{hit.recordId}</dd>
                  {hit.sourceMessageId && (
                    <>
                      <dt>Message</dt>
                      <dd>{hit.sourceMessageId}</dd>
                    </>
                  )}
                  {hit.conversationId && hit.conversationId !== hit.recordId && (
                    <>
                      <dt>Conversation</dt>
                      <dd>{hit.conversationId}</dd>
                    </>
                  )}
                </dl>
              </details>
            </div>
          </article>
        ))}
        {index && !hits.length && (
          <div className="empty-state">
            <div className="empty-briand">
              <BriandMark className="lively" follow />
            </div>
            <h3>{query.trim() ? 'No matches' : 'Start typing to search'}</h3>
            <p>
              {query.trim()
                ? 'Try another phrase, widen the filters, or refresh the index.'
                : 'Results appear as you type.'}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
