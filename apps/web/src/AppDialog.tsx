import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

export default function AppDialog({
  title,
  subtitle,
  closeLabel,
  className,
  busy,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  closeLabel: string;
  className: string;
  busy?: boolean;
  onClose(): void;
  children: ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  return createPortal(
    <div
      className="background-modal-backdrop"
      onMouseDown={event => {
        if (!busy && event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={panel}
        tabIndex={-1}
        className={`background-modal ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={event => {
          if (event.key === 'Escape' && !busy) {
            event.stopPropagation();
            onClose();
            return;
          }
          if (event.key !== 'Tab') return;
          const controls = [
            ...event.currentTarget.querySelectorAll<HTMLElement>(
              'button:enabled, input:enabled, textarea:enabled, select:enabled, summary, a[href], iframe',
            ),
          ].filter(control => control.getClientRects().length > 0);
          if (!controls.length) {
            event.preventDefault();
            return;
          }
          const first = controls[0],
            last = controls.at(-1)!;
          if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
            event.preventDefault();
            last.focus();
          }
          if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <header>
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button type="button" className="icon-button" aria-label={closeLabel} disabled={busy} onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        {children}
      </section>
    </div>,
    document.body,
  );
}
