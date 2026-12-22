import { MICROAPP_TEMPLATE_URL } from '@briand/microapp-runtime';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@briand/shared/record-schema';
import { JobExecutionError } from './background-job-runner.js';

export const walletReferrerPolicy = 'strict-origin';
export const hostedAppFiles = [
  'index.html',
  'host.js',
  'app.js',
  'validator.js',
  'manifest.json',
  'modules.json',
  'fixtures.json',
  'styles.css',
] as const;
export const brandingAppFiles = ['icon.svg', 'icon-192.png'] as const;
const securityError = () =>
  new JobExecutionError(
    'UNRECOGNIZED_HOSTED_ARTIFACT',
    'The public files do not reproduce the recorded release artifact.',
    false,
  );
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Only the maintained wildcard policy belongs to the host. Preserve every
 * other directive and route in an ordinary published archive. */
export function hostedHeaders(source: string): string {
  const lines = source.split('\n');
  const wildcard = lines.findIndex(line => line.trim() === '/*');
  if (wildcard < 0)
    return source + (source && !source.endsWith('\n') ? '\n' : '') + '/*\n  Referrer-Policy: strict-origin\n';
  let index = wildcard + 1;
  while (index < lines.length && !/^[^\s#]/.test(lines[index])) {
    if (/^\s+Referrer-Policy\s*:/i.test(lines[index])) {
      lines[index] = lines[index].replace(/(:\s*)[^\r]*/, '$1' + walletReferrerPolicy);
      return lines.join('\n');
    }
    index++;
  }
  lines.splice(wildcard + 1, 0, '  Referrer-Policy: strict-origin');
  return lines.join('\n');
}

export interface PublicReleaseFile {
  path: string;
  data: Buffer;
  size: number;
  sha256: string;
}
export function releaseFile(path: string, data: Buffer): PublicReleaseFile {
  return { path, data, size: data.length, sha256: sha(data) };
}
export function releaseDigest(files: PublicReleaseFile[]): string {
  return sha(Buffer.from(canonicalJson(files.map(({ path, size, sha256 }) => ({ path, size, sha256 })))));
}

export const hasBrowserWorker = (index: Buffer): boolean =>
  index.toString('utf8').includes('<html lang="en" data-enbox-runtime="sw-v1">');
export const hasBrandingAssets = (index: Buffer): boolean => index.toString('utf8').includes('href="./icon.svg"');

/** Rebuild only the maintained shell. User code, validators, styles, and
 * schemas stay byte-identical. No owner delegate or source archive is needed. */
export async function upgradeHostedShell(files: PublicReleaseFile[]): Promise<PublicReleaseFile[]> {
  const byName = new Map(files.map(file => [file.path, file]));
  const index = byName.get('index.html')?.data;
  if (
    !index ||
    !index.toString('utf8').includes('<script src="./host.js" defer>') ||
    JSON.parse(byName.get('manifest.json')?.data.toString('utf8') || '{}').runtimeVersion !== 1
  )
    throw securityError();
  const directory = await mkdtemp(join(tmpdir(), 'briand-public-shell-'));
  try {
    const userAssets = ['app.js', 'validator.js', 'manifest.json', 'modules.json', 'fixtures.json', 'styles.css'];
    for (const name of userAssets) {
      const file = byName.get(name);
      if (!file) throw securityError();
      await writeFile(join(directory, name), file.data, { mode: 0o600 });
    }
    const root = MICROAPP_TEMPLATE_URL;
    const { buildHostShell } = await import(new URL('build-host.mjs', root).href);
    await buildHostShell({ directory, templateRoot: fileURLToPath(root) });
    const upgraded = [];
    for (const name of [...hostedAppFiles, ...brandingAppFiles, 'sw.js', '_headers']) {
      upgraded.push(
        userAssets.includes(name) ? byName.get(name)! : releaseFile(name, await readFile(join(directory, name))),
      );
    }
    return upgraded;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
