/** Check the effective Briand directory against an extracted canonical Enbox modules package. */
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateImportedSchema } from '@briand/server/schema-validation';
import { captureDescriptors, isPlatformModule, moduleDirectory, rankModules } from '@briand/shared/module-directory';
import { appPathParent, reachableAppPaths } from '@briand/shared/personal-apps';
import { protocolPaths } from '@briand/shared/record-schema';

const root = process.argv[2];
if (!root)
  throw new Error('Pass the path to the canonical packages/modules directory. See packages/modules/README.md.');
async function read<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(join(root, file), 'utf8'));
}
async function readExamples(moduleId: string): Promise<{ path: string; encoding: string; data: unknown }[]> {
  for (const rel of [
    `dist/artifacts/${moduleId}/examples.json`,
    `modules/${moduleId}/examples.json`,
    `${moduleId}/examples.json`,
  ]) {
    try {
      await access(join(root, rel));
      return await read(rel);
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(`Missing examples.json for ${moduleId} under ${root}`);
}

const directory = moduleDirectory();
const personal = directory.filter(({ bundle }) => !isPlatformModule(bundle.definition.module));
const bundles = personal.map(item => item.bundle);
const targets = new Map(bundles.map(bundle => [bundle.id, new Set(captureDescriptors(bundle).map(p => p.path))]));
let examples = 0;
const rows = [];
for (const { bundle } of directory) {
  const cases = await readExamples(bundle.id);
  for (const path of protocolPaths(bundle)) {
    if (!path.schema || !path.dataFormats.includes('application/json')) continue;
    const label = bundle.id + '/' + path.path;
    const samples = cases.filter(row => row.path === path.path && row.encoding === 'json');
    assert.ok(samples.length, `Missing example for ${label}`);
    for (const sample of samples) {
      const result = await validateImportedSchema(path.schema, bundle.schemas, sample.data);
      assert.ok(result.valid, `${label}: ${JSON.stringify(result.errors)}`);
      examples++;
    }
  }
  const paths = targets.get(bundle.id);
  if (!paths) continue;
  const needsParent = [...paths].filter(path => {
    const parent = appPathParent(bundle, path);
    if (!parent) return false;
    const provider = bundles.find(other => other.definition.module === parent.module);
    return !provider || parent.path.includes('/') || !targets.get(provider.id)?.has(parent.path);
  });
  rows.push({
    module: bundle.id,
    chat: paths.size,
    app: reachableAppPaths(bundle, bundles).length,
    requiresExistingParent: needsParent.join(', '),
  });
}
console.table(rows);
console.log(`${examples} valid examples across ${directory.length} modules, ${personal.length} personal collections.`);

// Optional retrieval benchmark when a local routing-examples file is supplied alongside the package.
type Case = { text: string; decision: string; targets: { id: string; path: string }[] };
let routingCases: Case[] = [];
try {
  routingCases = await read<Case[]>('directory/routing-examples.json');
} catch {
  // Enbox no longer ships Briand-specific routing-examples.json.
}
if (routingCases.length > 0) {
  const ranks: number[] = [];
  for (const example of routingCases) {
    if (example.decision !== 'propose') continue;
    const matches = rankModules(example.text, personal);
    for (const { id, path } of example.targets) {
      if (!targets.get(id)?.has(path)) {
        console.log(`No current chat target for ${id}/${path}`);
        continue;
      }
      const rank = matches.findIndex(item => item.bundle.id === id);
      ranks.push(rank);
      if (rank !== 0) console.log(`${id}/${path}: ${rank < 0 ? 'missing' : rank + 1} for ${example.text}`);
    }
  }
  for (const k of [1, 3, 8]) console.log(`Top ${k}: ${ranks.filter(i => i >= 0 && i < k).length}/${ranks.length}`);
}
