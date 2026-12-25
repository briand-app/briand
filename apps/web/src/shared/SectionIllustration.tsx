import type { WorkspaceView } from '../shell/types';

export type IllustratedSection = Exclude<WorkspaceView, 'chat'>;

// Small spot illustrations for the seven workspace sections. The paper, ink,
// sea green and terracotta are shared with the reading scene on the chat page.
function Subject({ section }: { section: IllustratedSection }) {
  switch (section) {
    case 'activity':
      return (
        <>
          <path d="M21 36 49 12q6-5 12 0l28 24v34H21Z" fill="#3654d9" />
          <rect x="32" y="23" width="46" height="41" rx="4" fill="#fff8e8" />
          <path d="M40 32h30M40 39h21" stroke="#b4c4ec" strokeWidth="3" strokeLinecap="round" />
          <path d="M21 36 54 56 89 36v30q0 6-6 6H27q-6 0-6-6Z" fill="#6688fe" />
          <path d="M22 69 50 50q5-3 10 0l28 19q-2 4-8 4H30q-6 0-8-4" fill="#4967ec" />
          <circle cx="79" cy="23" r="11" fill="#fd8262" />
          <path
            d="m74 23 4 4 6-8"
            fill="none"
            stroke="white"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    case 'memory':
      return (
        <>
          <g transform="rotate(-10 56 46)">
            <rect x="30" y="12" width="53" height="63" rx="7" fill="#2747c2" />
            <rect x="33" y="60" width="48" height="11" rx="5" fill="#fff6d8" />
            <path d="M60 65h11v15l-5-4-6 4Z" fill="#ff8163" />
            <rect x="30" y="9" width="53" height="55" rx="6" fill="#5373f5" />
            <path d="M40 9v55h-4a6 6 0 0 0-6 6V15a6 6 0 0 1 6-6Z" fill="#3653d3" />
            <path d="M61 50V30" stroke="#fff4c4" strokeWidth="3" strokeLinecap="round" />
            <path d="M61 45q-14-1-14-13 12 0 14 13m0-5q1-13 14-12-1 11-14 12" fill="#81deba" />
            <path d="M61 33q-14-9 0-16 13 7 0 16" fill="#ffd059" />
          </g>
        </>
      );
    case 'data':
      return (
        <>
          <path d="M19 25q0-6 6-6h18l9 8h30q6 0 6 6v35H25Z" fill="#e88f31" />
          <rect x="28" y="21" width="50" height="41" rx="5" transform="rotate(-10 53 40)" fill="#349d94" />
          <rect x="34" y="19" width="48" height="40" rx="4" transform="rotate(6 58 39)" fill="#fffdf4" />
          <path d="m46 26 25 3m-26 3 15 2" stroke="#a3b4eb" strokeWidth="3" strokeLinecap="round" />
          <path d="M20 35h69q6 0 5 6l-6 26q-1 5-7 5H30q-5 0-6-6Z" fill="#ffbb37" />
          <rect x="36" y="44" width="22" height="7" rx="3" fill="#fff5cd" />
        </>
      );
    case 'apps':
      return (
        <g transform="rotate(-7 55 44)">
          <rect x="25" y="12" width="28" height="28" rx="8" fill="#5578ff" />
          <rect x="59" y="12" width="28" height="28" rx="8" fill="#ffbd39" />
          <rect x="25" y="46" width="28" height="28" rx="8" fill="#36ab92" />
          <rect x="59" y="46" width="28" height="28" rx="8" fill="#fb795d" />
          <path
            d="m33 31 5-8 4 4 4-6m-14 39 5 5 9-10m21 5h12m-6-6v12"
            fill="none"
            stroke="white"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="73" cy="26" r="6" fill="#fffae9" />
        </g>
      );
    case 'connections':
      return (
        <g transform="rotate(-38 56 42)" fill="none" strokeWidth="12">
          <rect x="16" y="28" width="46" height="29" rx="14" stroke="#4166ef" />
          <rect x="50" y="28" width="46" height="29" rx="14" stroke="#31a791" />
          <path d="M37 28h10q12 0 15 12" stroke="#4166ef" />
        </g>
      );
    case 'search':
      return (
        <>
          <path d="m62 50 24 22" stroke="#ef9055" strokeWidth="13" strokeLinecap="round" />
          <circle cx="46" cy="35" r="24" fill="#bde6ed" stroke="#4166ee" strokeWidth="8" />
          <path d="M33 35q2-11 13-13" fill="none" stroke="white" strokeWidth="5" strokeLinecap="round" />
        </>
      );
    case 'settings':
      return (
        <g transform="rotate(6 55 43)">
          <rect x="23" y="12" width="64" height="60" rx="12" fill="#4363eb" />
          <path d="M35 28h40M35 43h40M35 58h40" stroke="#c6d6ff" strokeWidth="4" strokeLinecap="round" />
          <circle cx="46" cy="28" r="7" fill="#ffbf37" />
          <circle cx="65" cy="43" r="7" fill="#80e2c7" />
          <circle cx="50" cy="58" r="7" fill="#ff916f" />
        </g>
      );
  }
}

export function SectionIllustration({ section }: { section: IllustratedSection }) {
  return (
    <svg viewBox="0 0 112 88" className="section-illustration" aria-hidden="true">
      <circle cx="55" cy="44" r="40" fill="var(--accent-soft)" />
      <ellipse cx="56" cy="75" rx="39" ry="4" fill="var(--ink)" opacity=".09" />
      <path
        d="M14 10q1 10 10 11-9 1-10 11-1-10-10-11 9-1 10-11m83 35q1 7 8 8-7 1-8 8-1-7-8-8 7-1 8-8"
        fill="var(--amber)"
      />
      <circle cx="91" cy="11" r="3" fill="#ff896d" />
      <circle cx="13" cy="62" r="3" fill="#46b198" />
      <Subject section={section} />
    </svg>
  );
}
