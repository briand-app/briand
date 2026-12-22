import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { MicroAppArtifactStore } from '@briand/server/microapp-artifacts';
import { WorkerSandboxManager } from '@briand/server/worker-sandbox';
import { findModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';

const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), 'briand-export-smoke-'));
try {
  const bundle = findModule('stock-watchlists')!.bundle;
  const watchlistUri = bundle.definition.module;
  const store = new MicroAppArtifactStore({
    rootDir: join(root, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(root, 'sandbox'), useBwrap: false }),
  });
  const sourceInput = {
    manifest: {
      schemaVersion: 1 as const,
      appId: 'app-export-smoke',
      name: 'Export smoke',
      description: 'A synthetic source export check.',
      runtimeVersion: 1,
      bindings: [
        {
          module: watchlistUri,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
          paths: ['watchlist'],
          permissions: ['read' as const],
        },
      ],
      dataSources: [],
    },
    modules: [{ ...bundle, paths: protocolPaths(bundle) }],
    source: {
      tsx: `import React from 'react';import {useFeature,useStore} from '@enbox/react';import {AppStore} from './runtime';export default function App(){const app=useFeature(AppStore);const {records}=useStore(app.collection('${watchlistUri}','watchlist'));return <main><h1>Watchlist</h1>{records.map(item=><p key={item.record.id}>{String(item.value.name)}</p>)}</main>}`,
      css: 'body{font-family:system-ui;margin:0}main{padding:24px}',
    },
  };
  const zip = await store.buildSourceZip(sourceInput);
  if (zip.readUInt32LE(0) !== 0x04034b50) throw new Error('Expected valid ZIP archive header.');
  const files = await store.buildSourceFiles(sourceInput);
  const exported = join(root, 'exported');
  await mkdir(exported);
  for (const [name, data] of Object.entries(files)) {
    const target = resolve(exported, name);
    if (!target.startsWith(exported + '/')) throw new Error('Unsafe export path.');
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }
  await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: exported,
    timeout: 180_000,
    maxBuffer: 2_000_000,
  });
  await run('npm', ['run', 'build'], { cwd: exported, timeout: 120_000, maxBuffer: 2_000_000 });
  for (const file of ['index.html', 'host.js', 'sw.js', 'app.js', 'manifest.json', 'icon.svg', '_headers'])
    if (!(await stat(join(exported, 'dist', file))).size) throw new Error(`Missing ${file}`);
  console.log('Source export passed: clean npm ci and standalone production build, without workspace node_modules.');
} finally {
  await rm(root, { recursive: true, force: true });
}
