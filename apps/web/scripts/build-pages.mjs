import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Invoke after the Vite build. The only public output is dist; vaults, backend
// source, .secrets, local environment files, and edge proxy workers never enter
// the deployment.
export async function verifyPureStaticPagesBuild(output = resolve('dist')) {
  await access(resolve(output, 'index.html'));
  await access(resolve(output, '_headers'));
  for (const forbidden of ['_worker.js', '_routes.json']) {
    if (existsSync(resolve(output, forbidden))) {
      throw new Error(`Pure static Cloudflare Pages artifact must not contain ${forbidden}.`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await verifyPureStaticPagesBuild();
  console.log('Cloudflare Pages artifact ready in dist (pure static frontend).');
}
