import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const INTEGRATION_RE =
  /^(?:background-|capture-service|save-end-to-end|module-proposal-workflow|mint-client|memory-dream|mcp-|quick-capture|semantic-and-routines).*\.test\.ts$/;
const MICROAPPS_RE = /^microapp-.*\.test\.ts$/;

const CONCURRENCY = {
  microapps: 2,
  integration: 3,
  unit: 4,
};

const srcDir = new URL('../src', import.meta.url).pathname;
const allFiles = readdirSync(srcDir)
  .filter(name => name.endsWith('.test.ts'))
  .sort();

const buckets = {
  microapps: allFiles.filter(name => MICROAPPS_RE.test(name)),
  integration: allFiles.filter(name => !MICROAPPS_RE.test(name) && INTEGRATION_RE.test(name)),
  unit: allFiles.filter(name => !MICROAPPS_RE.test(name) && !INTEGRATION_RE.test(name)),
};

const totalBucketed = buckets.microapps.length + buckets.integration.length + buckets.unit.length;
const uniqueBucketed = new Set([...buckets.microapps, ...buckets.integration, ...buckets.unit]).size;
if (totalBucketed !== allFiles.length || uniqueBucketed !== allFiles.length) {
  throw new Error(
    `Bucket partition mismatch: total=${allFiles.length} bucketed=${totalBucketed} unique=${uniqueBucketed}`,
  );
}

const args = process.argv.slice(2);
if (args.includes('--list')) {
  for (const [name, list] of Object.entries(buckets)) {
    console.log(`${name}: ${list.length} files (concurrency=${CONCURRENCY[name]})`);
  }
  console.log(`total: ${allFiles.length} files`);
  process.exit(0);
}

const bucketFlag = args.find(arg => arg.startsWith('--bucket='))?.slice('--bucket='.length);
if (bucketFlag && !(bucketFlag in buckets)) {
  throw new Error(`Unknown bucket "${bucketFlag}". Expected microapps, integration, or unit.`);
}

const selected = bucketFlag
  ? buckets[bucketFlag].map(name => join('src', name))
  : allFiles.map(name => join('src', name));
const concurrency = bucketFlag ? CONCURRENCY[bucketFlag] : 3;

const child = spawn(process.execPath, ['--import', 'tsx', '--test', `--test-concurrency=${concurrency}`, ...selected], {
  stdio: 'inherit',
  cwd: new URL('..', import.meta.url).pathname,
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
