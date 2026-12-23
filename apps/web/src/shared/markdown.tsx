import type { ComponentPropsWithoutRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** GitHub-flavored markdown: tables (horizontally scrollable), task lists, and strikethrough. */
export const MARKDOWN_PLUGINS = [remarkGfm];

export const MARKDOWN_COMPONENTS = {
  table: ({ children, ...props }: ComponentPropsWithoutRef<'table'>) => (
    <div className="table-scroll">
      <table {...props}>{children}</table>
    </div>
  ),
};

export function MarkdownContent({ children }: { children: string }) {
  return (
    <ReactMarkdown remarkPlugins={MARKDOWN_PLUGINS} components={MARKDOWN_COMPONENTS}>
      {children}
    </ReactMarkdown>
  );
}
