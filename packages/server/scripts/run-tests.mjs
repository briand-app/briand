import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MICROAPPS_RE = /^microapp-.*\.test\.ts$/;
const MICROAPPS_RUNTIME_RE = /^microapp-(?:hardening|intent-checks|screenshots)\.test\.ts$/;
const INTEGRATION_CHAT_RE =
  /^(?:background-(?:chat-|dwn|jobs)|capture-service|save-end-to-end|quick-capture|semantic-and-routines).*\.test\.ts$/;
const INTEGRATION_MCP_RE = /^(?:background-mcp|mcp-|mint-client|memory-dream).*\.test\.ts$/;

const CONCURRENCY = {
  'microapps-service': 3,
  'microapps-runtime': 3,
  'integration-chat': 3,
  'integration-mcp': 3,
  unit: 4,
  // Aggregate backwards-compatibility aliases
  microapps: 3,
  integration: 3,
};

const srcDir = fileURLToPath(new URL('../src', import.meta.url));
const allFiles = readdirSync(srcDir)
  .filter(name => name.endsWith('.test.ts'))
  .sort();

const ciBuckets = {
  'microapps-service': allFiles.filter(name => MICROAPPS_RE.test(name) && !MICROAPPS_RUNTIME_RE.test(name)),
  'microapps-runtime': allFiles.filter(name => MICROAPPS_RUNTIME_RE.test(name)),
  'integration-chat': allFiles.filter(name => !MICROAPPS_RE.test(name) && INTEGRATION_CHAT_RE.test(name)),
  'integration-mcp': allFiles.filter(
    name => !MICROAPPS_RE.test(name) && !INTEGRATION_CHAT_RE.test(name) && INTEGRATION_MCP_RE.test(name),
  ),
  unit: allFiles.filter(
    name => !MICROAPPS_RE.test(name) && !INTEGRATION_CHAT_RE.test(name) && !INTEGRATION_MCP_RE.test(name),
  ),
};

const bucketEntries = Object.entries(ciBuckets);
const flattened = bucketEntries.flatMap(([, list]) => list);
const uniqueBucketed = new Set(flattened);
if (flattened.length !== allFiles.length || uniqueBucketed.size !== allFiles.length) {
  const missing = allFiles.filter(name => !uniqueBucketed.has(name));
  const counts = new Map();
  for (const name of flattened) counts.set(name, (counts.get(name) ?? 0) + 1);
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name);
  throw new Error(
    `Bucket partition mismatch: total=${allFiles.length} bucketed=${flattened.length} unique=${uniqueBucketed.size} missing=[${missing.join(', ')}] duplicates=[${duplicates.join(', ')}]`,
  );
}

const buckets = {
  ...ciBuckets,
  microapps: [...ciBuckets['microapps-service'], ...ciBuckets['microapps-runtime']].sort(),
  integration: [...ciBuckets['integration-chat'], ...ciBuckets['integration-mcp']].sort(),
};

const args = process.argv.slice(2);
if (args.includes('--list')) {
  const showFiles = args.includes('--files');
  for (const [name, list] of bucketEntries) {
    console.log(`${name}: ${list.length} files (concurrency=${CONCURRENCY[name]})`);
    if (showFiles) {
      for (const file of list) console.log(`  - ${file}`);
    }
  }
  console.log(
    `total: ${allFiles.length} files (verified exact 1:1 partition across ${bucketEntries.length} CI buckets)`,
  );
  process.exit(0);
}

const bucketFlag = args.find(arg => arg.startsWith('--bucket='))?.slice('--bucket='.length);
if (bucketFlag && !(bucketFlag in buckets)) {
  throw new Error(`Unknown bucket "${bucketFlag}". Expected one of: ${Object.keys(buckets).join(', ')}.`);
}

const selected = bucketFlag
  ? buckets[bucketFlag].map(name => join('src', name))
  : allFiles.map(name => join('src', name));
const concurrency = bucketFlag ? CONCURRENCY[bucketFlag] : 3;

const child = spawn(process.execPath, ['--import', 'tsx', '--test', `--test-concurrency=${concurrency}`, ...selected], {
  stdio: 'inherit',
  cwd: fileURLToPath(new URL('..', import.meta.url)),
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
