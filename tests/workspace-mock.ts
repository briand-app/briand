import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import jsQR from 'jsqr';
import sharp from 'sharp';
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
export const BILLS_BUNDLE = PROTOCOL_CATALOG.find(entry => entry.id === 'bills')!;
export const BILLS_PROTOCOL_URI = BILLS_BUNDLE.definition.module;

export const artifactFile = (path: string, text: string) => ({
  path,
  data: Buffer.from(text).toString('base64'),
  size: Buffer.byteLength(text),
  sha256: 'test',
});

function buildPreviewSvg(width: number, height: number, title: string): string {
  const pad = width >= 800 ? 48 : 24;
  const cardW = width - pad * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="${width}" height="${height}" fill="#f4f7f3"/>
    <rect width="${width}" height="68" fill="#ffffff"/>
    <line x1="0" y1="68" x2="${width}" y2="68" stroke="#d9e4dc" stroke-width="2"/>
    <text x="${pad}" y="42" font-family="sans-serif" font-size="22" font-weight="700" fill="#1b2c22">${title}</text>
    <rect x="${width - pad - 110}" y="20" width="110" height="28" rx="14" fill="#e3f3e8"/>
    <text x="${width - pad - 55}" y="39" text-anchor="middle" font-family="sans-serif" font-size="13" font-weight="600" fill="#175933">Sample data</text>
    <rect x="${pad}" y="96" width="${cardW}" height="108" rx="14" fill="#ffffff" stroke="#d9e4dc" stroke-width="1.5"/>
    <text x="${pad + 20}" y="136" font-family="sans-serif" font-size="18" font-weight="700" fill="#1b2c22">Opening Keynote · Decentralized Identity</text>
    <text x="${pad + 20}" y="170" font-family="sans-serif" font-size="14" fill="#4b6355">Dec 17 · 10:00 AM · Main Auditorium</text>
    <rect x="${pad}" y="224" width="${cardW}" height="108" rx="14" fill="#ffffff" stroke="#d9e4dc" stroke-width="1.5"/>
    <text x="${pad + 20}" y="264" font-family="sans-serif" font-size="18" font-weight="700" fill="#1b2c22">Workshop · Personal Micro-Apps</text>
    <text x="${pad + 20}" y="298" font-family="sans-serif" font-size="14" fill="#4b6355">Dec 17 · 1:30 PM · Studio B</text>
    <rect x="${pad}" y="352" width="${cardW}" height="108" rx="14" fill="#ffffff" stroke="#d9e4dc" stroke-width="1.5"/>
    <text x="${pad + 20}" y="392" font-family="sans-serif" font-size="18" font-weight="700" fill="#1b2c22">Speaker Dinner</text>
    <text x="${pad + 20}" y="426" font-family="sans-serif" font-size="14" fill="#4b6355">Dec 17 · 7:00 PM · Harbor Bistro</text>
  </svg>`;
}

let cachedPreviews: Promise<{ desktopPreviewJpeg: string; mobilePreviewJpeg: string }> | undefined;

/**
 * Generates genuine nontrivial 1280x800 desktop and 390x844 mobile preview JPEGs via sharp (~5ms,
 * cached per worker) instead of launching Chromium in a file-level `test.beforeAll`, keeping
 * Playwright free to shard tests individually across CI runners.
 */
export function getPreviewJpegs(): Promise<{ desktopPreviewJpeg: string; mobilePreviewJpeg: string }> {
  cachedPreviews ??= Promise.all([
    sharp(Buffer.from(buildPreviewSvg(1280, 800, 'Conference Itinerary')))
      .jpeg({ quality: 82 })
      .toBuffer()
      .then(buf => buf.toString('base64')),
    sharp(Buffer.from(buildPreviewSvg(390, 844, 'Conference Itinerary')))
      .jpeg({ quality: 82 })
      .toBuffer()
      .then(buf => buf.toString('base64')),
  ]).then(([desktopPreviewJpeg, mobilePreviewJpeg]) => ({ desktopPreviewJpeg, mobilePreviewJpeg }));
  return cachedPreviews;
}

export async function mockWorkspace(page: Page, options: { connected?: boolean; granted?: string[] } = {}) {
  const { desktopPreviewJpeg, mobilePreviewJpeg } = await getPreviewJpegs();
  await mockBrowserData(page, options);
  const granted = new Set(options.granted ?? [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol)]);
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
    previews?: Array<{
      id: string;
      caption: string;
      width: number;
      height: number;
      viewport?: 'desktop' | 'mobile';
      mimeType: 'image/jpeg';
      data: string;
    }>;
  } = {
    appId: app.appId,
    versionId,
    digest: 'test',
    files: [artifactFile('manifest.json', JSON.stringify(app.manifest))],
    previews: [
      {
        id: 'desktop-overview',
        caption: 'Desktop · Overview (sample data)',
        width: 1280,
        height: 800,
        viewport: 'desktop',
        mimeType: 'image/jpeg',
        data: desktopPreviewJpeg,
      },
      {
        id: 'mobile-overview',
        caption: 'Mobile · Overview (sample data)',
        width: 390,
        height: 844,
        viewport: 'mobile',
        mimeType: 'image/jpeg',
        data: mobilePreviewJpeg,
      },
    ],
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
        const module = appModules.find(module => module.id === key || module.protocol === key);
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
  return {
    requests,
    records,
    jobs,
    reviews,
    receipts,
    apps,
    app,
    versionId,
    artifact,
    desktopPreviewJpeg,
    mobilePreviewJpeg,
  };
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

export async function decodeQrPng(pngPath: string): Promise<string> {
  const { data, info } = await sharp(pngPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const decoded = jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height);
  return decoded?.data.trim() ?? '';
}

export async function captureThemeScreenshots(
  page: Page,
  name: string,
  projectName: string,
  target?: ReturnType<Page['locator']>,
) {
  const dir = process.env.BRIAND_CAPTURE_SCREENSHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(t => {
      document.documentElement.dataset.theme = t;
    }, theme);
    await page.waitForTimeout(120);
    const outPath = join(dir, `${name}-${projectName}-${theme}.png`);
    if (target) await target.screenshot({ path: outPath });
    else await page.screenshot({ path: outPath });
  }
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
}
