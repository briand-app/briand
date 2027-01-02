import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import type { Page } from '@playwright/test';
import jsQR from 'jsqr';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { protocolPaths } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { mockBrowserData } from './browser-data-mock';
import { DEFAULT_TEST_DATE, makeJob, mockStandardApiRoutes, openNavigation } from './background-api-mock';

export const date = DEFAULT_TEST_DATE;
export const navigation = openNavigation;
export const appModules = [
  'stock-watchlists',
  'tasks',
  'bookmarks',
  'contacts',
  'pantry',
  'recipes',
  'warranties',
  'belongings',
].map(id => {
  const bundle = PROTOCOL_CATALOG.find(entry => entry.id === id)!;
  return { ...bundle, protocol: bundle.definition.module, paths: protocolPaths(bundle) };
});
export const [watchlist, tasks] = appModules;
export const STOCKS_PROTOCOL_URI = watchlist.protocol;
export const EVENTS_BUNDLE = PROTOCOL_CATALOG.find(entry => entry.id === 'events')!;
export const EVENTS_PROTOCOL_URI = EVENTS_BUNDLE.definition.module;
export const BILLS_PROTOCOL_URI = PROTOCOL_CATALOG.find(entry => entry.id === 'bills')!.definition.module;

export const artifactFile = (path: string, text: string) => ({
  path,
  data: Buffer.from(text).toString('base64'),
  size: Buffer.byteLength(text),
  sha256: 'test',
});

export async function mockWorkspace(
  page: Page,
  options: { connected?: boolean; granted?: string[]; extraModules?: string[] } = {},
) {
  await mockBrowserData(page, options);
  const extra = (options.extraModules ?? []).map(id => {
    const bundle = PROTOCOL_CATALOG.find(entry => entry.id === id || entry.definition.module === id)!;
    return { ...bundle, protocol: bundle.definition.module, paths: protocolPaths(bundle) };
  });
  const allModules = [...appModules, ...extra];
  const granted = new Set(options.granted ?? [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol)]);
  if (granted.has(APPS_PROTOCOL_URI)) granted.add(BRIAND_PRIVATE_PROTOCOL_URI);
  const lastWrites: Record<string, string> = {
    [watchlist.id]: date,
    [tasks.id]: new Date(Date.now() - 3 * 3600_000).toISOString(),
  };
  const state = (module: typeof watchlist) => ({
    ...module,
    authorized: granted.has(module.protocol),
    installed: granted.has(module.protocol) ? true : null,
    ...(granted.has(module.protocol) && lastWrites[module.id] ? { lastWrite: lastWrites[module.id] } : {}),
  });
  const stockRecord = { id: 'watchlist-1', data: { name: 'EXAMPLE' }, updatedAt: date };
  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    memory: [],
    run: [],
    trace: [],
    feedback: [],
    app: [],
    appVersion: [],
    review: [],
    receipt: [],
  };
  const jobs: any[] = [];
  const policies: any[] = [];
  const reviews: any[] = [];
  const receipts: any[] = [];
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const versionId = `v-${'a'.repeat(40)}`;
  const app = {
    schemaVersion: 1,
    appId: 'app-preview-ui',
    name: 'My watchlist',
    description: 'A personal dashboard.',
    status: 'preview',
    currentVersion: versionId,
    createdAt: date,
    updatedAt: date,
    manifest: {
      schemaVersion: 1,
      appId: 'app-preview-ui',
      name: 'My watchlist',
      description: 'A personal dashboard.',
      runtimeVersion: 1,
      bindings: [
        {
          module: STOCKS_PROTOCOL_URI,
          fingerprint: 'example',
          paths: ['watchlist', 'watchlist/stock'],
          permissions: ['read'],
        },
      ],
      dataSources: [],
    },
  };
  const apps: any[] = [app];
  const artifact: {
    appId: string;
    versionId: string;
    digest: string;
    files: ReturnType<typeof artifactFile>[];
  } = {
    appId: app.appId,
    versionId,
    digest: 'test',
    files: [artifactFile('manifest.json', JSON.stringify(app.manifest))],
  };
  await mockStandardApiRoutes(page, records, {
    requests,
    status: { model: 'test' },
    connectors: { backgroundSync: true },
    onRoute: async ({ url, path, method, body, json }) => {
      const reply = async (value: unknown, status?: number) => {
        await json(value, status);
        return true;
      };
      if (path === '/api/background/session') return reply({ ready: true, modules: [...granted] });
      if (path === '/api/background/machine/status' || path === '/api/background/machine/wake') {
        return reply({ machine: { machineId: 'test-machine', state: 'awake', enclavePublicKeyJwk: { kty: 'EC' } } });
      }
      if (path === '/api/background/access') return reply({ ready: granted.has(url.searchParams.get('module') || '') });
      if (path === '/api/background/policies') {
        if (method === 'POST') {
          policies.splice(0, policies.length, {
            ...body,
            schemaVersion: 1,
            moduleFingerprint: 'test',
            updatedAt: date,
          });
          return reply({ policy: policies[0] });
        }
        return reply({ policies });
      }
      if (path === '/api/background/records') return reply({ records: [stockRecord] });
      if (path === '/api/background/receipts') return reply({ receipts });
      if (path === '/api/background/reviews' && method === 'POST') {
        const decided = body.decisions.map((decision: any) =>
          Object.assign(
            reviews.find(item => item.reviewId === decision.reviewId),
            { status: decision.verdict === 'approved' ? 'committed' : 'dismissed' },
          ),
        );
        return reply({ reviews: decided });
      }
      if (path === '/api/background/reviews') return reply({ reviews });
      if (path.startsWith('/api/background/reviews/') && method === 'POST') {
        const review = reviews.find(item => path.endsWith(item.reviewId));
        Object.assign(review, { status: 'committed' });
        return reply({ review });
      }
      if (path === '/api/background/apps') return reply({ apps, suggestions: [], accessRequired: false });
      if (path.endsWith('/versions')) {
        return reply({
          versions: [
            {
              schemaVersion: 1,
              appId: app.appId,
              versionId,
              manifest: app.manifest,
              createdAt: date,
              artifactDigest: 'test',
            },
          ],
        });
      }
      if (path.endsWith('/artifact')) return reply(artifact);
      if (path === '/api/background/jobs' && method === 'GET') return reply({ jobs, inferenceReady: true });
      if (path === '/api/background/jobs' && method === 'POST') {
        const job = makeJob({
          id: `job-${jobs.length + 1}`,
          kind: body.kind,
          appContext: body.input.context,
          status: 'queued',
          attempts: 0,
        });
        jobs.unshift(job);
        if (body.kind === 'assistant.turn')
          setTimeout(() => {
            const conversation = {
              id: 'conversation-cloud',
              logicalId: body.input.conversationKey,
              title: body.input.text.slice(0, 40),
              createdAt: date,
              updatedAt: date,
            };
            const userMessage = {
              id: 'message-user',
              logicalId: `${job.id}-user`,
              conversationId: conversation.id,
              role: 'user',
              content: body.input.text,
              createdAt: date,
            };
            const assistantMessage = {
              id: 'message-assistant',
              logicalId: `${job.id}-assistant`,
              conversationId: conversation.id,
              role: 'assistant',
              content: 'Saved after you left.',
              createdAt: date,
            };
            records.conversation.push(conversation);
            records.message.push(userMessage, assistantMessage);
            Object.assign(job, {
              status: 'succeeded',
              stage: 'completed',
              result: { conversation, userMessage, assistantMessage },
            });
          }, 700);
        return reply({ job }, 202);
      }
      if (path.startsWith('/api/background/jobs/')) {
        const [, id, action] =
          path.match(/^\/api\/background\/jobs\/([^/]+)(?:\/(authorize|cancel|retry|answer))?$/) || [];
        const job = jobs.find(job => job.id === id);
        if (!job) return reply({ error: 'Request unavailable.' }, 404);
        if (action && method === 'POST')
          job.status = action === 'cancel' ? 'cancelled' : action === 'authorize' ? 'succeeded' : 'queued';
        return reply({ job });
      }
      if (path === '/v1/feedback' && method === 'POST') {
        return reply({ ok: true, id: 'fb_0123456789abcdef01234567', receivedAt: date }, 201);
      }
      if (path === '/api/feedback' && method === 'POST') {
        return reply(
          { submissionId: 'fb-srv-1', feedbackId: body?.feedbackId || 'fb-1', createdAt: date, bytes: 1024 },
          201,
        );
      }
      if (path === '/__dwn-test/protocols') {
        return reply({
          protocols: appModules.map(module => ({
            ...state(module),
            paths: module.paths.map(path => path.path),
            ...(module.id === 'warranties'
              ? { parentOptions: [[PROTOCOL_CATALOG.find(entry => entry.id === 'belongings')!.definition.module]] }
              : {}),
          })),
        });
      }
      if (path.startsWith('/__dwn-test/protocols/')) {
        const key = decodeURIComponent(path.slice('/__dwn-test/protocols/'.length)).replace(/\/records$/, '');
        const module = allModules.find(module => module.id === key || module.protocol === key);
        return module
          ? reply({ protocol: state(module), records: module.id === watchlist.id ? [stockRecord] : [] })
          : reply({ error: 'Unknown module' }, 404);
      }
      if (path === '/__dwn-test/wallet/connect') {
        for (const uri of body.modules ?? []) granted.add(uri);
        return reply({ ok: true });
      }
      if (path.startsWith('/__dwn-test/wallet/')) return reply({ ok: true, remaining: 0 });
      return false;
    },
    onUnmatched: async ({ path, json }) => {
      await json({ error: `Unmocked ${path}` }, 404);
    },
  });
  return { requests, records, jobs, reviews, receipts, apps, app, versionId, artifact };
}

export function makePublishedApp(
  base: Record<string, any>,
  overrides: { appId: string; name: string; publishedUrl: string; versionId?: string },
) {
  const version = overrides.versionId ?? base.currentVersion;
  return {
    ...base,
    appId: overrides.appId,
    name: overrides.name,
    status: 'published',
    currentVersion: version,
    publishedVersion: version,
    publishedUrl: overrides.publishedUrl,
  };
}

export function makePublishedAppJob(
  app: Record<string, any>,
  options: {
    buildId: string;
    publishId: string;
    versionId?: string;
    publishedUrl: string;
    buildTitle?: string;
    publishTitle?: string;
    appContext?: Record<string, unknown>;
  },
) {
  const versionId = options.versionId ?? app.currentVersion;
  return makeJob({
    id: options.buildId,
    kind: 'apps.build',
    title: options.buildTitle ?? 'Build your app',
    ...(options.appContext ? { appContext: options.appContext } : {}),
    result: { app, versionId, publicationRequested: true, publicationState: 'published' },
    publicationJob: makeJob({
      id: options.publishId,
      kind: 'apps.publish',
      stage: 'published',
      title: options.publishTitle ?? 'Publish app',
      appContext: { buildJobId: options.buildId },
      result: { app, publication: { url: options.publishedUrl, deploymentId: 'dep-1', publishedAt: date } },
    }),
  });
}

export const creator = (page: Page) => page.getByRole('dialog', { name: 'Create a personal app' });
export const appRequirements = 'What should this app do? (optional)';

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePngToRgba(buf: Buffer): { data: Uint8ClampedArray; width: number; height: number } {
  if (buf.length < 33 || buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('Invalid PNG signature');
  }
  let width = 0;
  let height = 0;
  let colorType = 6;
  let palette: Buffer | undefined;
  const idat: Buffer[] = [];
  for (let off = 8; off + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const chunk = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      colorType = chunk[9]!;
    } else if (type === 'PLTE') palette = chunk;
    else if (type === 'IDAT') idat.push(chunk);
    else if (type === 'IEND') break;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const rowStart = y * stride;
    const srcStart = y * (stride + 1) + 1;
    for (let i = 0; i < stride; i++) {
      const x = raw[srcStart + i]!;
      const a = i >= bpp ? recon[rowStart + i - bpp]! : 0;
      const b = y > 0 ? recon[rowStart - stride + i]! : 0;
      const c = y > 0 && i >= bpp ? recon[rowStart - stride + i - bpp]! : 0;
      recon[rowStart + i] =
        (filter === 0
          ? x
          : filter === 1
            ? x + a
            : filter === 2
              ? x + b
              : filter === 3
                ? x + ((a + b) >> 1)
                : x + paethPredictor(a, b, c)) & 0xff;
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const o = p * 4;
    if (colorType === 6) rgba.set(recon.subarray(o, o + 4), o);
    else if (colorType === 2) {
      rgba[o] = recon[p * 3]!;
      rgba[o + 1] = recon[p * 3 + 1]!;
      rgba[o + 2] = recon[p * 3 + 2]!;
      rgba[o + 3] = 255;
    } else if (colorType === 3 && palette) {
      const idx = recon[p]! * 3;
      rgba[o] = palette[idx]!;
      rgba[o + 1] = palette[idx + 1]!;
      rgba[o + 2] = palette[idx + 2]!;
      rgba[o + 3] = 255;
    } else {
      rgba[o] = rgba[o + 1] = rgba[o + 2] = recon[p * bpp]!;
      rgba[o + 3] = colorType === 4 ? recon[p * 2 + 1]! : 255;
    }
  }
  return { data: rgba, width, height };
}

export async function decodeQrPng(pngPath: string): Promise<string> {
  const { data, width, height } = decodePngToRgba(readFileSync(pngPath));
  return jsQR(data, width, height)?.data.trim() ?? '';
}
