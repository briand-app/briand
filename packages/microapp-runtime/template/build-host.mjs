import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { escapeHtml, generateAppBranding } from './app-branding.mjs';

function renderShellHtml({ name, palette }) {
  const safeName = escapeHtml(name);
  return `<!doctype html><html lang="en" data-enbox-runtime="sw-v1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeName}</title><meta name="theme-color" content="${palette.lightBg}" media="(prefers-color-scheme: light)"><meta name="theme-color" content="${palette.darkBg}" media="(prefers-color-scheme: dark)"><link rel="icon" type="image/svg+xml" href="./icon.svg"><link rel="apple-touch-icon" sizes="192x192" href="./icon-192.png"><style>
:root{color-scheme:light;--rt-ground:#f5f6f8;--rt-surface:#ffffff;--rt-surface-subtle:#eef0f4;--rt-ink:#111827;--rt-ink-muted:#6b7280;--rt-border:#e5e7eb;--rt-accent:#2563eb;--rt-accent-hover:#1d4ed8;--rt-accent-ink:#ffffff;--rt-warn-bg:#fef3c7;--rt-warn-border:#f59e0b;--rt-warn-ink:#92400e;--rt-err-bg:#fee2e2;--rt-err-border:#fca5a5;--rt-err-ink:#991b1b;--rt-dot-idle:#9ca3af;--rt-dot-live:#16a34a;--rt-dot-sync:#d97706;--rt-dot-err:#dc2626;--rt-shadow:17,24,39}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--rt-ground:#111318;--rt-surface:#181b22;--rt-surface-subtle:#1f242d;--rt-ink:#f3f4f6;--rt-ink-muted:#9ca3af;--rt-border:#2d3340;--rt-accent:#60a5fa;--rt-accent-hover:#93c5fd;--rt-accent-ink:#0b1120;--rt-warn-bg:#2d2210;--rt-warn-border:#92400e;--rt-warn-ink:#fbbf24;--rt-err-bg:#2c1519;--rt-err-border:#991b1b;--rt-err-ink:#f87171;--rt-dot-idle:#6b7280;--rt-dot-live:#4ade80;--rt-dot-sync:#fbbf24;--rt-dot-err:#f87171;--rt-shadow:0,0,0}}
:root[data-theme="dark"]{color-scheme:dark;--rt-ground:#111318;--rt-surface:#181b22;--rt-surface-subtle:#1f242d;--rt-ink:#f3f4f6;--rt-ink-muted:#9ca3af;--rt-border:#2d3340;--rt-accent:#60a5fa;--rt-accent-hover:#93c5fd;--rt-accent-ink:#0b1120;--rt-warn-bg:#2d2210;--rt-warn-border:#92400e;--rt-warn-ink:#fbbf24;--rt-err-bg:#2c1519;--rt-err-border:#991b1b;--rt-err-ink:#f87171;--rt-dot-idle:#6b7280;--rt-dot-live:#4ade80;--rt-dot-sync:#fbbf24;--rt-dot-err:#f87171;--rt-shadow:0,0,0}
[hidden]{display:none!important}*,*::before,*::after{box-sizing:border-box}html,body{min-height:100%;margin:0;padding:0}
body{min-height:100dvh;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--rt-ground);color:var(--rt-ink);-webkit-font-smoothing:antialiased}
#app{min-height:100dvh;width:100%}
:where(#app input:not([type="checkbox"]):not([type="radio"]),#app select,#app textarea){width:100%;max-width:100%;padding:8px 10px;border:1px solid var(--rt-border);border-radius:8px;background:var(--rt-surface);color:var(--rt-ink)}
:where(#app button){cursor:pointer}
:where(#app table){border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
input,select,textarea,button{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--accent,var(--rt-accent));outline-offset:2px}
#runtime-welcome,#runtime-dock,#runtime-news{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--rt-ink)}
#runtime-welcome button,#runtime-dock button,#runtime-news button{font:inherit;font-size:13px;font-weight:500;padding:8px 14px;border:1px solid var(--rt-border);border-radius:10px;background:var(--rt-surface);color:var(--rt-ink);cursor:pointer;transition:background-color .15s,border-color .15s,opacity .15s}
#runtime-welcome button:hover:not(:disabled),#runtime-dock button:hover:not(:disabled){background:var(--rt-surface-subtle)}
#runtime-welcome button:disabled,#runtime-dock button:disabled{opacity:.55;cursor:default}
#runtime-welcome button:focus-visible,#runtime-dock button:focus-visible,#runtime-news a:focus-visible,#runtime-news button:focus-visible{outline:2px solid var(--rt-accent);outline-offset:2px}
#runtime-welcome{min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:24px;overflow-y:auto}
#runtime-welcome .welcome-card{width:100%;max-width:380px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:18px;padding:28px 24px;background:var(--rt-surface);border:1px solid var(--rt-border);border-radius:16px;box-shadow:0 1px 2px rgba(var(--rt-shadow),.06),0 18px 40px -20px rgba(var(--rt-shadow),.2)}
#runtime-welcome .welcome-head{display:flex;flex-direction:column;gap:6px;width:100%}
#runtime-name{margin:0;font-size:22px;font-weight:650;line-height:1.25;letter-spacing:-.02em;color:var(--rt-ink)}
#runtime-description{margin:0;font-size:13.5px;line-height:1.5;color:var(--rt-ink-muted)}
#runtime-welcome .welcome-status{width:100%;padding:9px 12px;border-radius:10px;background:var(--rt-surface-subtle);border:1px solid var(--rt-border);font-size:12.5px;color:var(--rt-ink-muted)}
#runtime-welcome .welcome-status[data-tone="warn"]{background:var(--rt-warn-bg);border-color:var(--rt-warn-border);color:var(--rt-warn-ink)}
#runtime-welcome .welcome-status[data-tone="error"]{background:var(--rt-err-bg);border-color:var(--rt-err-border);color:var(--rt-err-ink)}
#runtime-welcome .welcome-actions{width:100%;display:flex;flex-direction:column;gap:8px}
#runtime-connect{width:100%;padding:10px 16px;background:var(--rt-accent);border-color:var(--rt-accent);color:var(--rt-accent-ink);font-weight:600}
#runtime-connect:hover:not(:disabled){background:var(--rt-accent-hover);border-color:var(--rt-accent-hover)}
#runtime-welcome .btn-subtle{width:100%;background:transparent;color:var(--rt-ink-muted)}
#runtime-welcome .welcome-sources{margin:0;font-size:12px;line-height:1.45;color:var(--rt-ink-muted)}
#runtime-dock{position:fixed;right:14px;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:9;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:calc(100vw - 28px);pointer-events:none;transition:opacity .15s ease}
#runtime-dock[data-dock-corner="bottom-left"]{left:14px;right:auto;align-items:flex-start}
#runtime-dock[data-dock-corner="bottom-center"]{left:50%;right:auto;transform:translateX(-50%);align-items:center}
#runtime-dock[data-dock-corner="top-right"]{top:14px;bottom:auto;flex-direction:column-reverse}
#runtime-dock[data-dock-corner="top-left"]{left:14px;right:auto;top:14px;bottom:auto;align-items:flex-start;flex-direction:column-reverse}
#runtime-dock[data-dock-corner="top-center"]{left:50%;right:auto;top:14px;bottom:auto;transform:translateX(-50%);align-items:center;flex-direction:column-reverse}
#runtime-dock .dock-pill{pointer-events:auto;display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;background:var(--rt-surface);border:1px solid var(--rt-border);box-shadow:0 4px 16px -4px rgba(var(--rt-shadow),.2);font-size:12px;color:var(--rt-ink-muted);max-width:100%}
#runtime-dock .dock-status{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#runtime-dock .status-dot{width:8px;height:8px;border-radius:999px;flex:0 0 auto;background:var(--rt-dot-idle)}
#runtime-dock .status-dot[data-state="live"]{background:var(--rt-dot-live)}#runtime-dock .status-dot[data-state="syncing"],#runtime-dock .status-dot[data-state="warn"]{background:var(--rt-dot-sync)}#runtime-dock .status-dot[data-state="error"]{background:var(--rt-dot-err)}
#runtime-dock .dock-menu{pointer-events:auto;width:272px;max-width:calc(100vw - 28px);padding:12px;border-radius:14px;background:var(--rt-surface);border:1px solid var(--rt-border);box-shadow:0 16px 36px -12px rgba(var(--rt-shadow),.32);display:flex;flex-direction:column;gap:10px;text-align:left}
#runtime-dock[data-dock-tucked="true"],#runtime-dock[data-dock-tucked="true"] .dock-pill,#runtime-dock[data-dock-tucked="true"] .dock-menu{opacity:0;pointer-events:none}
#runtime-dock .dock-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
#runtime-dock-name{font-size:13.5px;font-weight:600;color:var(--rt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#runtime-dock .dock-mode{font-size:11px;color:var(--rt-ink-muted);white-space:nowrap}
#runtime-dock .dock-did-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:8px;background:var(--rt-surface-subtle);border:1px solid var(--rt-border)}
#runtime-did{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--rt-ink-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#runtime-dock .dock-mini-btn{padding:3px 8px;font-size:11px;border-radius:6px;flex:0 0 auto}
#runtime-dock .dock-sources{margin:0;font-size:11.5px;line-height:1.4;color:var(--rt-ink-muted)}
#runtime-dock .dock-actions{display:flex;flex-wrap:wrap;gap:6px}
#runtime-dock .dock-actions button{flex:1 1 auto;padding:6px 10px;font-size:12px;border-radius:8px}
#runtime-dock .btn-danger{color:var(--rt-err-ink);border-color:var(--rt-err-border)}
#runtime-dock .btn-danger:hover:not(:disabled){background:var(--rt-err-bg)}
#runtime-news{position:fixed;right:14px;bottom:calc(56px + env(safe-area-inset-bottom,0px));z-index:45;display:flex;align-items:center;gap:8px;padding:7px 12px;border-radius:999px;background:var(--rt-surface);border:1px solid var(--rt-border);box-shadow:0 8px 24px -8px rgba(var(--rt-shadow),.25);font-size:12.5px}
#runtime-news:empty{display:none}
#runtime-news a{color:var(--rt-accent);font-weight:600;text-decoration:none}
#runtime-news a:hover{text-decoration:underline}
#runtime-news .news-dismiss{padding:0 4px;border:0;background:transparent;color:var(--rt-ink-muted);font-size:16px;line-height:1}
@media(prefers-reduced-motion:reduce){*,::before,::after{animation-duration:.01ms!important;transition-duration:.01ms!important}}
</style><link rel="stylesheet" href="./styles.css"><script type="module" src="./host.js"></script></head><body class="is-disconnected"><main id="runtime-welcome" hidden><section class="welcome-card" aria-labelledby="runtime-name"><div class="welcome-head"><h1 id="runtime-name">${safeName}</h1><p id="runtime-description" hidden></p></div><div id="runtime-welcome-status" class="welcome-status"><span id="runtime-status" role="status">Loading app…</span></div><div class="welcome-actions"><button id="runtime-connect" type="button" disabled>Connect wallet</button><button id="runtime-welcome-disconnect" type="button" class="btn-subtle" hidden>Sign out</button></div><p id="runtime-welcome-sources" class="welcome-sources" hidden></p></section></main><div id="runtime-news" role="region" aria-label="External source link"></div><div id="app" hidden aria-busy="false"></div><aside id="runtime-dock" hidden aria-label="App and wallet controls"><div id="runtime-dock-menu" class="dock-menu" hidden><div class="dock-head"><strong id="runtime-dock-name">${safeName}</strong><span id="runtime-dock-mode" class="dock-mode"></span></div><div id="runtime-did-row" class="dock-did-row" hidden><code id="runtime-did"></code><button id="runtime-copy-did" type="button" class="dock-mini-btn">Copy ID</button></div><p id="runtime-dock-sources" class="dock-sources" hidden></p><div class="dock-actions"><button id="runtime-theme" type="button">Theme</button><button id="runtime-refresh" type="button">Refresh</button><button id="runtime-disconnect" type="button" class="btn-danger" hidden>Disconnect</button></div></div><button id="runtime-dock-toggle" type="button" class="dock-pill" aria-expanded="false" aria-controls="runtime-dock-menu"><span id="runtime-dot" class="status-dot" data-state="idle" aria-hidden="true"></span><span id="runtime-dock-status" class="dock-status"></span></button></aside></body></html>`;
}

const assets = [
  'index.html',
  'host.js',
  'app.js',
  'validator.js',
  'manifest.json',
  'modules.json',
  'fixtures.json',
  'styles.css',
  'icon.svg',
  'icon-192.png',
];

// Used by clean app exports and hosting repairs. Only trusted template entries
// are bundled here; generated code and app data files are opaque static bytes.
export async function buildHostShell({ directory, templateRoot }) {
  const options = {
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    minify: true,
    conditions: ['browser'],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning',
  };
  let manifest = {};
  try {
    manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  } catch {
    /* default metadata */
  }
  let css = '';
  try {
    css = await readFile(join(directory, 'styles.css'), 'utf8');
  } catch {
    /* optional styles */
  }
  const branding = generateAppBranding({ manifest, css });

  await build({
    ...options,
    entryPoints: [join(templateRoot, 'src/bootstrap.ts')],
    outfile: join(directory, 'host.js'),
    format: 'esm',
  });
  await writeFile(join(directory, 'index.html'), renderShellHtml(branding));
  await writeFile(join(directory, 'icon.svg'), branding.iconSvg);
  await writeFile(join(directory, 'icon-192.png'), branding.icon192Png);
  // The wallet popup pins its opener using document.referrer. Send only the origin.
  await writeFile(
    join(directory, '_headers'),
    `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin\n  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:; connect-src 'self' https: wss:; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; frame-src 'self' https:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors https://briand.app\n`,
  );
  // Stable filenames support existing links. A new app version gets its own
  // cache when any served file or security policy changes.
  const hash = createHash('sha256');
  for (const name of [...assets, '_headers']) {
    hash.update(name).update(
      createHash('sha256')
        .update(await readFile(join(directory, name)))
        .digest(),
    );
  }
  const shellFiles = assets.map(name => (name === 'index.html' ? './' : name));
  await build({
    ...options,
    entryPoints: [join(templateRoot, 'src/sw.ts')],
    outfile: join(directory, 'sw.js'),
    format: 'esm',
    define: {
      ...options.define,
      SHELL_REVISION: JSON.stringify(hash.digest('hex')),
      SHELL_FILES: JSON.stringify(shellFiles),
    },
  });
}
