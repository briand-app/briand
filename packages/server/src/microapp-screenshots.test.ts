import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { findStarterModulePack, starterPackToBundle, STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { MicroAppArtifactStore } from './microapp-artifacts.js';
import { sanitizePreviewScreenshots } from './microapp-screenshots.js';
import { WorkerSandboxManager } from './worker-sandbox.js';

function createMapTabsBuildPackage(): AppBuildPackage {
  const bundle = starterPackToBundle(findStarterModulePack(STOCKS_PROTOCOL_URI)!);
  const paths = protocolPaths(bundle);
  return {
    manifest: {
      schemaVersion: 1,
      appId: 'app-preview-shot-test',
      name: 'Trip Map Planner',
      description: 'Plan stops on a map and switch views.',
      runtimeVersion: 1,
      bindings: [{
        module: STOCKS_PROTOCOL_URI,
        fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
        paths: ['holding'],
        permissions: ['read'],
      }],
      dataSources: [
        {
          id: 'tiles',
          label: 'Esri ArcGIS World Topo Tiles',
          purpose: 'display interactive map tiles',
          url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
          format: 'text',
        },
      ],
    },
    modules: [{ ...bundle, paths }],
    source: {
      tsx: `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useWallet } from './bridge';

export default function App() {
  const wallet = useWallet();
  const [tab, setTab] = useState<'list' | 'map'>('list');
  const mapEl = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (tab !== 'map' || !mapEl.current) return;
    const map = L.map(mapEl.current).setView([28.5383, -81.3792], 12);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
    L.circleMarker([28.5383, -81.3792], { radius: 8 }).addTo(map);
    return () => { map.remove(); };
  }, [tab]);

  return (
    <main className="app-shell">
      <header>
        <h1>{wallet.appName}</h1>
        <nav>
          <button type="button" role="tab" aria-selected={tab === 'list'} onClick={() => setTab('list')}>List View</button>
          <button type="button" role="tab" aria-selected={tab === 'map'} onClick={() => setTab('map')}>Map View</button>
        </nav>
      </header>
      {tab === 'list' ? (
        <section>
          <h2>Overview Stops</h2>
          <ul><li>Downtown Orlando</li><li>Universal Orlando</li></ul>
        </section>
      ) : (
        <section>
          <div ref={mapEl} className="map-canvas" />
        </section>
      )}
    </main>
  );
}
`,
      css: `
.app-shell { font-family: system-ui, sans-serif; padding: 20px; background: #fbf8f2; color: #17182b; min-height: 100vh; }
header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
nav { display: flex; gap: 8px; }
.map-canvas { width: 100%; height: 520px; border-radius: 12px; border: 1px solid #d5cebe; }
`,
    },
  };
}

test('sanitizePreviewScreenshots drops invalid entries and preserves valid JPEGs within limits', () => {
  const jpegData = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const cleaned = sanitizePreviewScreenshots([
    null,
    { id: '../bad', caption: 'Bad', width: 100, height: 100, mimeType: 'image/jpeg', data: jpegData },
    { id: 'overview', caption: 'Overview (demo data)', width: 1280, height: 800, mimeType: 'image/jpeg', data: jpegData },
    { id: 'too-big', caption: 'Too Big', width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.alloc(410_000, 1).toString('base64') },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0]?.id, 'overview');
});

test('MicroAppArtifactStore captures offline demo screenshots without changing artifact digest', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-shots-'));
  try {
    const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'lots'), useBwrap: false });
    const plainStore = new MicroAppArtifactStore({ rootDir: join(baseDir, 'plain'), sandbox, capturePreviews: false });
    const shotStore = new MicroAppArtifactStore({ rootDir: join(baseDir, 'shots'), sandbox, capturePreviews: true });
    const pkg = createMapTabsBuildPackage();

    const plain = await plainStore.build(pkg);
    const withShots = await shotStore.build(pkg);

    assert.equal(plain.previews, undefined);
    assert.equal(withShots.digest, plain.digest);
    assert.equal(withShots.versionId, plain.versionId);
    assert.ok((withShots.previews?.length ?? 0) >= 2, `Expected >= 2 preview screenshots, got ${withShots.previews?.length ?? 0}`);

    for (const shot of withShots.previews!) {
      assert.equal(shot.mimeType, 'image/jpeg');
      assert.equal(shot.width, 1280);
      assert.equal(shot.height, 800);
      const bytes = Buffer.from(shot.data, 'base64');
      assert.equal(bytes[0], 0xff);
      assert.equal(bytes[1], 0xd8);
    }
    assert.ok(withShots.previews!.some(shot => /map/i.test(shot.caption)), 'Expected a captured screenshot for Map View tab');

    const persisted = await shotStore.read(withShots.appId, withShots.versionId);
    assert.equal(persisted.previews?.length, withShots.previews!.length);
    assert.equal(persisted.digest, plain.digest);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});
