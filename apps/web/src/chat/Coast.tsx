import { memo } from 'react';
import './coast.css';

// The hills stretch with the window. Separate view boxes keep the buildings,
// trees, moon and boats in proportion on phones and on wide screens.
function Cypress({ x, y, size = 1 }: { x: number; y: number; size?: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${size})`}>
      <path fill="var(--pine)" d="M-2 1v-13c-12-6-7-38-1-66q3-13 6 0c6 29 11 61-1 66V1Z" />
      <path fill="var(--leaf)" d="M0-84q-1 17 2 27l-3-2 2 19-4-6 2 28q-14-5 1-66" />
    </g>
  );
}

function Cottage({ x, y, size = 1 }: { x: number; y: number; size?: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${size})`}>
      <path d="M0 0v-29l16-13 16 13V0Z" fill="var(--chalk)" />
      <path d="M32 0v-29h33V0Z" fill="var(--wall)" />
      <path d="M44-38v-9h6v9" fill="var(--wall)" />
      <path d="m-4-29 18-15h36l19 15H31L15-41 0-28Z" fill="var(--tile)" />
      <path d="M11 0v-10a5 5 0 0 1 10 0V0" fill="var(--pine)" />
      <path d="M14-28h5v8h-5zm25 5h5v8h-5zm14 0h5v8h-5z" fill="var(--window)" />
    </g>
  );
}

function Sailboat() {
  return (
    <svg className="coast-boat" viewBox="0 0 70 84" aria-hidden="true">
      <path fill="var(--chalk)" d="M38 3Q13 38 13 57l25 2Zm3 13v42l22-4Z" />
      <path fill="var(--tile)" d="M5 62h62l-11 8H15Zm33-60v8L23 6Z" />
      <path d="M0 71h70M18 75h25m4 0h8M25 79h9" stroke="var(--glint)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function Village() {
  return (
    <svg className="coast-left" viewBox="0 0 440 255" aria-hidden="true">
      <path fill="var(--ridge)" d="M0 58q110 33 187 90t129 31l62 18H0Z" />
      <path fill="var(--leaf)" d="M0 81q92 2 146 55t168 59H0Z" />
      <Cypress x={149} y={148} size={0.8} />
      <Cypress x={165} y={153} size={0.62} />
      <Cottage x={75} y={134} size={1.04} />
      <Cottage x={178} y={165} size={0.8} />
      <Cypress x={230} y={178} size={0.52} />
      <Cottage x={243} y={187} size={0.6} />
      <path fill="var(--grove)" d="M0 106q81-2 116 25 39-7 71 25 14-4 39 17 41-5 62 16l65 10H0Z" />
      <Cottage x={108} y={175} size={1.12} />
      <Cottage x={181} y={190} size={0.82} />
      <Cottage x={288} y={193} size={0.42} />
      <Cypress x={84} y={170} size={1.15} />
      <path fill="var(--pine)" d="M0 141q61-31 136 26 48 3 85 29l-81 15H0Z" />
      <path fill="var(--leaf)" d="M0 157q80-27 174 42t201 47H0Z" />
      <Cypress x={30} y={199} size={2.13} />
      <Cypress x={62} y={197} size={1.45} />
      <path fill="var(--pine)" d="M0 172q46-1 90 32 37-11 103 31l102 20H0Z" />
      <path fill="var(--grove)" d="M0 190q48 6 89 51l-89 5Z" />
      <path
        d="M8 217q13-26 10-49m0 29 29-21m43 38q7-32 24-41m-9 30 25-9"
        stroke="var(--grass)"
        strokeWidth="3"
        fill="none"
      />
      <path
        d="M16 191q-17-22-11-31 14 5 11 31m9-3q3-22 24-20 0 12-24 20m72 9q-8-22 6-28l-6 28m9 3q18-19 29-10-6 11-29 10"
        fill="var(--grass)"
      />
      <path
        d="M51 205h3m15 8h1m49-40h1m17 34h4m6-7h1m21 15h3m-39 3h1m-108-25h1"
        stroke="var(--flower)"
        strokeWidth="7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function Headland() {
  return (
    <svg className="coast-right" viewBox="0 0 440 255" aria-hidden="true">
      <path fill="var(--ridge)" d="M440 116q-93 42-198 36-56-3-124 29H0l440 18Z" />
      <path fill="var(--pine)" d="m97 206 37-19 26-5 17-15 38-9 7-11 22 3 47-17 75 4 74-15v100Z" />
      <path fill="var(--leaf)" d="M142 190q72-48 159-55l139-13v70l-175-16-52 16Z" />
      <path fill="var(--grass)" d="M169 174q60-35 153-42l85-17 20 13-122 10-90 26Z" />
      <Cypress x={365} y={135} size={0.88} />
      <Cypress x={384} y={133} size={1.24} />
      <Cottage x={288} y={139} size={0.95} />
      {/* Lantern, gallery and sunlit masonry. */}
      <path fill="var(--chalk)" d="m252 148 10-87h22l10 81Z" />
      <path fill="var(--wall)" d="m275 145 3-83h7l10 81Z" />
      <path fill="var(--tile)" d="m258 93 2-20h26l2 20Zm-4 35 2-20h34l3 20Z" />
      <path
        fill="var(--pine)"
        d="M254 60h38l-5 8h-28zm7-2V40h24v18h-4V43h-16v15Zm-6-18 18-14 18 14Zm11 106v-9a5 5 0 0 1 10 0v8Z"
      />
      <path d="M273 32V20M256 62V51h34v11" stroke="var(--pine)" strokeWidth="2" fill="none" />
      <path fill="#ffca63" d="M265 43h16v16h-16z" />
      <path fill="#fff5c4" d="M270 43h6v16h-6z" />
      <path fill="var(--grove)" d="M440 79q-52 4-99 66-60 0-157 67l256 29Z" />
      <path fill="var(--grass)" d="M440 140q-85-11-206 46l-68 31 274 23Z" />
      <path fill="var(--grove)" d="M440 157q-66-11-179 42-64-7-102 16l-86 34h367Z" />
      <path fill="var(--pine)" d="M440 130q-31-1-58 43-57-6-113 45l-122 37h293Z" />
      <path fill="var(--leaf)" d="M440 190q-60-8-114 50h114Z" />
      <path
        d="M413 202q-42-47-15-56 11 7 15 56-4-84 25-90-1 30-25 90Zm-33 8q-46-11-39-31 21 0 39 31-19-40-1-51 9 16 1 51Z"
        fill="var(--grass)"
      />
      <path
        d="M410 169h1m17-6h2m-68 26h2m-17 10h2m-32 9h3m-34-7h1m-22 11h1"
        stroke="var(--flower)"
        strokeWidth="7"
        strokeLinecap="round"
      />
    </svg>
  );
}

export const Coast = memo(function Coast() {
  return (
    <div className="coast" aria-hidden="true">
      <div className="coast-sun" />
      <svg className="coast-horizon" viewBox="0 0 1200 320" preserveAspectRatio="none">
        <g fill="var(--cloud)">
          <path d="M34 98q11-10 58-11 25-33 65-16 39-71 96-5 44-2 52 15l80 10Z" />
          <path d="M733 127q19-8 54-8 4-15 41-13 21-30 47-5 45-5 54 17l139 8Z" />
          <path d="M932 67q22-7 60-7 10-21 39-19 51-56 95-8 31-3 74 14v14Z" />
          <path d="M420 111q24-10 55-9 31-33 63-3 26-4 60 12Z" />
        </g>
        <path
          d="M0 127q147-56 293 13l79 22q75-37 144-4l58 12c147 18 170-40 258-28s241-65 368-52v99H0Z"
          fill="var(--haze)"
        />
        <path
          d="M0 90q112 10 212 62c52-14 123-2 149 16l104 17H0Zm1200 17q-120 12-185 50c-163-17-191 21-307 28h492Z"
          fill="var(--ridge)"
        />
        <g stroke="var(--glint)" strokeWidth="3" strokeLinecap="round" fill="none">
          <path d="M310 193h50m55 8h47m15 0h10m-154 22h53m51 9h28m46-31h65m26 0h20m50-7h40m14 0h12m28 28h54m55-14h32m-58 43h45M272 243h34m84 10h27m-26-48h9m329 25h30m42-34h19m40 30h70m-35 21h110" />
        </g>
      </svg>
      <Village />
      <Headland />
      <Sailboat />
      <svg
        className="coast-birds"
        viewBox="0 0 160 75"
        fill="none"
        stroke="var(--pine)"
        strokeWidth="3"
        strokeLinecap="round"
      >
        <path d="M2 44q13-5 22 5 4-11 19-11m13-17q19-4 28 11 7-16 27-17m3 48q11-5 18 3 5-9 15-9" />
      </svg>
      <svg className="coast-shore" viewBox="0 0 1200 320" preserveAspectRatio="none">
        <path fill="var(--bg)" d="M0 291C224 308 357 251 600 251s376 57 600 40v29H0Z" />
      </svg>
    </div>
  );
});
