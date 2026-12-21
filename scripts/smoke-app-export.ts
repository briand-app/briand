import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { MicroAppArtifactStore } from '@briand/server/microapp-artifacts';
import { WorkerSandboxManager } from '@briand/server/worker-sandbox';
import { findStarterModulePack, starterPackToBundle, STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { protocolPaths } from '@briand/shared/record-schema';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
const run = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), 'briand-export-smoke-'));
try {
  const bundle = starterPackToBundle(findStarterModulePack(STOCKS_PROTOCOL_URI)!);
  const store = new MicroAppArtifactStore({
    rootDir: join(root, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(root, 'sandbox'), useBwrap: false }),
  });
  const artifact = await store.build({
    manifest: {
      schemaVersion: 1,
      appId: 'app-export-smoke',
      name: 'Export smoke',
      description: 'A synthetic source export check.',
      runtimeVersion: 1,
      bindings: [
        {
          module: STOCKS_PROTOCOL_URI,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
          paths: ['holding'],
          permissions: ['read'],
        },
      ],
      dataSources: [],
    },
    modules: [{ ...bundle, paths: protocolPaths(bundle) }],
    source: {
      tsx: `import React from 'react';import {useFeature,useStore} from '@enbox/react';import {AppStore} from './runtime';export default function App(){const app=useFeature(AppStore);const {records}=useStore(app.collection('${STOCKS_PROTOCOL_URI}','holding'));return <main><h1>Watchlist</h1>{records.map(item=><p key={item.record.id}>{String(item.value.symbol)}</p>)}</main>}`,
      css: 'body{font-family:system-ui;margin:0}main{padding:24px}',
    },
  });
  const files = JSON.parse(gunzipSync(Buffer.from(artifact.sourceArchive, 'base64')).toString('utf8')) as Record<
    string,
    string
  >;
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
  for (const file of ['index.html', 'host.js', 'sw.js', 'app.js', 'manifest.json', '_headers'])
    if (!(await stat(join(exported, 'dist', file))).size) throw new Error(`Missing ${file}`);
  console.log('Source export passed: clean npm ci and standalone production build, without workspace node_modules.');
} finally {
  await rm(root, { recursive: true, force: true });
}
