import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page, Route } from '@playwright/test';
import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import { sanitizeWebSources } from '@briand/shared/web-sources';

export interface MockRouteContext {
  route: Route;
  url: URL;
  path: string;
  method: string;
  body: any;
  json: (value: unknown, status?: number) => Promise<void>;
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
    requests?: Array<{ path: string; method: string; body: any; url?: string }>;
    onRoute?: (ctx: MockRouteContext) => Promise<boolean | void>;
    onUnmatched?: (ctx: MockRouteContext) => Promise<void>;
  } = {},
) {
  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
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
          ...options.status,
        });
      }
      if (path === '/api/connectors') {
        return json({
          connectors: [],
          ...options.connectors,
        });
      }
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      if (path === '/__dwn-test/conversations') return json({ conversations: records.conversation ?? [] });
      if (path === '/__dwn-test/memories') return json({ memories: records.memory ?? [] });
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });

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

/** Stubs `src/enclave-client.ts` with a pinned test enclave key so browser sessions seal cleanly. */
export async function mockEnclaveClientModule(page: Page) {
  await page.route('**/src/enclave-client.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: "const machine={machineId:'test-machine',enclavePublicKeyJwk:{kty:'EC'}};export const getMachineStatus=async()=>({machine});export const wakeMachine=async()=>({machine});export const verifyAndPinMachineEnclave=async()=>({kty:'EC'});export const browserEnclave={getMachineStatus,wakeMachine,verifyAndPinMachineEnclave};",
    }),
  );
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
      if (path.endsWith('/machine/status')) return json({ machine: { machineId: 'test-machine', state: 'awake' } });
      if (path.endsWith('/machine/wake')) return json({ machine: { machineId: 'test-machine', state: 'awake' } });
      if (path.endsWith('/forget') && method === 'POST')
        return json({ ok: true, forgottenCount: 0, forgottenJobIds: [] });
      if (path.endsWith('/reviews')) return json({ reviews: [] });
      if (path.endsWith('/receipts')) return json({ receipts: [] });
      if (path.endsWith('/policies')) return json({ policies: [] });
      if (path.endsWith('/apps')) return json({ apps: [] });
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
        const replyAttachments = sanitizeAttachmentRefs(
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
          const job = {
            id,
            kind: body.kind,
            title: 'Continue conversation',
            status: 'running',
            stage: 'answering',
            attempts: 1,
            maxAttempts: 3,
            createdAt: date,
            updatedAt: date,
            nextAttemptAt: date,
            progress: {
              conversation,
              userMessage,
              activity: 'Searching the web',
              steps: options.steps ?? [{ id: 'search-1', label: 'Searching the web', status: 'running' }],
            },
          };
          jobs.unshift(job);
          return json({ job }, 202);
        }
        records.run.push(run);
        if (!errMessage) records.message.push(assistantMessage);
        const job = {
          id,
          kind: body.kind,
          title: 'Continue conversation',
          status: errMessage ? 'failed' : 'succeeded',
          stage: errMessage ? 'failed' : 'completed',
          attempts: 1,
          maxAttempts: 3,
          createdAt: date,
          updatedAt: date,
          nextAttemptAt: date,
          progress: { conversation, userMessage },
          ...(errMessage
            ? { error: { code: 'EXECUTION_FAILED', message: errMessage } }
            : { result: { conversation, userMessage, assistantMessage, run } }),
        };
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
