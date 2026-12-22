import { useState } from 'react';
import { ChevronDown, ExternalLink, Globe } from 'lucide-react';
import { sanitizeWebSources } from '@briand/shared/web-sources';
import './message-sources.css';

/** Persisted DWN records are untrusted too; validate every rendered link. */
export function MessageSources({ sources }: { sources: unknown }) {
  const [expanded, setExpanded] = useState(false);
  const safe = sanitizeWebSources(sources);
  if (!safe.length) return null;
  const hosts = [...new Set(safe.map(source => new URL(source.url).hostname))];
  return (
    <section className="message-sources" aria-label="Sources">
      <button
        type="button"
        className="sources-toggle-chip"
        aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}
      >
        <span className="sources-toggle-title">
          <Globe size={14} aria-hidden="true" />
          <span className="sources-toggle-label">Sources ({safe.length})</span>
        </span>
        <span className="sources-host-chips">
          {hosts.slice(0, 3).map(host => (
            <span key={host} className="sources-host-chip">
              {host}
            </span>
          ))}
          {hosts.length > 3 && <span className="sources-host-chip is-more">+{hosts.length - 3}</span>}
        </span>
        <ChevronDown size={15} className={`sources-chevron${expanded ? ' is-open' : ''}`} aria-hidden="true" />
      </button>
      {expanded && (
        <ul className="message-sources-list">
          {safe.map(source => {
            const hostname = new URL(source.url).hostname;
            return (
              <li key={source.url}>
                <a href={source.url} target="_blank" rel="noopener noreferrer">
                  <span className="message-source-text">
                    <span className="message-source-title">{source.title || hostname}</span>
                    <span className="message-source-host">{hostname}</span>
                  </span>
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
