import React from 'react';
import ReactDOM from 'react-dom/client';
import { prepareBrowserStartup } from './browser-startup';
import { installConfidentialEgressGuard } from './confidential/transport';
import { ErrorBoundary } from './shared/ErrorBoundary';
import './theme';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/fraunces/full.css';
import './styles.css';

installConfidentialEgressGuard();

window.addEventListener('vite:preloadError', event => {
  event.preventDefault();
  try {
    const key = 'briand:chunk-reload';
    const last = Number(sessionStorage.getItem(key) || '0');
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    /* Proceed cleanly when sessionStorage is restricted */
  }
  location.reload();
});

// index.html paints Briand and "Starting Briand…" inside #root until the app takes over.
const container = document.getElementById('root')!;
const setBootStatus = (status: string) => {
  const label = container.querySelector('.boot p');
  if (label) label.textContent = status;
};

void prepareBrowserStartup(setBootStatus)
  .then(async () => {
    setBootStatus('Loading Briand…');
    // Import only after control: importing App also creates the browser data client.
    const { default: App } = await import('./App');
    container.replaceChildren();
    ReactDOM.createRoot(container).render(
      <React.StrictMode>
        <ErrorBoundary>
          <App />
        </ErrorBoundary>
      </React.StrictMode>,
    );
  })
  .catch(error => {
    const boot =
      container.querySelector('.boot') ??
      container.appendChild(Object.assign(document.createElement('div'), { className: 'boot' }));
    boot.setAttribute('role', 'alert');
    const message = document.createElement('p');
    message.textContent = error instanceof Error ? error.message : 'Briand could not start.';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Reload and retry';
    retry.addEventListener('click', () => location.reload());
    boot.querySelector('p')?.remove();
    boot.append(message, retry);
  });
