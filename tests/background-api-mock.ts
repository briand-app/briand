import type { Page } from '@playwright/test';
import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import { sanitizeWebSources } from '@briand/shared/web-sources';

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
      if (path.endsWith('/reviews')) return json({ reviews: [] });
      if (path.endsWith('/receipts')) return json({ receipts: [] });
      if (path.endsWith('/policies')) return json({ policies: [] });
      if (path.endsWith('/apps')) return json({ apps: [], suggestions: [] });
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
