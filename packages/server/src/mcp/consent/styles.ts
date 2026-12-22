export const SHARED_STYLES = `
  :root {
    --ink: #17182b; --ink-2: #474a60; --ink-3: #6c7087; --indigo: #2f4bf0; --indigo-hi: #4b66ff;
    --indigo-soft: #eef1ff; --link: #243fd6; --amber: #ffb627; --line: #ece5d8; --line-strong: #d8cebc;
    --paper: #fbf8f2; --card: #ffffff; --panel: #faf7f0; --panel-2: #f4efe4;
    --badge-v-bg: #e6ebff; --badge-v-ink: #243fd6; --badge-u-bg: #f3ede2; --badge-u-ink: #474a60;
    --pill-bg: #fff2d6; --pill-ink: #7d4505; --ok-bg: #dcf3e7; --ok-ink: #0f5c41;
    --err-bg: #fdeeea; --err-line: #f3cfc5; --err-ink: #94321d;
    --shadow: 0 1px 2px rgba(23,24,43,.04), 0 18px 46px -22px rgba(23,24,43,.22);
    --radius: 20px;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --ink: #f4f0e7; --ink-2: #c9cadc; --ink-3: #9ba0ba; --indigo: #3955f2; --indigo-hi: #556eff;
      --indigo-soft: #222952; --link: #a3b4ff; --amber: #ffb627; --line: #2c304a; --line-strong: #3f4466;
      --paper: #121322; --card: #1b1d31; --panel: #21243b; --panel-2: #282c47;
      --badge-v-bg: #252d61; --badge-v-ink: #c6d0ff; --badge-u-bg: #262943; --badge-u-ink: #c9cadc;
      --pill-bg: #3b2e13; --pill-ink: #ffd278; --ok-bg: #14382b; --ok-ink: #8ce5bc;
      --err-bg: #3b1c17; --err-line: #6d3127; --err-ink: #ffb5a6;
      --shadow: 0 2px 4px rgba(0,0,0,.25), 0 22px 52px -24px rgba(0,0,0,.6);
    }
  }
  * { box-sizing: border-box; }
  body {
    font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    background: var(--paper); color: var(--ink);
    margin: 0; padding: 2.25rem 1rem 2.75rem; line-height: 1.45;
  }
  main {
    max-width: 510px; margin: 0 auto; background: var(--card);
    border: 1px solid var(--line); border-radius: var(--radius);
    padding: 1.75rem 1.65rem 1.5rem; box-shadow: var(--shadow);
  }
  .brand { display: flex; align-items: center; gap: .62rem; margin-bottom: 1.15rem; }
  .brand svg { width: 42px; height: 42px; flex-shrink: 0; }
  .brand-name { font-family: Georgia, 'Times New Roman', serif; font-weight: 700; font-size: 1.35rem; letter-spacing: -.02em; color: var(--ink); }
  .brand-name span { color: var(--amber); }
  h1 {
    font-family: Georgia, 'Times New Roman', serif; font-size: 1.55rem; line-height: 1.2;
    letter-spacing: -.015em; margin: 0 0 .5rem; overflow-wrap: anywhere;
  }
  .subtitle { font-size: .92rem; color: var(--ink-2); margin: 0 0 .9rem; }
  .trust-row {
    display: flex; flex-wrap: wrap; align-items: center; gap: .45rem .65rem;
    margin: 0 0 1rem; font-size: .82rem; color: var(--ink-2); overflow-wrap: anywhere;
  }
  .badge {
    display: inline-flex; align-items: center; font-size: .76rem; font-weight: 650;
    padding: .22rem .65rem; border-radius: 999px; white-space: nowrap;
  }
  .verified { background: var(--badge-v-bg); color: var(--badge-v-ink); }
  .unverified { background: var(--badge-u-bg); color: var(--badge-u-ink); }
  .redirect-info { color: var(--ink-2); font-size: .82rem; overflow-wrap: anywhere; }
  .warn {
    background: var(--pill-bg); color: var(--pill-ink); border: 1px solid var(--line-strong);
    padding: .68rem .85rem; border-radius: 12px; margin: 0 0 .95rem; font-size: .84rem;
  }
  .err {
    background: var(--err-bg); color: var(--err-ink); border: 1px solid var(--err-line);
    padding: .7rem .9rem; border-radius: 12px; margin: 0 0 .95rem; font-size: .89rem;
  }
  .ok-pill {
    display: inline-flex; align-items: center; gap: .38rem; font-size: .82rem; font-weight: 650;
    padding: .34rem .75rem; border-radius: 999px; background: var(--ok-bg); color: var(--ok-ink);
  }
  .status-pill {
    display: inline-flex; align-items: center; gap: .45rem; font-size: .82rem; font-weight: 600;
    padding: .36rem .78rem; border-radius: 999px; background: var(--pill-bg); color: var(--pill-ink);
    margin-top: .75rem;
  }
  .status-pill::before { content: ''; width: .45rem; height: .45rem; border-radius: 50%; background: var(--amber); flex-shrink: 0; }
  .status-pill.is-denied { background: var(--err-bg); color: var(--err-ink); }
  .status-pill.is-denied::before { display: none; }
  .summary-card {
    background: var(--panel); border: 1px solid var(--line); border-radius: 15px;
    padding: 1rem 1.05rem; margin: 0 0 .95rem;
  }
  .summary-head {
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .4rem .5rem;
    margin-bottom: .65rem;
  }
  .summary-title { font-size: .79rem; font-weight: 700; text-transform: uppercase; letter-spacing: .035em; color: var(--ink-3); }
  .mode-badge {
    font-size: .74rem; font-weight: 650; padding: .16rem .58rem; border-radius: 999px;
    background: var(--indigo-soft); color: var(--badge-v-ink); white-space: nowrap; flex-shrink: 0;
  }
  .preset-bar {
    display: grid; grid-template-columns: 1fr 1fr; gap: .38rem;
    background: var(--panel-2); border-radius: 11px; padding: .26rem; margin: 0 0 .8rem;
  }
  .preset-btn {
    border: 0; border-radius: 8px; padding: .48rem .65rem; font: inherit; font-size: .84rem;
    font-weight: 600; color: var(--ink-2); background: transparent; cursor: pointer;
    transition: background .14s ease, color .14s ease, box-shadow .14s ease;
  }
  .preset-btn[aria-pressed="true"] {
    background: var(--card); color: var(--ink);
    box-shadow: 0 1px 2px rgba(23,24,43,.08);
  }
  .preset-btn:hover:not([aria-pressed="true"]) { color: var(--ink); }
  .summary-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: .5rem; }
  .summary-item { display: flex; align-items: flex-start; gap: .55rem; font-size: .88rem; color: var(--ink-2); }
  .summary-item strong { color: var(--ink); font-weight: 650; }
  .summary-dot {
    width: .42rem; height: .42rem; border-radius: 50%; background: var(--indigo);
    margin-top: .44rem; flex-shrink: 0;
  }
  .summary-item.is-warn .summary-dot { background: var(--err-ink); }
  .summary-item.is-warn { color: var(--err-ink); }
  .summary-note { margin: .7rem 0 0; font-size: .8rem; color: var(--ink-3); }
  .pill-group { display: flex; flex-wrap: wrap; gap: .38rem; margin-top: .32rem; }
  .change-row + .change-row { margin-top: .7rem; }
  .change-label { font-size: .78rem; font-weight: 700; color: var(--ink-3); text-transform: uppercase; letter-spacing: .04em; }
  .change-pill {
    display: inline-flex; align-items: center; font-size: .8rem; font-weight: 600;
    padding: .2rem .6rem; border-radius: 999px; background: var(--badge-u-bg); color: var(--ink-2);
  }
  .change-pill.is-new { background: var(--indigo-soft); color: var(--badge-v-ink); }
  .advanced-box {
    border: 1px solid var(--line); border-radius: 13px; background: var(--card);
    margin: .75rem 0 0; overflow: hidden;
  }
  .advanced-box > summary {
    list-style: none; cursor: pointer; display: flex; align-items: center; justify-content: space-between;
    padding: .68rem .9rem; font-size: .85rem; font-weight: 650; color: var(--ink-2); user-select: none;
  }
  .advanced-box > summary::-webkit-details-marker { display: none; }
  .advanced-box > summary::after {
    content: ''; flex-shrink: 0; width: .45rem; height: .45rem; margin-left: .6rem;
    border-right: 1.8px solid currentColor; border-bottom: 1.8px solid currentColor;
    transform: translateY(-2px) rotate(45deg); transition: transform .15s ease;
  }
  .advanced-box[open] > summary { border-bottom: 1px solid var(--line); color: var(--ink); }
  .advanced-box[open] > summary::after { transform: translateY(2px) rotate(-135deg); }
  .advanced-body { padding: .85rem .9rem .95rem; }
  .consent-heading {
    font-size: .74rem; font-weight: 700; text-transform: uppercase; letter-spacing: .045em;
    color: var(--ink-3); margin: .85rem 0 .4rem;
  }
  .consent-heading:first-child { margin-top: 0; }
  .consent-group { display: flex; flex-direction: column; gap: .55rem; }
  .consent-row { display: flex; align-items: flex-start; gap: .55rem; font-size: .86rem; color: var(--ink); cursor: pointer; }
  .consent-row input[type="checkbox"] { margin: .15rem 0 0; width: 1rem; height: 1rem; accent-color: var(--indigo); flex-shrink: 0; }
  .consent-copy { display: flex; flex-direction: column; gap: .12rem; min-width: 0; }
  .consent-label { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .38rem; font-weight: 550; line-height: 1.3; }
  .consent-hint { font-size: .77rem; color: var(--ink-3); line-height: 1.35; }
  .opt-tag {
    display: inline-flex; align-items: center; font-size: .69rem; font-weight: 650;
    color: var(--ink-3); background: var(--badge-u-bg);
    padding: .08rem .44rem; border-radius: 999px; white-space: nowrap;
  }
  .action-card {
    background: var(--panel); border: 1px solid var(--line-strong); border-radius: 15px;
    padding: 1.1rem 1.05rem; margin: 1rem 0 .85rem; text-align: center;
  }
  .action-text { margin: 0 0 .9rem; font-size: .9rem; color: var(--ink-2); }
  .action-text-after-pill { margin-top: .7rem; }
  .action-text-last { margin-bottom: 0; }
  .terminal-pill { margin-top: 0; }
  .symbol-grid {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: .55rem;
    list-style: none; padding: 0; margin: 0 0 .35rem;
  }
  .symbol-card {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: .28rem; padding: .78rem .4rem; border-radius: 12px;
    background: var(--card); border: 1px solid var(--line-strong);
  }
  .symbol-emoji { font-size: 1.85rem; line-height: 1.05; }
  .symbol-label { font-size: .8rem; font-weight: 650; color: var(--ink); }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    background: linear-gradient(180deg, var(--indigo-hi), var(--indigo)); color: #fff;
    text-decoration: none; border: 0; border-radius: 12px; padding: .78rem 1.25rem;
    font: inherit; font-weight: 650; font-size: .96rem; cursor: pointer;
    box-shadow: inset 0 1px 0 rgba(255,255,255,.18), 0 2px 6px -1px rgba(47,75,240,.32);
    transition: filter .14s ease;
  }
  .btn-full { width: 100%; }
  .btn:hover:not(:disabled) { filter: brightness(1.06); }
  .btn:disabled { opacity: .65; cursor: default; }
  .btn-row { display: flex; flex-wrap: wrap; gap: .55rem; align-items: center; margin-top: 1rem; }
  .btn-row .btn { flex: 1 1 190px; }
  .btn-secondary {
    display: inline-flex; align-items: center; justify-content: center;
    background: var(--card); color: var(--ink); border: 1px solid var(--line-strong);
    border-radius: 12px; padding: .74rem 1rem; font: inherit; font-weight: 600;
    font-size: .88rem; cursor: pointer; text-decoration: none;
  }
  .btn-secondary:hover:not(:disabled) { background: var(--panel); }
  .utility-row {
    margin: .75rem 0 0; font-size: .81rem; color: var(--ink-3);
    display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: .25rem .4rem;
  }
  .link-btn {
    border: 0; background: transparent; padding: 0; font: inherit; font-size: inherit;
    font-weight: 600; color: var(--link); cursor: pointer; text-decoration: underline;
    text-underline-offset: 2px;
  }
  .fine-print { font-size: .78rem; color: var(--ink-3); margin: .85rem 0 0; text-align: center; line-height: 1.5; }
  button:focus-visible, a:focus-visible, summary:focus-visible, input:focus-visible {
    outline: 2px solid var(--indigo); outline-offset: 2px;
  }
  [hidden] { display: none !important; }
  .action-card[data-stage="open"] .stage-popup,
  .action-card[data-stage="open"] .stage-symbols,
  .action-card[data-stage="open"] .stage-verified,
  .action-card[data-stage="open"] .stage-terminal { display: none; }
  .action-card[data-stage="popup"] .stage-open,
  .action-card[data-stage="popup"] .stage-symbols,
  .action-card[data-stage="popup"] .stage-verified,
  .action-card[data-stage="popup"] .stage-terminal { display: none; }
  .action-card[data-stage="symbols"] .stage-open,
  .action-card[data-stage="symbols"] .stage-popup,
  .action-card[data-stage="symbols"] .stage-verified,
  .action-card[data-stage="symbols"] .stage-terminal { display: none; }
  .action-card[data-stage="verified"] .stage-open,
  .action-card[data-stage="verified"] .stage-popup,
  .action-card[data-stage="verified"] .stage-symbols,
  .action-card[data-stage="verified"] .stage-terminal { display: none; }
  .action-card[data-stage="terminal"] .stage-open,
  .action-card[data-stage="terminal"] .stage-popup,
  .action-card[data-stage="terminal"] .stage-symbols,
  .action-card[data-stage="terminal"] .stage-verified { display: none; }
  .inline-note {
    margin: .72rem 0 0; font-size: .82rem; color: var(--pill-ink); background: var(--pill-bg);
    border: 1px solid var(--line-strong); border-radius: 10px; padding: .5rem .72rem;
  }
  @media (max-width: 440px) {
    body { padding: 1rem .75rem 2rem; }
    main { padding: 1.35rem 1.15rem 1.25rem; border-radius: 16px; }
    h1 { font-size: 1.38rem; }
    .btn-row .btn, .btn-row .btn-secondary { width: 100%; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; animation: none !important; }
  }
`;
