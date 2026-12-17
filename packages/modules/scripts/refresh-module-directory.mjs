/** Assemble the canonical Enbox module bundle snapshot from pure @enbox/modules artifacts (dist/artifacts/index.json + definition.json + schemas/*.json). */
import { createHash } from 'node:crypto';
import { access, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';
import { ProfileDefinition } from '@enbox/modules';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const check = args.includes('--check');
const path = args.find(arg => !arg.startsWith('--'));
const root = path ? resolve(path) : resolve(here, '../../../node_modules/@enbox/modules');

async function resolveArtifactsRoot(baseDir) {
  for (const candidate of [join(baseDir, 'dist/artifacts'), join(baseDir, 'modules'), baseDir]) {
    try {
      await access(join(candidate, 'index.json'));
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(
    `Could not find index.json under ${baseDir} (checked dist/artifacts/, modules/, and root). ` +
    'Run "bun run --filter @enbox/modules generate" first.'
  );
}

const modulesRoot = await resolveArtifactsRoot(root);
const indexDoc = JSON.parse(await readFile(join(modulesRoot, 'index.json'), 'utf8'));
if (!Array.isArray(indexDoc?.modules) || indexDoc.modules.length === 0) {
  throw new Error('Expected non-empty modules[] array in index.json.');
}

const bundles = [];
for (const entry of indexDoc.modules) {
  const definition = JSON.parse(await readFile(join(modulesRoot, entry.definition), 'utf8'));
  const catalog = JSON.parse(await readFile(join(modulesRoot, entry.catalog), 'utf8'));
  const schemas = {};
  for (const record of catalog.records ?? []) {
    if (!record.schemaFile) continue;
    const schema = JSON.parse(await readFile(join(modulesRoot, entry.id, record.schemaFile), 'utf8'));
    if (typeof schema?.$id === 'string' && schema.$id) {
      schemas[schema.$id] = schema;
    }
  }
  const label = typeof definition.metadata?.title === 'string' && definition.metadata.title.trim()
    ? definition.metadata.title.trim()
    : catalog.name;
  const description = typeof definition.metadata?.description === 'string' && definition.metadata.description.trim()
    ? definition.metadata.description.trim()
    : catalog.description;
  bundles.push({
    id: entry.id,
    label,
    description,
    source: 'catalog',
    definition,
    schemas,
  });
}

// Profile is shared with the released web wallet at a fixed URI. Check policy
// compatibility against the release we consume before overwriting snapshots.
const profile = bundles.find(bundle => bundle.definition.module === ProfileDefinition.module);
if (!profile?.definition || !authoredModuleDefinitionsEqual(profile.definition, ProfileDefinition)) {
  throw new Error('The directory Profile definition differs from the released Enbox Profile. Update the source package before refreshing.');
}
if (
  new Set(bundles.map(bundle => bundle.definition.module)).size !== bundles.length ||
  new Set(bundles.map(bundle => bundle.id)).size !== bundles.length
) {
  throw new Error('Directory bundles must have unique module URIs and IDs.');
}

const serialized = Buffer.from(JSON.stringify(bundles, null, 2) + '\n', 'utf8');
const out = join(here, '..', 'index.json');
if (check) {
  if (!serialized.equals(await readFile(out))) throw new Error('Directory snapshot differs: index.json');
} else {
  await writeFile(out + '.tmp', serialized);
  await rename(out + '.tmp', out);
}
const digest = createHash('sha256').update(serialized).digest('hex');
console.log(`${check ? 'Verified ' : 'Refreshed '}${bundles.length} canonical Enbox modules (sha256:${digest}).`);
