import { prepareBrowser } from '@enbox/browser';

// Registration, control and the page-side Enbox polyfills must all finish
// before opening a wallet session or starting the first DWN query.
async function start() {
  const worker = new URL('./sw.js', import.meta.url);
  await prepareBrowser(worker, { registrationOptions: { type: 'module', updateViaCache: 'none' } });
  await import('./host');
}

void start().catch(error => {
  const status = document.getElementById('runtime-status')!;
  status.setAttribute('role', 'alert');
  status.textContent = error instanceof Error ? error.message : 'The app could not start.';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Retry';
  retry.onclick = () => location.reload();
  status.append(' ', retry);
});
