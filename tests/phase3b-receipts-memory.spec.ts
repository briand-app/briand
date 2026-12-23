import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockStandardApiRoutes } from './background-api-mock';

const TASKS_URI = 'https://enbox.id/modules/tasks/v1';

async function setupPhase3bMock(page: Page, options: { connected: boolean }) {
  await mockBrowserData(page, { connected: options.connected, bitemporal: true });

  let undone = false;
  let undoSubmittedKey: string | undefined;
  let undoSubmittedCount = 0;

  // Seed 35 receipts in the list endpoint while keeping op-old-45 outside the latest 30!
  const recentReceipts = Array.from({ length: 35 }, (_, i) => ({
    id: `rec-id-${i}`,
    operationId: `op-recent-${i}`,
    operation: 'create',
    module: TASKS_URI,
    path: 'task',
    recordId: `task-recent-${i}`,
    after: { title: `Recent task ${i}`, state: 'todo' },
    evidence: { source: 'mcp', sourceId: `src-${i}`, excerpt: '' },
    createdAt: new Date(Date.UTC(2026, 11, 18, 10, 0, i)).toISOString(),
  }));

  const memories = [
    {
      id: 'mem-pred-1',
      content: 'User prefers medium roast espresso.',
      category: 'preference',
      kind: 'preference',
      slotKey: 'coffee-roast',
      status: 'confirmed',
      originClass: 'user',
      updatedAt: '2026-12-18T11:00:00.000Z',
    },
    {
      id: 'mem-prop-stale',
      content: 'User prefers light roast espresso.',
      category: 'preference',
      kind: 'preference',
      slotKey: 'coffee-roast',
      status: 'unreviewed',
      originClass: 'agent',
      supersedesId: 'mem-pred-1',
      reviewedPredecessorVersion: 'stale-fingerprint-from-before-dream-merge',
      updatedAt: '2026-12-18T11:05:00.000Z',
    },
  ];

  await mockStandardApiRoutes(
    page,
    { conversation: [], message: [], memory: memories, run: [], trace: [], feedback: [], purge: [] },
    {
      connectors: { unreviewedProposals: [] },
      onRoute: async ({ route, path, method, body, json }) => {
        if (path === '/api/auth/session') {
          await json({
            authenticated: true,
            ownerDid: 'did:jwk:user',
            expiresAt: '2027-01-01T00:00:00.000Z',
            management: true,
          });
          return true;
        }
        if (path === '/api/background/session') {
          await json({ ready: true, modules: [TASKS_URI] });
          return true;
        }
        if (path === '/api/background/stream') {
          await route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': keepalive\n\n' });
          return true;
        }
        if (path === '/api/background/jobs' && method === 'GET') {
          await json({ jobs: [] });
          return true;
        }
        if (path === '/api/background/jobs' && method === 'POST') {
          const payload = body as {
            kind?: string;
            input?: { operationId?: string };
            requestId?: string;
            idempotencyKey?: string;
          };
          if (payload.kind === 'capture.undo' && payload.input?.operationId === 'op-old-45') {
            undoSubmittedKey = payload.requestId ?? payload.idempotencyKey;
            undoSubmittedCount += 1;
            undone = true;
            await json({
              job: {
                id: 'job-undo-45',
                kind: 'capture.undo',
                title: 'Undo captured save',
                status: 'succeeded',
                stage: 'completed',
                attempts: 1,
                maxAttempts: 3,
                createdAt: '2026-12-18T12:00:00.000Z',
                updatedAt: '2026-12-18T12:00:01.000Z',
                nextAttemptAt: '2026-12-18T12:00:00.000Z',
              },
            });
            return true;
          }
          await json({
            job: {
              id: 'job-generic',
              kind: payload.kind ?? 'capture.undo',
              title: 'Job',
              status: 'succeeded',
              stage: 'completed',
              attempts: 1,
              maxAttempts: 3,
              createdAt: '2026-12-18T12:00:00.000Z',
              updatedAt: '2026-12-18T12:00:00.000Z',
              nextAttemptAt: '2026-12-18T12:00:00.000Z',
            },
          });
          return true;
        }
        if (path === '/api/background/reviews') {
          await json({ reviews: [] });
          return true;
        }
        if (path === '/api/background/policies') {
          await json({ policies: [] });
          return true;
        }
        if (path === '/api/background/receipts') {
          await json({ receipts: recentReceipts });
          return true;
        }
        if (path === '/api/background/receipts/op-old-45') {
          await json({
            receipt: {
              id: 'receipt-old-45',
              operationId: 'op-old-45',
              operation: 'update',
              module: TASKS_URI,
              path: 'task',
              recordId: 'task-45',
              before: { title: 'Renew passport', state: 'todo' },
              after: { title: 'Renew passport', state: 'done' },
              evidence: { source: 'mcp', sourceId: 'src-45', excerpt: '' },
              createdAt: '2026-11-01T09:00:00.000Z',
              ...(undone ? { undoneAt: '2026-12-18T12:00:01.000Z' } : {}),
            },
            live: {
              existsNow: true,
              currentData: undone
                ? { title: 'Renew passport', state: 'todo' }
                : { title: 'Renew passport', state: 'done' },
              changedSinceSave: false,
              canUndo: !undone,
            },
          });
          return true;
        }
        if (path === '/api/background/receipts/op-changed') {
          await json({
            receipt: {
              id: 'receipt-changed',
              operationId: 'op-changed',
              operation: 'update',
              module: TASKS_URI,
              path: 'task',
              recordId: 'task-changed',
              before: { title: 'Submit taxes', state: 'todo' },
              after: { title: 'Submit taxes', state: 'in_progress' },
              evidence: { source: 'mcp', sourceId: 'src-ch', excerpt: '' },
              createdAt: '2026-12-10T09:00:00.000Z',
            },
            live: {
              existsNow: true,
              currentData: { title: 'Submit taxes', state: 'done' },
              changedSinceSave: true,
              canUndo: false,
              reason: 'This record was edited after this save, so undoing would overwrite later changes.',
            },
          });
          return true;
        }
        if (path.startsWith('/api/background/receipts/')) {
          await json({ error: 'Receipt not found.' }, 404);
          return true;
        }
        if (path === '/api/background/memory/dream') {
          await json({
            schedule: null,
            config: { enabled: false },
            state: null,
            activeJob: null,
            journals: [],
            backgroundConnected: false,
          });
          return true;
        }
        if (path === '/api/background/access') {
          await json({ ready: true });
          return true;
        }
        if (path === '/__dwn-test/wallet/connect') {
          await json({ ok: true });
          return true;
        }
        return false;
      },
    },
  );

  return {
    getUndoState: () => ({ undone, undoSubmittedKey, undoSubmittedCount }),
  };
}

test('Plan 14: old receipt (>30) opens directly after sign-in, shows live comparison, confirms undo, and refreshes', async ({
  page,
}) => {
  const state = await setupPhase3bMock(page, { connected: false });

  await page.goto('/?view=activity&receipt=op-old-45');
  await expect(page.getByText('Connect the wallet used for this save.')).toBeVisible();
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();

  await expect(page.getByTestId('receipt-detail')).toBeVisible();
  await expect(page.getByTestId('receipt-comparison')).toContainText('Renew passport');
  await expect(page.getByTestId('receipt-comparison')).toContainText('todo');
  await expect(page.getByTestId('receipt-comparison')).toContainText('done');
  await expect(page.getByTestId('receipt-detail')).toContainText(
    'Linked files stored in your Files collection remain separate objects',
  );

  await page.getByTestId('receipt-undo-button').click();
  await expect(page.getByTestId('receipt-detail')).toContainText('Undone');
  await expect(page.getByTestId('receipt-undo-button')).toBeHidden();

  const s = state.getUndoState();
  expect(s.undone).toBe(true);
  expect(s.undoSubmittedKey).toBe('undo:op-old-45');
  expect(s.undoSubmittedCount).toBe(1);
});

test('Plan 14: receipt changed since save blocks undo and unknown/wrong-account receipt prevents disclosure', async ({
  page,
}) => {
  await setupPhase3bMock(page, { connected: true });

  await page.goto('/?view=activity&receipt=op-changed');
  await expect(page.getByTestId('receipt-changed-warning')).toBeVisible();
  await expect(page.getByTestId('receipt-undo-button')).toHaveCount(0);

  await page.goto('/?view=activity&receipt=op-other-account');
  await expect(page.getByTestId('receipt-unavailable')).toBeVisible();
  await expect(page.getByTestId('receipt-detail')).toHaveCount(0);
});

test('Plan 16: stale memory correction conflict keeps proposal pending and reports error inline', async ({ page }) => {
  await setupPhase3bMock(page, { connected: true });

  await page.goto('/?view=memory');
  const staleCard = page.locator('[data-memory-id="mem-prop-stale"]');
  await expect(staleCard).toBeVisible();
  await expect(staleCard).toContainText('Needs quick check');

  await staleCard.getByRole('button', { name: 'Confirm' }).click();

  await expect(page.getByTestId('memory-confirm-error')).toBeVisible();
  await expect(page.getByTestId('memory-confirm-error')).toContainText(/changed since it was proposed/i);
  await expect(staleCard).toContainText('Needs quick check');
});
