import { useEffect, useRef } from 'react';

export type BriandMood = 'bright' | 'happy' | 'sleepy';

/**
 * Briand: a golden dog in ink-blue glasses, ears folded at the tip like the corner of a page
 * worth coming back to. The same drawing is public/favicon.svg and server/mcp/brand.ts.
 *
 * `mood` changes the eyes (and adds a tongue when happy), `thinking` makes Briand look around,
 * and `follow` lets the eyes track the pointer. Motion lives in styles.css under `.briand-mark`.
 */
export function BriandMark({
  size,
  className = '',
  title,
  mood = 'bright',
  thinking = false,
  follow = false,
}: {
  size?: number;
  className?: string;
  title?: string;
  mood?: BriandMood;
  thinking?: boolean;
  follow?: boolean;
}) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const svg = ref.current;
    if (!follow || !svg || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame = 0;
    function look(event: PointerEvent) {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = svg!.getBoundingClientRect();
        const dx = event.clientX - (box.left + box.width / 2),
          dy = event.clientY - (box.top + box.height * 0.52);
        // Ease with distance so the eyes settle instead of snapping to the rim of the lens.
        const reach = Math.min(1, Math.hypot(dx, dy) / 260),
          angle = Math.atan2(dy, dx);
        svg!.style.setProperty('--look-x', (Math.cos(angle) * reach * 3.4).toFixed(2));
        svg!.style.setProperty('--look-y', (Math.sin(angle) * reach * 2.8).toFixed(2));
      });
    }
    window.addEventListener('pointermove', look, { passive: true });
    return () => {
      window.removeEventListener('pointermove', look);
      cancelAnimationFrame(frame);
    };
  }, [follow]);

  return (
    <svg
      ref={ref}
      className={`briand-mark mood-${mood} ${thinking ? 'thinking' : ''} ${className}`}
      width={size}
      height={size}
      viewBox="10 9 100 100"
      fill="none"
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <g className="briand-head">
        <g strokeLinejoin="round" strokeWidth="8" fill="#FFB627" stroke="#FFB627">
          <path className="briand-ear left" d="M28 60L17 24L40 17L50 38Z" />
          <path className="briand-ear right" d="M92 60L103 24L80 17L70 38Z" />
        </g>
        <path d="M60 34C80 34 97 44 97 64C97 86 81 104 60 104C39 104 23 86 23 64C23 44 40 34 60 34Z" fill="#FFB627" />
        {/* The folded tips, each over the shadow it casts. */}
        <g strokeLinejoin="round" strokeWidth="8" fill="#F29D12" stroke="#F29D12">
          <path className="briand-ear left" d="M19 27L40 20L35.5 42.5Z" />
          <path className="briand-ear right" d="M101 27L80 20L84.5 42.5Z" />
        </g>
        <g strokeLinejoin="round" strokeWidth="8" fill="#D9791F" stroke="#D9791F">
          <path className="briand-ear left" d="M17 24L40 17L35 40Z" />
          <path className="briand-ear right" d="M103 24L80 17L85 40Z" />
        </g>
        <ellipse cx="60" cy="85" rx="21" ry="16.5" fill="#FFF3DC" />
        {mood === 'happy' && (
          <path className="briand-tongue" d="M55 88.5Q55.5 98.5 60 98.5Q64.5 98.5 65 88.5Z" fill="#FF7B6B" />
        )}
        <path d="M53 74Q60 70 67 74Q66.5 81 60 83Q53.5 81 53 74Z" fill="#1B1B3A" />
        <path
          d="M60 83V87M60 87Q56 91.5 52 88.5M60 87Q64 91.5 68 88.5"
          stroke="#1B1B3A"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        <circle cx="43" cy="60" r="12.5" fill="#F6F8FF" stroke="#2F4BF0" strokeWidth="4" />
        <circle cx="77" cy="60" r="12.5" fill="#F6F8FF" stroke="#2F4BF0" strokeWidth="4" />
        <path
          d="M55.3 58Q60 54.5 64.7 58M30.6 58L24.5 55.5M89.4 58L95.5 55.5"
          stroke="#2F4BF0"
          strokeWidth="4"
          strokeLinecap="round"
        />
        {mood === 'bright' ? (
          <g className="briand-eyes">
            <g className="briand-pupils">
              <circle cx="45" cy="61.5" r="6" fill="#1B1B3A" />
              <circle cx="75" cy="61.5" r="6" fill="#1B1B3A" />
              <circle cx="47.2" cy="59.2" r="2.1" fill="#fff" />
              <circle cx="77.2" cy="59.2" r="2.1" fill="#fff" />
            </g>
          </g>
        ) : (
          <path
            className="briand-eyes"
            stroke="#1B1B3A"
            strokeWidth="3.2"
            strokeLinecap="round"
            d={
              mood === 'happy'
                ? 'M37 63.5Q43 55 49 63.5M71 63.5Q77 55 83 63.5'
                : 'M37 60Q43 66.5 49 60M71 60Q77 66.5 83 60'
            }
          />
        )}
      </g>
    </svg>
  );
}

/** "briand", in soft Fraunces, the i dotted with Briand's gold. */
export function BriandWordmark({ className = '' }: { className?: string }) {
  return (
    <span className={'briand-wordmark ' + className} aria-label="Briand" role="img">
      <span aria-hidden="true">
        br<span className="briand-wordmark-i">ı</span>and
      </span>
    </span>
  );
}
