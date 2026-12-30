import { test, expect, type Page } from '@playwright/test';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { expectNoHorizontalOverflow, makeJob, seedConversation } from './background-api-mock';
import { mockWorkspace, tasks, EVENTS_PROTOCOL_URI } from './workspace-mock';

const task = { id: 'charger', data: { title: 'Pack a charger', state: 'todo', dueOn: '2026-06-14' } };
const visit = { id: 'visit', data: { title: 'Visit the gallery', startsAt: '2026-06-15T18:00:00Z' } };
const isProtocolRecordsUrl = (url: URL) =>
  url.pathname.startsWith('/__dwn-test/protocols/') && url.pathname.endsWith('/records');
const protocolFromRecordsUrl = (url: URL) =>
  decodeURIComponent(url.pathname.slice('/__dwn-test/protocols/'.length, -'/records'.length));
const openSettings = (page: Page) => page.getByRole('button', { name: 'Customize home' }).click();
const save = (page: Page) => page.getByRole('button', { name: 'Save changes' }).click();

test.use({ timezoneId: 'America/Los_Angeles', locale: 'en-US' });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-06-15T15:00:00Z'));
});

test('a new wallet has useful starters and only asks to read one collection on explicit request', async ({ page }) => {
  const mock = await mockWorkspace(page, { granted: [] });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Save a watchlist' })).toBeVisible();
  await openSettings(page);
  const allow = page.getByRole('button', { name: 'Allow read access to Tasks and deadlines' });
  await expect(allow).toBeVisible();
  const reads = () =>
    mock.requests.filter(r =>
      [
        '/api/background/records',
        '/api/background/apps',
        '/api/background/access',
        '/__dwn-test/wallet/connect',
      ].includes(r.path),
    );
  expect(reads()).toEqual([]);
  await allow.click();
  await expect
    .poll(() => reads().find(r => r.path.endsWith('/wallet/connect'))?.body)
    .toEqual({ modules: [tasks.protocol], access: 'read' });
  await expect(allow).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Allow read access to Calendar events' })).toBeVisible();
  await save(page);
  expect(mock.jobs).toHaveLength(0);
  await expectNoHorizontalOverflow(page);
});

test('only saved upcoming entries appear, with local dates, overdue tasks and editable briefing drafts', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, { granted: [tasks.protocol, EVENTS_PROTOCOL_URI] });
  const reads = new Set<string>();
  await page.route(isProtocolRecordsUrl, route => {
    const url = new URL(route.request().url());
    const query = url.searchParams;
    reads.add(protocolFromRecordsUrl(url));
    const records =
      query.get('path') === 'task'
        ? [
            task,
            { id: 'now', data: { title: 'Leave a note', state: 'in-progress', dueOn: '2026-06-15' } },
            { id: 'done', data: { ...task.data, state: 'done', title: 'Completed task' } },
            { id: 'later', data: { ...task.data, dueOn: '2026-07-14', title: 'Future task' } },
          ]
        : [
            visit,
            { id: 'past', data: { title: 'Past event', startsAt: '2026-06-15T08:00:00Z' } },
            { id: 'cancelled', data: { ...visit.data, state: 'cancelled', title: 'Cancelled event' } },
            { id: 'allday', data: { title: 'Day off', startsOn: '2026-06-16' } },
          ];
    return route.fulfill({ json: { records } });
  });
  await page.goto('/');
  const agenda = page.getByRole('region', { name: 'Your week' });
  await agenda.getByRole('button', { name: 'Show all (4)' }).click();
  const rows = agenda.locator('.home-row');
  await expect(rows).toHaveText([
    /Leave a noteToday/,
    /Visit the gallery11:00 AM/,
    /Pack a chargerOverdue/,
    /Day offTomorrow/,
  ]);
  expect(reads).toEqual(new Set([tasks.protocol, EVENTS_PROTOCOL_URI]));
  await expectNoHorizontalOverflow(page);
  const input = page.getByRole('textbox', { name: 'Message Briand' });
  await agenda.getByRole('button', { name: 'Brief me' }).click();
  await expect(input).toHaveValue(/using only my calendar events and saved tasks/);
  await expect(input).toBeFocused();
  await input.fill('');
  await agenda.getByRole('button', { name: 'Set up daily briefing' }).click();
  await expect(input).toHaveValue(/Set up a daily briefing/);
  expect(mock.jobs).toHaveLength(0);
  expect(mock.requests.some(r => r.path.endsWith('/wallet/connect'))).toBe(false);
  await input.fill('');
  await agenda.getByRole('button', { name: /Pack a charger/ }).click();
  await expect(page).toHaveURL(/view=data.*record=charger.*path=task/);
});

test('loss of access clears the preview without requesting access or reading the collection again', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, { granted: [tasks.protocol] });
  let granted = true,
    reads = 0;
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: granted } }));
  await page.route(isProtocolRecordsUrl, route => {
    reads++;
    return route.fulfill({ json: { records: [task] } });
  });
  await page.goto('/');
  await expect(page.getByText('Pack a charger')).toBeVisible();
  const before = reads;
  granted = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Pack a charger')).toHaveCount(0);
  await openSettings(page);
  await expect(page.getByRole('button', { name: 'Allow read access to Tasks and deadlines' })).toBeVisible();
  expect(reads).toBe(before);
  expect(mock.requests.some(r => r.path.endsWith('/wallet/connect'))).toBe(false);
});

test('pending reviews show only a count, and minimal home stays private on return', async ({ page }) => {
  const mock = await mockWorkspace(page, { granted: [tasks.protocol, APPS_PROTOCOL_URI] });
  mock.jobs.push(makeJob({ id: 'pending', kind: 'assistant.turn', status: 'waiting_review', title: 'Secret item' }));
  seedConversation(mock.records, { id: 'trip', title: 'Packing list' }, [
    { id: 'q', role: 'user', content: 'What do I need?' },
  ]);
  let reads = 0;
  await page.route(isProtocolRecordsUrl, route => {
    reads++;
    return route.fulfill({ json: { records: [task] } });
  });
  await page.goto('/');
  const home = page.locator('.chat-home');
  await expect(home.getByText('Pack a charger')).toBeVisible();
  await expect(home.getByText('1 item needs your review')).toBeVisible();
  await expect(home).not.toContainText('Secret item');
  await expect(home.getByRole('button', { name: 'Open My watchlist' })).toBeVisible();
  await expect(home.getByRole('button', { name: 'Resume Packing list' })).toBeVisible();
  await openSettings(page);
  await page.getByLabel(/Minimal home/).check();
  await save(page);
  await expect(home.locator('.home-card,.home-inbox')).toHaveCount(0);
  const before = reads;
  await page.getByRole('button', { name: 'Search chats and memories' }).click();
  await page.getByRole('searchbox', { name: 'Search', exact: true }).fill('Packing list');
  await page.locator('.search-results button').first().click();
  await expect(page.locator('.message-user')).toContainText('What do I need?');
  await page.getByRole('button', { name: 'New chat', exact: true }).filter({ visible: true }).first().click();
  await openSettings(page);
  await expect(page.getByLabel(/Minimal home/)).toBeChecked();
  expect(reads).toBe(before);
});

test('a refresh after a recurring deadline keeps it overdue, and all-day events include the last day', async ({
  page,
}) => {
  await mockWorkspace(page, { granted: [tasks.protocol, EVENTS_PROTOCOL_URI] });
  await page.route(isProtocolRecordsUrl, route => {
    const records =
      new URL(route.request().url()).searchParams.get('path') === 'task'
        ? ['todo', 'done', 'cancelled'].map(state => ({
            id: state,
            data: {
              title: 'Recurring ' + state,
              state,
              dueAt: '2026-06-15T14:59:00Z',
              recurrence: { frequency: 'daily', count: 1 },
            },
          }))
        : [
            { id: 'trip', data: { title: 'Last day', startsOn: '2026-06-14', endsOn: '2026-06-15' } },
            { id: 'one', data: { title: 'One day', startsOn: '2026-06-15', endsOn: '2026-06-15' } },
          ];
    return route.fulfill({ json: { records } });
  });
  await page.goto('/');
  const agenda = page.getByRole('region', { name: 'Your week' });
  await expect(agenda.getByRole('button', { name: /Recurring todo.*Overdue/ })).toBeVisible();
  await expect(agenda.getByText('Last day')).toBeVisible();
  await expect(agenda.getByText('One day')).toBeVisible();
  await expect(agenda.getByText(/Recurring done|Recurring cancelled/)).toHaveCount(0);
});
