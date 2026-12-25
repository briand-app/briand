import { BriandMark } from '../shared/BriandMark';

/** Keep the live mascot (including its pointer tracking) in the desk illustration. */
export function WelcomeIllustration({ happy }: { happy: boolean }) {
  return (
    <svg className="welcome-art" viewBox="0 0 420 238" fill="none" role="img" aria-label="Briand">
      <ellipse cx="210" cy="216" rx="202" ry="9" fill="var(--ink)" opacity=".07" />
      <path d="M65 205a145 145 0 0 1 290 0" fill="var(--amber-soft)" />
      <g fill="#ffb627">
        <path d="M92 43q3 18 17 19-14 2-17 19-3-17-17-19 14-1 17-19M344 93q2 12 13 14-11 2-13 14-2-12-13-14 11-2 13-14" />
        <circle cx="328" cy="42" r="4" />
        <circle cx="61" cy="99" r="3" />
      </g>
      <path
        d="M122 81q2 10 11 12-9 1-11 12-2-11-11-12 9-2 11-12M303 53q2 14 13 15-11 2-13 15-2-13-13-15 11-1 13-15"
        fill="var(--accent)"
      />
      {/* A cutting in a terracotta pot. */}
      <path d="M63 175Q66 136 45 121M63 161l19-21M62 165l-21-13" stroke="#197766" strokeWidth="4" />
      <path d="M58 139Q25 136 29 105q29 3 29 34M64 156q1-36 35-37-2 29-35 37" fill="#31977d" />
      <path d="M60 166q-29 7-43-20 28-6 43 20M63 144q-9-30 10-39 14 22-10 39" fill="#63bfa0" />
      <path d="M35 174h56l-6 33q-1 8-9 8H50q-8 0-9-8Z" fill="#ef8258" />
      <path d="M70 215q9-6 9-41h12l-6 33q-1 8-9 8" fill="#db6446" />
      <rect x="31" y="168" width="64" height="13" rx="5" fill="#ff996b" />
      {/* Briand peering over an open book. */}
      <path d="M131 198q10-84 79-84t79 84" fill="#ec9221" />
      <g transform="translate(130 5)">
        <BriandMark size={160} className="lively" mood={happy ? 'happy' : 'bright'} follow />
      </g>
      <path
        d="M210 184q-35-23-109-21l10 50q53-2 99 10 46-12 99-10l10-50q-74-2-109 21"
        fill="#2137ae"
        stroke="#2137ae"
        strokeWidth="8"
        strokeLinejoin="round"
      />
      <path
        d="M210 184q-29-29-95-31l9 39 86 28 86-28 9-39q-66 2-95 31"
        fill="#fffdf5"
        stroke="#e5c891"
        strokeWidth="3"
      />
      <path d="M107 167q65-1 103 21v35q-43-17-97-15Z" fill="#506bff" />
      <path d="M313 167q-65-1-103 21v35q43-17 97-15Z" fill="#314deb" />
      <path d="M201 184v36m18-36v36" stroke="#2137ae" strokeWidth="2" opacity=".65" />
      <path d="M241 213v22l7-5 7 3v-23" fill="#ffb627" />
      {[0, 1].map(side => (
        <g key={side} transform={side ? 'translate(420) scale(-1 1)' : undefined}>
          <rect x="127" y="149" width="43" height="36" rx="17" fill="#ffb627" />
          <path d="M139 181v-6m13 9v-7" stroke="#dc8015" strokeWidth="3" strokeLinecap="round" />
        </g>
      ))}
      {/* Tea and a curl of steam. */}
      <path d="M372 174q25-5 24 10t-24 14" stroke="#2742cd" strokeWidth="8" />
      <path d="M323 166h55v25q0 24-21 24h-13q-21 0-21-24Z" fill="#4863f5" />
      <path d="M345 165q15 19 0 49h12q21 0 21-23v-26" fill="#314deb" />
      <ellipse cx="350.5" cy="166" rx="27.5" ry="5" fill="#97acff" />
      <ellipse cx="350.5" cy="167" rx="22" ry="3" fill="#8f492a" />
      <path d="M352 150c12-10-10-12 2-25" stroke="var(--ink-3)" opacity=".45" strokeWidth="4" strokeLinecap="round" />
      <path d="M349 199c-22-14 0-21 0-12 0-9 22-2 0 12" fill="#fff" />
    </svg>
  );
}
