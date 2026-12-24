import { prepareBrowser } from '@enbox/browser';

async function mustOk(url: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load app resource (${res.status}).`);
  return res;
}

// Registration, control and the page-side Enbox polyfills must all finish
// before opening a wallet session or starting the first DWN query.
async function start() {
  const worker = new URL('./sw.js', import.meta.url);
  await prepareBrowser(worker, { registrationOptions: { type: 'module', updateViaCache: 'none' } });

  const params = new URLSearchParams(location.search);
  const demo = params.get('demo') === '1';
  const demoSplash = demo && params.get('splash') === '1';

  const [manifest, modules, fixtures] = await Promise.all([
    mustOk('./manifest.json').then(res => res.json()),
    mustOk('./modules.json').then(res => res.json()),
    demo ? mustOk('./fixtures.json').then(res => res.json()) : Promise.resolve({}),
  ]);

  const boot = { manifest, modules, fixtures, demo, demoSplash };
  (globalThis as { __BRIAND_APP_BOOT__?: unknown }).__BRIAND_APP_BOOT__ = boot;

  const appBundle = (await import(new URL('./app.js', import.meta.url).href)) as {
    mountEnboxApp: (container: HTMLElement, bootData: typeof boot) => void;
  };
  const container = document.getElementById('app');
  if (!container) throw new Error('App mount container is missing.');
  appBundle.mountEnboxApp(container, boot);
}

void start().catch(error => {
  const host = document.getElementById('runtime-boot-error') ?? document.body;
  const mk = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Record<string, string>,
    ...children: (Node | string)[]
  ) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) el.setAttribute(k, v);
    el.append(...children);
    return el;
  };
  const retry = mk('button', { type: 'button' }, 'Retry');
  retry.onclick = () => location.reload();
  const status = mk(
    'span',
    { id: 'runtime-status', role: 'alert' },
    error instanceof Error ? error.message : 'The app could not start.',
  );
  host.replaceChildren(
    mk(
      'main',
      { id: 'runtime-welcome' },
      mk(
        'section',
        { class: 'welcome-card' },
        mk('div', { id: 'runtime-welcome-status', class: 'welcome-status', 'data-tone': 'error' }, status, ' ', retry),
      ),
    ),
  );
  host.hidden = false;
});
