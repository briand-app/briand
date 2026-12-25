import { createContext, memo, useContext, useState } from 'react';
import { Code2, ExternalLink, Table2, WrapText } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CopyButton } from './ui';

export const MARKDOWN_PLUGINS = [remarkGfm];

// Keep renderer identities stable as a reply streams so horizontal scroll and
// code wrapping survive subsequent chunks. Copy tables as their original GFM.
const Source = createContext('');

export const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, title, children }) => {
    // Follow external references without unloading the conversation or draft.
    let external = false;
    try {
      const url = new URL(href || '', window.location.href);
      external = (url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== window.location.origin;
    } catch {
      // Malformed links retain ReactMarkdown's default handling.
    }
    return external ? (
      <a href={href} title={title} target="_blank" rel="noopener noreferrer">
        {children}
        <ExternalLink size={13} aria-hidden="true" />
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    ) : (
      <a href={href} title={title}>
        {children}
      </a>
    );
  },
  table: function MarkdownTable({ node, children, ...props }) {
    const source = useContext(Source);
    const start = node?.position?.start.offset;
    const end = node?.position?.end.offset;
    return (
      <div className="answer-block">
        <div className="answer-block-head">
          <span>
            <Table2 size={15} /> Table
          </span>
          {start !== undefined && end !== undefined && (
            <CopyButton text={source.slice(start, end)} label="Copy table" />
          )}
        </div>
        <div className="table-scroll" role="region" aria-label="Table" tabIndex={0}>
          <table {...props}>{children}</table>
        </div>
      </div>
    );
  },
  pre: function CodeBlock({ node, children, ...props }) {
    const [wrap, setWrap] = useState(false);
    const code = node?.children[0];
    if (code?.type !== 'element' || code.tagName !== 'code' || code.children[0]?.type !== 'text') {
      return <pre {...props}>{children}</pre>;
    }
    const text = code.children[0].value.replace(/\n$/, '');
    const language = /language-([^\s,]+)/.exec(String(code.properties.className ?? ''))?.[1];
    return (
      <div className="answer-block code-block">
        <div className="answer-block-head">
          <span>
            <Code2 size={16} />
            {language || 'Code'}
          </span>
          <button
            type="button"
            className="text-button"
            aria-pressed={wrap}
            title="Wrap long lines"
            onClick={() => setWrap(value => !value)}
          >
            <WrapText size={15} /> Wrap
          </button>
          <CopyButton text={text} label="Copy code" />
        </div>
        <pre {...props} className={wrap ? 'code-wrapped' : undefined} tabIndex={0}>
          {children}
        </pre>
      </div>
    );
  },
};

/** Completed replies should not reparse while the user types or records voice. */
export const MarkdownContent = memo(function MarkdownContent({
  children,
  notebook = false,
}: {
  children: string;
  notebook?: boolean;
}) {
  return (
    <Source.Provider value={children}>
      <ReactMarkdown
        remarkPlugins={MARKDOWN_PLUGINS}
        components={MARKDOWN_COMPONENTS}
        skipHtml={notebook}
        disallowedElements={notebook ? ['img'] : undefined}
      >
        {children}
      </ReactMarkdown>
    </Source.Provider>
  );
});
