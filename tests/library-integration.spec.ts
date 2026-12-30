import { test, expect, type Page } from '@playwright/test';
import { mockWorkspace } from './workspace-mock';
import { makeProtocolFixture, expectNoHorizontalOverflow } from './background-api-mock';

async function workspace(page: Page, id: string) {
  const protocol = makeProtocolFixture(id, { authorized: false, writable: false });
  const mock = await mockWorkspace(page, { granted: [protocol.protocol] });
  await page.route('**/__dwn-test/protocols', r => r.fulfill({ json: { protocols: [protocol] } }));
  await page.route(
    url => url.pathname.startsWith('/__dwn-test/protocols/') && !url.pathname.endsWith('/records'),
    r => r.fulfill({ json: { protocol } }),
  );
  return mock;
}

const isProtocolRecordsUrl = (url: URL) =>
  url.pathname.startsWith('/__dwn-test/protocols/') && url.pathname.endsWith('/records');

test('Library follows workspace continuation tokens, totals every page and drops revoked data on focus', async ({
  page,
}) => {
  const mock = await workspace(page, 'expenses');
  let revoked = false;
  const pages: string[] = [];
  await page.route(isProtocolRecordsUrl, r => {
    if (revoked) return r.fulfill({ status: 403, json: { error: 'Permission revoked' } });
    const token = new URL(r.request().url()).searchParams.get('cursor');
    pages.push(token ?? 'first');
    const rows = Array.from({ length: token ? 1 : 100 }, (_, i) => ({
      id: token ? 'last' : 'row' + i,
      data: {
        description: token ? 'Final expense' : 'Meal ' + i,
        amount: { currency: 'EUR', amount: '1.00' },
        spentOn: '2026-06-12',
      },
    }));
    return r.fulfill({ json: { records: rows, ...(!token ? { nextCursor: 'opaque' } : {}) } });
  });
  await page.goto('/?view=data&module=expenses');
  await expect(page.getByText('EUR 101.00')).toBeVisible();
  expect(pages).toContain('opaque');
  await page.getByRole('searchbox', { name: 'Search Expenses items' }).fill('Final');
  await expect(page.getByText('Final expense')).toBeVisible();
  await expect(page.getByText('EUR 1.00')).toBeVisible();
  revoked = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Final expense')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Allow reading' })).toBeVisible();
  expect(mock.requests.some(r => r.path.endsWith('/wallet/connect'))).toBe(false);
});

test('an edited task persists across reload and a second device can reopen it', async ({ page, context }) => {
  let task = {
    id: 'one',
    dataCid: 'v1',
    data: { title: 'Pack a bag', state: 'todo', priority: 'normal', dueOn: '2026-07-15' },
  };
  async function device(p: Page) {
    await workspace(p, 'tasks');
    await p.route(isProtocolRecordsUrl, r =>
      r.fulfill({ json: { records: new URL(r.request().url()).searchParams.get('path') === 'task' ? [task] : [] } }),
    );
    await p.route('**/api/background/library/task', r => {
      const body = r.request().postDataJSON();
      expect(body.recordId).toBe(task.id);
      expect(body.expectedDataCid).toBe(task.dataCid);
      task = { ...task, dataCid: crypto.randomUUID(), data: { ...task.data, ...body.changes } };
      return r.fulfill({ json: { saved: true } });
    });
    await p.goto('/?view=data&module=tasks');
    await p.locator('.record-card-head').first().click();
  }
  await device(page);
  await page.getByRole('button', { name: 'Edit task' }).click();
  await page.getByRole('textbox', { name: 'Task', exact: true }).fill('Pack for Lisbon');
  await page.getByRole('combobox', { name: 'Priority', exact: true }).selectOption('high');
  await expectNoHorizontalOverflow(page);
  await page.getByRole('button', { name: 'Save task' }).click();
  await expect(page.getByText('Pack for Lisbon', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Mark complete' }).click();
  await expect(page.getByRole('button', { name: 'Reopen task' })).toBeVisible();
  await page.reload();
  await page.getByText('Pack for Lisbon', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reopen task' })).toBeVisible();
  const other = await context.newPage();
  await device(other);
  await other.getByRole('button', { name: 'Reopen task' }).click();
  await expect(other.getByRole('button', { name: 'Mark complete' })).toBeVisible();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('button', { name: 'Mark complete' })).toBeVisible();
  expect(task.data).toMatchObject({ priority: 'high', dueOn: '2026-07-15', state: 'todo' });
});

test('a notebook page opens its Markdown body and protects an edit from another writer', async ({ page }) => {
  await workspace(page, 'notebook');
  let text = '# Lisbon\n\nTake the **train**.';
  await page.route(isProtocolRecordsUrl, r => {
    const path = new URL(r.request().url()).searchParams.get('path');
    const row =
      path === 'notebook'
        ? { id: 'abc', contextId: 'abc', data: { name: 'Travel' } }
        : { id: 'page', contextId: 'abc/page', data: { title: 'Trip notes' } };
    return r.fulfill({ json: { records: [row] } });
  });
  let saves = 0;
  await page.route('**/api/background/library/notebook*', r => {
    if (r.request().method() === 'PUT') {
      const body = r.request().postDataJSON();
      expect(body.page).toBe('abc/page');
      expect(body.expectedTextHash).toHaveLength(64);
      saves++;
      text = body.text;
      return r.fulfill({ json: { saved: true } });
    }
    return r.fulfill({ json: { text } });
  });
  await page.goto('/?view=data&module=notebook');
  await page.getByText('Travel', { exact: true }).click();
  await page.getByText('Trip notes', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Lisbon' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit page' }).click();
  await page.getByLabel('Page text').fill('First edit');
  await page.getByRole('button', { name: 'Save page' }).click();
  await expect(page.getByText('First edit')).toBeVisible();
  await page.getByRole('button', { name: 'Edit page' }).click();
  await page.getByLabel('Page text').fill('Unsent edit');
  text = 'Different edit';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText(/page changed elsewhere/)).toBeVisible();
  await expect(page.getByLabel('Page text')).toHaveValue('Unsent edit');
  await expect(page.getByRole('button', { name: 'Save page' })).toBeDisabled();
  await expectNoHorizontalOverflow(page);
  expect(saves).toBe(1);
});

test('recurring events respect cancelled and rescheduled dates on home and in Library', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-06-15T08:00:00Z'));
  await workspace(page, 'events');
  await page.route(isProtocolRecordsUrl, r => {
    const path = new URL(r.request().url()).searchParams.get('path');
    const records =
      path === 'event'
        ? [
            {
              id: 'run',
              contextId: 'run',
              data: { title: 'Morning run', startsOn: '2026-06-14', recurrence: { frequency: 'daily', count: 4 } },
            },
          ]
        : path === 'event/exception'
          ? [
              { id: 'cancelled', data: { originalDate: '2026-06-15', cancelled: true } },
              { id: 'moved', data: { originalDate: '2026-06-16', newStartsOn: '2026-06-18', location: 'Park' } },
            ]
          : [];
    return r.fulfill({ json: { records } });
  });
  await page.goto('/');
  const runs = page.getByRole('button', { name: /Morning run/ });
  await expect(runs).toHaveCount(2);
  await runs.first().click();
  await expect(page.locator('.series-dates time')).toHaveCount(2);
  await expect(page.locator('.series-dates')).toContainText('Park');
  await expectNoHorizontalOverflow(page);
});

test('a focus burst refreshes once and a temporary failure keeps the task draft mounted', async ({ page }) => {
  await workspace(page, 'tasks');
  let reads = 0;
  await page.route(isProtocolRecordsUrl, r => {
    if (new URL(r.request().url()).searchParams.get('path') !== 'task') return r.fulfill({ json: { records: [] } });
    reads++;
    if (reads === 2) return r.fulfill({ status: 503, json: { error: 'Try again later.' } });
    return r.fulfill({
      json: { records: [{ id: 't', dataCid: 'v1', data: { title: 'Plan dinner', state: 'todo' } }] },
    });
  });
  await page.goto('/?view=data&module=tasks');
  await page.getByText('Plan dinner', { exact: true }).click();
  await page.getByRole('button', { name: 'Edit task' }).click();
  const title = page.getByRole('textbox', { name: 'Task', exact: true });
  await title.fill('Keep my unsaved edits');
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
  });
  await expect(page.getByText(/Showing the last loaded items/)).toBeVisible();
  expect(reads).toBe(2);
  await expect(title).toHaveValue('Keep my unsaved edits');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText(/Showing the last loaded items/)).toHaveCount(0);
  await expect(title).toHaveValue('Keep my unsaved edits');
});

test('the notebook can copy a table and retain draft text across a parent rate limit', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await workspace(page, 'notebook');
  const table = '| Stop | Day |\n| --- | --- |\n| Lisbon | Friday |';
  let fail = false;
  await page.route('**/api/background/library/notebook*', r =>
    r.fulfill({
      json: { text: '# Trip\n\n' + table + '\n\n![photo](https://example.org/photo.png)\n\n<img src="/track">  ' },
    }),
  );
  await page.route(isProtocolRecordsUrl, r => {
    const root = new URL(r.request().url()).searchParams.get('path') === 'notebook';
    if (root && fail) return r.fulfill({ status: 429, json: { error: 'Slow down.' } });
    const row = root
      ? { id: 'abc', contextId: 'abc', data: { name: 'Travel' } }
      : { id: 'page', contextId: 'abc/page', data: { title: 'Trip notes' } };
    return r.fulfill({ json: { records: [row] } });
  });
  await page.goto('/?view=data&module=notebook');
  await page.getByText('Travel', { exact: true }).click();
  await page.getByText('Trip notes', { exact: true }).click();
  await page.getByRole('button', { name: 'Copy table' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(table);
  await expect(page.locator('.notebook-reader img')).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit page' }).click();
  await page.getByLabel('Page text').fill('Keep this draft');
  fail = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByText(/Showing the last loaded items/)).toBeVisible();
  await expect(page.getByLabel('Page text')).toHaveValue('Keep this draft');
});

test.describe('half-hour change to daylight saving', () => {
  test.use({ timezoneId: 'Australia/Lord_Howe' });
  test('task changes skip untouched fields and reject a nonexistent local minute', async ({ page }) => {
    const mock = await workspace(page, 'tasks');
    const data = { title: 'Pack', description: 'Line 1\n   Keep indentation  ', state: 'todo' };
    const patches: any[] = [];
    await page.route(isProtocolRecordsUrl, r =>
      r.fulfill({
        json: {
          records:
            new URL(r.request().url()).searchParams.get('path') === 'task' ? [{ id: 'one', dataCid: 'v1', data }] : [],
        },
      }),
    );
    await page.route('**/api/background/library/task', r => {
      patches.push(r.request().postDataJSON().changes);
      return r.fulfill({ json: { saved: true } });
    });
    await page.goto('/?view=data&module=tasks');
    await page.getByText('Pack', { exact: true }).click();
    const edits = page.getByRole('button', { name: 'Edit task' });
    const save = page.getByRole('button', { name: 'Save task' });
    await edits.click();
    // Exercise CRLF even on browsers that return LF from FormData.get().
    await page.evaluate(() => {
      document.addEventListener('formdata', event => {
        const value = event.formData.get('description');
        if (typeof value === 'string') event.formData.set('description', value.replace(/\r?\n/g, '\r\n'));
      });
    });
    const requests = () =>
      mock.requests.filter(r => r.path.endsWith('/access') || r.path.endsWith('/wallet/connect')).length;
    const baseline = requests();
    await save.click();
    await expect(edits).toBeVisible();
    expect(patches).toEqual([]);
    expect(requests()).toBe(baseline);
    await edits.click();
    await page.getByLabel('Due date').fill('2026-10-04');
    await page.getByLabel('Local time').fill('02:15');
    await save.click();
    await expect(page.getByText(/local time does not exist/)).toBeVisible();
    expect(patches).toEqual([]);
    await page.getByLabel('Local time').fill('02:45');
    await page.getByLabel('Description').fill('Line 1\n   Edited line 2  ');
    await save.click();
    await expect
      .poll(() => patches)
      .toEqual([{ dueAt: '2026-10-03T15:45:00.000Z', dueOn: null, description: 'Line 1\n   Edited line 2  ' }]);
  });
});

test('cancelling task write access leaves the editor open without a write or a second read', async ({ page }) => {
  await page.clock.install();
  await workspace(page, 'tasks');
  let reads = 0,
    writes = 0;
  await page.route(isProtocolRecordsUrl, r => {
    if (new URL(r.request().url()).searchParams.get('path') !== 'task') return r.fulfill({ json: { records: [] } });
    reads++;
    return r.fulfill({
      json: { records: [{ id: 't', dataCid: 'v1', data: { title: 'Plan dinner', state: 'todo' } }] },
    });
  });
  await page.route('**/api/background/access?*', r => r.fulfill({ json: { ready: false } }));
  await page.route('**/__dwn-test/wallet/connect', r => r.fulfill({ status: 403, json: { error: 'User cancelled' } }));
  await page.route('**/api/background/library/task', r => {
    writes++;
    return r.fulfill({ json: { saved: true } });
  });
  await page.goto('/?view=data&module=tasks');
  await page.getByText('Plan dinner', { exact: true }).click();
  await page.getByRole('button', { name: 'Edit task' }).click();
  const title = page.getByRole('textbox', { name: 'Task', exact: true });
  await title.fill('Dinner with Sam');
  const before = reads;
  await page.getByRole('button', { name: 'Save task' }).click();
  await expect(page.locator('.library-edit [role=alert]')).toBeVisible();
  await page.clock.runFor(1000);
  await expect(title).toHaveValue('Dinner with Sam');
  expect(writes).toBe(0);
  expect(reads).toBe(before);
});
