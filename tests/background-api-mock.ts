import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page, type Route } from '@playwright/test';
import { sanitizeAssistantAttachmentRefs, sanitizeAttachmentRefs } from '@briand/shared/attachments';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { protocolPaths } from '@briand/shared/record-schema';
import { sanitizeWebSources } from '@briand/shared/web-sources';

export const DEFAULT_TEST_DATE = '2026-11-15T00:00:00Z';
export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
// 16x16 1-frame VP9-in-MP4 (open-source codec playable in headless Chromium without proprietary H.264).
export const TINY_MP4_BASE64 =
  'AAAAJGZ0eXBpc29tAAACAGlzb21pc282aXNvMnZwMDltcDQxAAACt21vb3YAAAB4bXZoZAEAAAAAAAAA51ygIQAAAADnXKAhAAAD6AAAAAAAAAAhAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAIPdHJhawAAAGh0a2hkAQAAAwAAAADnXKAhAAAAAOdcoCEAAAABAAAAAAAAAAAAAAAhAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAQAAAAEAAAAAABn21kaWEAAAAsbWRoZAEAAAAAAAAA51ygIQAAAADnXKAhAAB1MAAAAAAAAAAhVcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAVmlkZW9IYW5kbGVyAAAAAT5taW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAlZGluZgAAAB1kcmVmAAAAAAAAAAEAAAANdXJsIAAAAAEAAAAA/XN0YmwAAAAQc3RzYwAAAAAAAAAAAAAAEHN0dHMAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAALFzdHNkAAAAAAAAAAEAAAChdnAwOQAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAQABAASAAAAEgAAAAAAAAAAQpWUEMgQ29kaW5nAAAAAAAAAAAAAAAAAAAAAAAAAAAAABj//wAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAAAAAAAAAAAAABR2cGNDAQAAAAAAgQENAQAAAAAAE2NvbHJuY2x4AAEADQABgAAAAChtdmV4AAAAIHRyZXgAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAAAAAABobW9vZgAAABBtZmhkAAAAAAAAAAEAAABQdHJhZgAAABR0ZmhkAAIAIAAAAAEBAQAAAAAAFHRmZHQBAAAAAAAAAAAAAAAAAAAgdHJ1bgEAAwUAAAABAAAAcAIAAAAAAAPnAAAAPAAAAERtZGF0gkmDQlAA8AD2BjgkHBg6AAAgQAAim//+IdYMw0/YQb9o3UchKVl4x0XA57TQyzkcW+///+zx////p5AAAAAATG1mcmEAAAA0dGZyYQEAAAAAAAABAAAAPwAAAAEAAAAAAAAAAAAAAAAAAALbAAAAAQAAAAEAAAABAAAAEG1mcm8AAAAAAAAATA==';

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

export async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
}

export async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

export function makeProtocolFixture(id: string, overrides: Record<string, unknown> & { onlyPaths?: string[] } = {}) {
  const bundle = PROTOCOL_CATALOG.find(entry => entry.id === id);
  if (!bundle) throw new Error(`Unknown catalog protocol fixture: ${id}`);
  const { onlyPaths, ...rest } = overrides;
  const allPaths = protocolPaths(bundle);
  return {
    ...bundle,
    protocol: bundle.definition.module,
    authorized: true,
    writable: true,
    installed: true,
    paths: onlyPaths ? allPaths.filter(p => onlyPaths.includes(p.path)) : allPaths,
    ...rest,
  };
}

export function makeAccountOverview(
  overrides: {
    accountId?: string;
    mintUrl?: string;
    walletUrl?: string;
    suspended?: boolean;
    vmSeatActive?: boolean;
    vmSeatExpiresAt?: string | null;
    plan?: Record<string, unknown> | null;
    workspace?: Record<string, unknown>;
  } = {},
) {
  const defaultResetsAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
  const defaultAiExpiresAt = new Date(Date.now() + 84 * 86_400_000).toISOString();
  const defaultSeatExpiresAt = new Date(Date.now() + 365 * 86_400_000).toISOString();
  const defaultBucket = {
    percentUsed: 0,
    admissionState: 'available',
    hasPendingHold: false,
    resetsAt: defaultResetsAt,
    isFinalWeek: false,
  };
  const defaultPlan = {
    label: 'Early Access',
    aiActive: true,
    aiExpiresAt: defaultAiExpiresAt,
    weeksRemaining: 12,
    totalWeeks: 13,
    currentWeek: 2,
    cycleResetsAt: defaultResetsAt,
    isFinalWeek: false,
    buckets: {
      privateAi: { ...defaultBucket },
      imageGen: { ...defaultBucket },
      videoGen: { ...defaultBucket },
    },
    mediaImpactPct: {
      'image:google/gemini-nano-banana-3': { estPct: 2, maxPct: 2 },
      'video:google/veo-3.1-lite:720p:6:audio': { estPct: 4, maxPct: 6 },
      'video:google/veo-3.1-lite:720p:6:mute': { estPct: 4, maxPct: 6 },
      'video:google/veo-3.1-lite:1080p:8:audio': { estPct: 11, maxPct: 15 },
      'video:black-forest-labs/flux-3-1-video:720p:5:audio': { estPct: 5, maxPct: 8 },
      'video:bytedance/seedance-2.6-flash:720p:4:audio': { estPct: 3, maxPct: 5 },
    },
  };
  const resolvedPlan =
    overrides.plan === null
      ? null
      : overrides.plan
        ? {
            ...defaultPlan,
            ...overrides.plan,
            buckets: {
              ...defaultPlan.buckets,
              ...((overrides.plan.buckets as Record<string, unknown> | undefined) ?? {}),
            },
            mediaImpactPct: {
              ...defaultPlan.mediaImpactPct,
              ...((overrides.plan.mediaImpactPct as Record<string, unknown> | undefined) ?? {}),
            },
          }
        : defaultPlan;
  return {
    accountId: overrides.accountId ?? 'ac_test_account_01',
    mintUrl: overrides.mintUrl ?? 'https://mint.enbox.id',
    walletUrl: overrides.walletUrl ?? 'https://wallet.enbox.id/settings/storage',
    suspended: overrides.suspended ?? false,
    vmSeatActive: overrides.vmSeatActive ?? true,
    vmSeatExpiresAt: overrides.vmSeatExpiresAt !== undefined ? overrides.vmSeatExpiresAt : defaultSeatExpiresAt,
    plan: resolvedPlan,
    workspace: {
      provisioned: false,
      status: 'not_provisioned',
      region: null,
      activeComputeSeconds: 0,
      updatedAt: null,
      ...overrides.workspace,
    },
  };
}

export async function mockAttachmentStore(
  page: Page,
  files: Record<string, { filename: string; mimeType: string; base64?: string; text?: string }>,
) {
  const entries = Object.entries(files).map(([id, f]) => ({
    id,
    filename: f.filename,
    mimeType: f.mimeType,
    base64: f.base64 ?? Buffer.from(f.text ?? '', 'utf8').toString('base64'),
  }));
  const fallbackId = entries[0]?.id ?? '';
  await page.route('**/src/attachment-store.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
const files = Object.fromEntries(${JSON.stringify(entries)}.map(f => {
  const bytes = Uint8Array.from(atob(f.base64), c => c.charCodeAt(0));
  return [f.id, { filename: f.filename, mimeType: f.mimeType, blob: new Blob([bytes], { type: f.mimeType }), size: bytes.byteLength }];
}));
export const inspectAttachmentMimeType = async (blob) => (blob && blob.type) || 'application/octet-stream';
export const browserAttachments = {
  authorized: async () => true,
  ensureAccess: async () => {},
  saveDraft: async () => { const f = files[${JSON.stringify(fallbackId)}]; return { recordId: ${JSON.stringify(fallbackId)}, filename: f.filename, mimeType: f.mimeType, size: f.size }; },
  read: async (_owner, id) => files[id] || files[${JSON.stringify(fallbackId)}],
  removeDraft: async () => {},
  remove: async () => {},
};
`,
    }),
  );
}

export function makeJob(overrides: Record<string, any> & { id: string; kind: string }): Record<string, any> {
  const status = overrides.status ?? 'succeeded';
  return {
    title: overrides.kind === 'assistant.turn' ? 'Continue conversation' : 'Build your app',
    status,
    stage: status === 'succeeded' ? 'completed' : status,
    attempts: 1,
    maxAttempts: 3,
    createdAt: DEFAULT_TEST_DATE,
    updatedAt: DEFAULT_TEST_DATE,
    nextAttemptAt: DEFAULT_TEST_DATE,
    ...overrides,
  };
}

export function makeReview(
  overrides: Record<string, any> & {
    reviewId: string;
    jobId: string;
    module: string;
    path: string;
    data: Record<string, unknown>;
  },
): Record<string, any> {
  const {
    reviewId,
    jobId,
    module,
    path,
    data,
    candidateId,
    operation,
    recordId,
    confidence,
    ambiguous,
    fileRequests,
    evidence,
    ...rest
  } = overrides;
  const ts = rest.createdAt ?? DEFAULT_TEST_DATE;
  return {
    schemaVersion: 1,
    reviewId,
    jobId,
    status: 'pending',
    reason: 'Automatic saving is not enabled for this module version.',
    createdAt: ts,
    updatedAt: ts,
    ...rest,
    candidate: {
      id: candidateId ?? reviewId,
      module,
      path,
      data,
      confidence: confidence ?? 0.99,
      evidence: evidence ?? { source: 'site', sourceId: 'm1', excerpt: '' },
      ...(operation ? { operation } : {}),
      ...(recordId ? { recordId } : {}),
      ...(fileRequests ? { fileRequests } : {}),
      ...(ambiguous !== undefined ? { ambiguous } : {}),
    },
  };
}

export function makeReceipt(
  overrides: Record<string, any> & { operationId: string; module: string; path: string },
): Record<string, any> {
  return {
    schemaVersion: 1,
    recordId: `rec-${overrides.operationId}`,
    operation: 'create',
    createdAt: DEFAULT_TEST_DATE,
    ...overrides,
  };
}

export function seedConversation(
  records: Record<string, any[]>,
  conv: { id: string; title: string; [key: string]: any },
  messages: Array<Record<string, any>>,
  defaultDate = DEFAULT_TEST_DATE,
) {
  const conversation = { createdAt: defaultDate, updatedAt: defaultDate, ...conv };
  records.conversation.push(conversation);
  for (const msg of messages) {
    records.message.push({ conversationId: conv.id, createdAt: defaultDate, ...msg });
  }
  return conversation;
}

export interface MockRouteContext {
  route: Route;
  url: URL;
  path: string;
  method: string;
  body: any;
  json: (value: unknown, status?: number) => Promise<void>;
}

export interface MockBackgroundDefaults {
  modules?: string[];
  accessReady?: boolean;
  jobs?: any[];
  reviews?: any[];
  receipts?: any[];
  policies?: any[];
  apps?: any[];
  mediaOrders?: any[];
  dream?: Record<string, unknown>;
  onForget?: (body: any) => void;
  onMediaApproval?: (
    jobId: string,
    body: any,
  ) => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown };
  onStopWaitingMediaOrder?: (
    purchaseId: string,
    body: any,
  ) => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown };
  onReconcileMediaOrders?: (
    body: any,
  ) => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown };
}

/**
 * Registers shared `/api/status`, `/api/connectors`, and `/__dwn-test/*`
 * route fixtures. Call before `mockBackgroundApi` so `/api/background/*` routes take precedence,
 * or pass `onRoute` to intercept custom endpoints first.
 */
export async function mockStandardApiRoutes(
  page: Page,
  records: Record<string, any[]>,
  options: {
    status?: Record<string, unknown>;
    connectors?: Record<string, unknown>;
    overview?: unknown | (() => unknown);
    pendingSync?: number;
    protocols?: any[];
    protocolRecords?: Record<string, any[]>;
    background?: MockBackgroundDefaults;
    requests?: Array<{ path: string; method: string; body: any; url?: string }>;
    onRoute?: (ctx: MockRouteContext) => Promise<boolean | void>;
    onUnmatched?: (ctx: MockRouteContext) => Promise<void>;
  } = {},
) {
  await page.route(
    url =>
      url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/') || url.pathname === '/v1/feedback',
    async route => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      const method = request.method();
      const body = request.postData() ? request.postDataJSON() : undefined;
      options.requests?.push({ path, method, body, url: request.url() });
      const json = (value: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      const ctx: MockRouteContext = { route, url, path, method, body, json };

      if (options.onRoute) {
        const handled = await options.onRoute(ctx);
        if (handled) return;
      }

      if (path === '/api/status') {
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
          mcpReady: true,
          ...options.status,
        });
      }
      if (path === '/api/connectors') {
        return json({
          connectors: [],
          ...options.connectors,
        });
      }
      if (path === '/api/account/overview' && options.overview !== undefined) {
        const value = typeof options.overview === 'function' ? options.overview() : options.overview;
        return value ? json(value) : json({ error: 'Not found' }, 404);
      }
      if (path === '/api/auth/logout' || path === '/__dwn-test/wallet/connect' || path === '/__dwn-test/wallet/renew') {
        return json({ ok: true });
      }
      if (options.background) {
        const bg = options.background;
        if (path === '/api/auth/session') {
          return json({
            authenticated: true,
            ownerDid: 'did:jwk:user',
            expiresAt: '2099-01-01T00:00:00.000Z',
            management: true,
          });
        }
        if (path === '/api/background/session') return json({ ready: true, modules: bg.modules ?? [] });
        if (path === '/api/background/access') return json({ ready: bg.accessReady ?? true });
        if (path === '/api/background/stream') {
          return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': keepalive\n\n' });
        }
        if (path === '/api/background/jobs' && method === 'GET') return json({ jobs: bg.jobs ?? [] });
        if (path === '/api/background/reviews' && method === 'GET') return json({ reviews: bg.reviews ?? [] });
        if (path === '/api/background/policies') return json({ policies: bg.policies ?? [] });
        if (path === '/api/background/receipts') return json({ receipts: bg.receipts ?? [] });
        if (path === '/api/background/apps') return json({ apps: bg.apps ?? [], suggestions: [] });
        if (path === '/api/background/events') return json({ events: [], cursor: 0 });
        if (path === '/api/background/briefings') return json({ briefings: [], unreadCount: 0 });
        if (path === '/api/background/memory/dream' || path === '/api/background/dream') {
          return json({
            schedule: null,
            config: { enabled: false },
            state: null,
            activeJob: null,
            journals: [],
            backgroundConnected: false,
            ...bg.dream,
          });
        }
        if (path === '/api/background/forget' && method === 'POST') {
          bg.onForget?.(body);
          return json({
            ok: true,
            forgottenCount: Array.isArray(body?.recordIds) ? body.recordIds.length : 0,
            forgottenJobIds: [],
          });
        }
        if (path === '/api/background/media-orders' && method === 'GET') {
          const orders = bg.mediaOrders ?? [];
          return json({ orders, activeCount: orders.length, externalMediaEnabled: true });
        }
        if (path === '/api/background/media-orders/reconcile' && method === 'POST') {
          if (bg.onReconcileMediaOrders) {
            const res = await bg.onReconcileMediaOrders(body);
            return json(res.body, res.status ?? 200);
          }
          const orders = bg.mediaOrders ?? [];
          return json({ orders, activeCount: orders.length, externalMediaEnabled: true });
        }
        const stopWaitingMatch = /^\/api\/background\/media-orders\/([^/]+)\/stop-waiting$/.exec(path);
        if (stopWaitingMatch && method === 'POST') {
          const purchaseId = decodeURIComponent(stopWaitingMatch[1]!);
          if (bg.onStopWaitingMediaOrder) {
            const res = await bg.onStopWaitingMediaOrder(purchaseId, body);
            return json(res.body, res.status ?? 200);
          }
          return json({
            purchaseId,
            outcome: 'already_reserved',
            billedMayApply: true,
            message: 'Stopped waiting in chat.',
          });
        }
        const mediaApprovalMatch = /^\/api\/background\/jobs\/([^/]+)\/media-approval$/.exec(path);
        if (mediaApprovalMatch && method === 'POST') {
          const jobId = decodeURIComponent(mediaApprovalMatch[1]!);
          if (bg.onMediaApproval) {
            const res = await bg.onMediaApproval(jobId, body);
            return json(res.body, res.status ?? 202);
          }
          const job = (bg.jobs ?? []).find(item => item.id === jobId);
          if (!job) return json({ error: 'Job not found.' }, 404);
          return json({ job, replayed: false }, 202);
        }
      }
      if (path === '/__dwn-test/sync') return json({ remaining: options.pendingSync ?? 0 });
      if (path === '/__dwn-test/conversations') return json({ conversations: records.conversation ?? [] });
      if (path === '/__dwn-test/memories') return json({ memories: records.memory ?? [] });
      if (path === '/__dwn-test/protocols') return json({ protocols: options.protocols ?? [] });
      if (options.protocols && path.startsWith('/__dwn-test/protocols/')) {
        const rest = path.slice('/__dwn-test/protocols/'.length);
        const isRecords = rest.endsWith('/records');
        const key = decodeURIComponent(isRecords ? rest.slice(0, -'/records'.length) : rest);
        const match = options.protocols.find(p => p.id === key || p.protocol === key);
        if (match) {
          if (isRecords) {
            return json({
              records: options.protocolRecords?.[match.id] ?? options.protocolRecords?.[match.protocol] ?? [],
            });
          }
          return json({ protocol: match });
        }
      }

      const convMatch = /^\/__dwn-test\/conversations\/([^/]+)$/.exec(path);
      if (convMatch) {
        const id = decodeURIComponent(convMatch[1]!);
        if (method === 'PATCH') {
          const conversation = (records.conversation ?? []).find(item => item.id === id);
          if (conversation) conversation.title = body.title;
          return json({ conversation });
        }
        if (method === 'DELETE') {
          records.conversation = (records.conversation ?? []).filter(item => item.id !== id);
          records.message = (records.message ?? []).filter(item => item.conversationId !== id);
          records.run = (records.run ?? []).filter(item => item.conversationId !== id);
          return json({ ok: true });
        }
      }

      const memMatch = /^\/__dwn-test\/memories\/([^/]+)$/.exec(path);
      if (memMatch) {
        const id = decodeURIComponent(memMatch[1]!);
        if (method === 'PATCH') {
          const memory = (records.memory ?? []).find(item => item.id === id);
          if (memory) memory.content = body.content;
          return json({ memory });
        }
        if (method === 'DELETE') {
          records.memory = (records.memory ?? []).filter(item => item.id !== id);
          return json({ ok: true });
        }
      }

      const history = /^\/__dwn-test\/conversations\/([^/]+)\/(messages|runs)$/.exec(path);
      if (history) {
        const convId = decodeURIComponent(history[1]!);
        const kind = history[2]!;
        const list = records[kind === 'messages' ? 'message' : 'run'] ?? [];
        return json({ [kind]: list.filter(item => item.conversationId === convId) });
      }

      const recordPath = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (recordPath) {
        const [, type, id] = recordPath;
        const collection = (records[type!] ??= []);
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const entry = { ...(body?.data ?? {}), id: `${type}-${collection.length + 1}` };
          collection.push(entry);
          return json({ record: entry }, 201);
        }
        if (method === 'PATCH') {
          const target = collection.find(item => item.id === id);
          if (!target) return json({ error: 'Unknown record type' }, 404);
          Object.assign(target, body?.changes ?? {});
          return json({ record: target });
        }
        if (method === 'DELETE' && id) {
          const idx = collection.findIndex(item => item.id === id);
          if (idx < 0) return json({ error: 'Unknown record type' }, 404);
          collection.splice(idx, 1);
          return json({ ok: true });
        }
      }

      if (options.onUnmatched) return options.onUnmatched(ctx);
      return json({ ok: true });
    },
  );
}

/**
 * Starts a local HTTP SSE server and routes `**\/api/background/stream` to it so Playwright tests
 * can push live `change` events (Playwright route mocks cannot keep a streaming response open).
 */
export async function createBackgroundSseServer(page: Page) {
  const clients = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await page.route('**/api/background/stream', route => route.continue({ url: `http://127.0.0.1:${port}/stream` }));
  return {
    clients,
    send: (payload: unknown) => {
      const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
      for (const res of clients) res.write(`event: change\ndata: ${serialized}\n\n`);
    },
    close: () => {
      for (const res of clients) res.end();
      server.close();
    },
  };
}

/** The browser submits record references and observes durable cloud results. */
export async function mockBackgroundApi(
  page: Page,
  records: Record<string, any[]>,
  options: {
    answer?: string | ((text: string, n: number) => string);
    sources?: unknown;
    error?: string | ((text: string, n: number) => string | undefined);
    actions?: any[];
    requests?: Array<{ path: string; method: string; body: any }>;
    attachments?: (refs: any[], text: string) => any[];
    assistantAttachments?: any[] | ((text: string, n: number) => any[]);
    holdJob?: boolean;
    steps?: Array<{ id: string; label: string; status: 'running' | 'completed' | 'failed' }>;
    mediaOrders?: any[];
    onMediaApproval?: (
      jobId: string,
      body: any,
    ) => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown };
    onStopWaitingMediaOrder?: (
      purchaseId: string,
      body: any,
    ) => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown };
    onReconcileMediaOrders?: (
      body: any,
    ) => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown };
  } = {},
) {
  const jobs: any[] = [];
  await page.route(
    url => url.pathname.startsWith('/api/background/'),
    async route => {
      const request = route.request(),
        path = new URL(request.url()).pathname,
        method = request.method(),
        body = request.postDataJSON();
      options.requests?.push({ path, method, body });
      const json = (value: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (path.endsWith('/session')) return json({ ready: true, modules: [] });
      if (path.endsWith('/access')) return json({ ready: true });
      if (path.endsWith('/machine/status'))
        return json({ machine: { machineId: 'test-machine', state: 'awake', enclavePublicKeyJwk: { kty: 'EC' } } });
      if (path.endsWith('/machine/wake'))
        return json({ machine: { machineId: 'test-machine', state: 'awake', enclavePublicKeyJwk: { kty: 'EC' } } });
      if (path.endsWith('/forget') && method === 'POST')
        return json({ ok: true, forgottenCount: 0, forgottenJobIds: [] });
      if (path.endsWith('/reviews')) return json({ reviews: [] });
      if (path.endsWith('/receipts')) return json({ receipts: [] });
      if (path.endsWith('/policies')) return json({ policies: [] });
      if (path.endsWith('/apps')) return json({ apps: [] });
      if (path === '/api/background/media-orders' && method === 'GET') {
        const orders = options.mediaOrders ?? [];
        return json({ orders, activeCount: orders.length, externalMediaEnabled: true });
      }
      if (path === '/api/background/media-orders/reconcile' && method === 'POST') {
        if (options.onReconcileMediaOrders) {
          const res = await options.onReconcileMediaOrders(body);
          return json(res.body, res.status ?? 200);
        }
        const orders = options.mediaOrders ?? [];
        return json({ orders, activeCount: orders.length, externalMediaEnabled: true });
      }
      const stopWaitingMatch = /^\/api\/background\/media-orders\/([^/]+)\/stop-waiting$/.exec(path);
      if (stopWaitingMatch && method === 'POST') {
        const purchaseId = decodeURIComponent(stopWaitingMatch[1]!);
        if (options.onStopWaitingMediaOrder) {
          const res = await options.onStopWaitingMediaOrder(purchaseId, body);
          return json(res.body, res.status ?? 200);
        }
        return json({
          purchaseId,
          outcome: 'already_reserved',
          billedMayApply: true,
          message: 'Stopped waiting in chat.',
        });
      }
      const mediaApprovalMatch = /^\/api\/background\/jobs\/([^/]+)\/media-approval$/.exec(path);
      if (mediaApprovalMatch && method === 'POST') {
        const jobId = decodeURIComponent(mediaApprovalMatch[1]!);
        if (options.onMediaApproval) {
          const res = await options.onMediaApproval(jobId, body);
          return json(res.body, res.status ?? 202);
        }
        const target = jobs.find(job => job.id === jobId);
        if (!target) return json({ error: 'Job not found.' }, 404);
        return json({ job: target, replayed: false }, 202);
      }
      if (path.endsWith('/jobs') && method === 'GET') return json({ jobs });
      if (path.endsWith('/jobs') && method === 'POST') {
        const id = `job-${jobs.length + 1}`,
          date = new Date().toISOString();
        const input = body.input;
        let conversation = records.conversation.find(row => row.id === input.conversationId);
        if (!conversation) {
          conversation = {
            id: `conversation-${records.conversation.length + 1}`,
            logicalId: input.conversationKey,
            title: input.text || input.attachments?.[0]?.filename || 'Conversation',
            createdAt: date,
            updatedAt: date,
          };
          records.conversation.push(conversation);
        }
        const refs = sanitizeAttachmentRefs(input.attachments).map(({ pendingSync: _pending, ...ref }) => ref);
        const userMessage = {
          id: `message-${records.message.length + 1}`,
          logicalId: `${id}-user`,
          conversationId: conversation.id,
          role: 'user',
          content: input.text,
          createdAt: date,
          ...(refs.length ? { attachments: options.attachments?.(refs, input.text) ?? refs } : {}),
        };
        records.message.push(userMessage);
        const sources = sanitizeWebSources(options.sources);
        const errMessage = typeof options.error === 'function' ? options.error(input.text, jobs.length) : options.error;
        const run = {
          id: `run-${jobs.length + 1}`,
          conversationId: conversation.id,
          userMessageId: userMessage.id,
          status: errMessage ? 'failed' : 'completed',
          model: 'test/provider-model',
          durationMs: 1250,
          createdAt: date,
          reasoningDetails: [{ text: 'A short provider reasoning trace.' }],
          sources,
          toolRuns: sources.length ? [{ id: 'search-1', name: 'web_search', status: 'completed', arguments: {} }] : [],
          usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140, cost: 0.0002 },
        };
        const replyAttachments = sanitizeAssistantAttachmentRefs(
          typeof options.assistantAttachments === 'function'
            ? options.assistantAttachments(input.text, jobs.length)
            : options.assistantAttachments,
        );
        const assistantMessage = {
          id: `message-${records.message.length + 1}`,
          logicalId: `${id}-assistant`,
          conversationId: conversation.id,
          role: 'assistant',
          content:
            typeof options.answer === 'function'
              ? (options.answer as any)(input.text, jobs.length)
              : (options.answer ??
                'Let’s make a **clear plan**.\n\n1. Start with your goal.\n2. Choose one next step.'),
          createdAt: date,
          sources,
          ...(replyAttachments.length ? { attachments: replyAttachments } : {}),
          ...(options.actions ? { actions: options.actions } : {}),
        };
        if (options.holdJob) {
          const job = makeJob({
            id,
            kind: body.kind,
            status: 'running',
            stage: 'answering',
            createdAt: date,
            updatedAt: date,
            nextAttemptAt: date,
            progress: {
              conversation,
              userMessage,
              activity: 'Searching the web',
              steps: options.steps ?? [{ id: 'search-1', label: 'Searching the web', status: 'running' }],
            },
          });
          jobs.unshift(job);
          return json({ job }, 202);
        }
        records.run.push(run);
        if (!errMessage) records.message.push(assistantMessage);
        const job = makeJob({
          id,
          kind: body.kind,
          status: errMessage ? 'failed' : 'succeeded',
          createdAt: date,
          updatedAt: date,
          nextAttemptAt: date,
          progress: { conversation, userMessage },
          ...(errMessage
            ? { error: { code: 'EXECUTION_FAILED', message: errMessage } }
            : { result: { conversation, userMessage, assistantMessage, run } }),
        });
        jobs.unshift(job);
        return json({ job }, 202);
      }
      const cancelMatch = /\/jobs\/([^/]+)\/cancel$/.exec(path);
      if (cancelMatch && method === 'POST') {
        const target = jobs.find(job => job.id === cancelMatch[1]);
        if (!target) return json({ error: 'Job not found.' }, 404);
        target.status = 'cancelled';
        target.stage = 'cancelled';
        return json({ job: target });
      }
      if (path.includes('/jobs/')) return json({ job: jobs.find(job => path.endsWith(job.id)) });
      return json({ error: 'Not available in this fixture.' }, 404);
    },
  );
  return jobs;
}
