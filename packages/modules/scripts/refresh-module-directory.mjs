/** Copy the canonical package projections verbatim from one installed package or Enbox checkout. */
import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { ProfileDefinition } from '@enbox/modules';
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const check = args.includes('--check');
const path = args.find(arg => !arg.startsWith('--'));
const root = path ? resolve(path) : dirname(createRequire(import.meta.url).resolve('@enbox/modules/package.json'));
const source = await readFile(join(root, 'directory/briand.json'));
const index = await readFile(join(root, 'src/generated/chat-index.json'));
const modules = JSON.parse(index).modules;
const bundles = JSON.parse(source);
// Profile is shared with the released web wallet at a fixed URI. Check the
// release we consume before either directory file is overwritten.
const profile = bundles.find(bundle => bundle.definition.module === ProfileDefinition.module);
if (!isDeepStrictEqual(profile?.definition, ProfileDefinition)) {
  throw new Error('The directory Profile definition differs from the released Enbox Profile. Update the source package before refreshing.');
}
const byUri = new Map(modules.map(entry => [entry.module, entry]));
if (byUri.size !== bundles.length || byUri.size !== modules.length || new Set(bundles.map(bundle => bundle.id)).size !== bundles.length ||
    bundles.some(bundle => !byUri.has(bundle.definition.module) || byUri.get(bundle.definition.module).id !== bundle.id ||
      !Array.isArray(bundle.capturePaths) || JSON.stringify(bundle.capturePaths) !== JSON.stringify(byUri.get(bundle.definition.module).paths.map(path => path.path)))) {
  throw new Error('Directory bundles and capture index must come from the same canonical package version.');
}
for (const [name, data] of [['index.json', source], ['chat-index.json', index]]) {
  const out = join(here, '../modules', name);
  if (check) {
    if (!data.equals(await readFile(out))) throw new Error('Directory snapshot differs: ' + name);
    continue;
  }
  await writeFile(out + '.tmp', data);
  await rename(out + '.tmp', out);
}
console.log((check ? 'Verified ' : 'Refreshed ') + bundles.length + ' canonical Enbox modules.');
