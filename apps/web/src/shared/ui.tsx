import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, X } from 'lucide-react';
import { copyTextToClipboard } from '../format';
import { BriandMark, type BriandMood } from './BriandMark';
export {
  errorCodeOf,
  errorText,
  isEntitlementErrorCode,
  isRenewalRequiredError,
  isTenantInactiveError,
} from '../error-text';

/** A stable colour (`hue-0`…`hue-7` in styles.css) for a module or app, so it is recognisable across pages. */
function hueClass(key: string): string {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hue-${hash % 8}`;
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
/** "just now", "5 min ago", "yesterday", or a date for anything older than a week. */
export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  if (!Number.isFinite(seconds)) return '';
  if (seconds > -45) return 'just now';
  for (const [unit, size] of [
    ['minute', 60],
    ['hour', 3600],
    ['day', 86_400],
  ] as const) {
    const next = unit === 'minute' ? 3600 : unit === 'hour' ? 86_400 : 7 * 86_400;
    if (-seconds < next) return relative.format(Math.round(seconds / size), unit);
  }
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** A coloured tile with the item's initial, used for modules and apps. */
export function InitialTile({ label, hueKey, size = 'md' }: { label: string; hueKey: string; size?: 'md' | 'lg' }) {
  return (
    <span className={`initial-tile ${size} ${hueClass(hueKey)}`} aria-hidden="true">
      {label.trim().charAt(0).toUpperCase() || '·'}
    </span>
  );
}

/** Standard header for full-width workspace pages. */
export function PageHeader({ title, description }: { title: string; description?: ReactNode }) {
  return (
    <header className="page-header">
      <h1>{title}</h1>
      {description && <p>{description}</p>}
    </header>
  );
}

/** Briand keeps an empty page company; the page's own icon rides along as a badge. */
export function EmptyState({
  icon,
  title,
  children,
  action,
  mood = 'bright',
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  mood?: BriandMood;
}) {
  return (
    <div className="empty-state">
      <div className="empty-briand">
        <BriandMark className="lively" mood={mood} />
        {icon && <div className="empty-icon">{icon}</div>}
      </div>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function PanelFallback({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="loading-state" role="status">
      <BriandMark thinking />
      <p>{label}</p>
    </div>
  );
}

export function Modal({
  title,
  description,
  subtitle,
  closeLabel = 'Close dialog',
  className,
  workspace = false,
  onClose,
  closeDisabled = false,
  children,
  wide = false,
}: {
  title: string;
  description?: string;
  subtitle?: string;
  closeLabel?: string;
  className?: string;
  workspace?: boolean;
  onClose: () => void;
  closeDisabled?: boolean;
  children: ReactNode;
  wide?: boolean;
}) {
  const titleId = useId();
  const ref = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const closeDisabledRef = useRef(closeDisabled);
  closeDisabledRef.current = closeDisabled;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (!closeDisabledRef.current) {
          event.stopPropagation();
          closeRef.current();
        }
        return;
      }
      if (event.key !== 'Tab') return;
      const all = ref.current?.querySelectorAll<HTMLElement>(
        'button:enabled, a[href], input:enabled, textarea:enabled, select:enabled, summary, iframe, [tabindex="0"]',
      );
      const nodes = all ? [...all].filter(node => node.getClientRects().length > 0) : [];
      if (!nodes.length) {
        event.preventDefault();
        return;
      }
      const first = nodes[0],
        last = nodes[nodes.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) {
        event.preventDefault();
        last.focus();
      }
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('keydown', key);
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  const detail = subtitle ?? description;
  const panelClass = ['modal', wide && 'modal-wide', workspace && 'modal-workspace', className]
    .filter(Boolean)
    .join(' ');
  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget && !closeDisabled) onClose();
      }}
    >
      <section ref={ref} tabIndex={-1} className={panelClass} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="modal-header">
          <div>
            <h2 id={titleId}>{title}</h2>
            {detail && <p className="modal-description">{detail}</p>}
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label={closeLabel}
            disabled={closeDisabled}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        {children}
      </section>
    </div>,
    document.body,
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );
  async function copy() {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopied(true);
      setFailed(false);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    } else {
      setFailed(true);
    }
  }
  return (
    <button
      type="button"
      className="text-button"
      onClick={() => void copy()}
      title={failed ? 'Clipboard unavailable; select and copy the text.' : label}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
      <span>{copied ? 'Copied' : failed ? 'Select text to copy' : label}</span>
    </button>
  );
}
