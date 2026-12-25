import { test, expect, type Page } from '@playwright/test';
import { mockWorkspace } from './workspace-mock';
import { makeProtocolFixture, expectNoHorizontalOverflow } from './background-api-mock';

async function workspace(page: Page, id: string) {
  const protocol = makeProtocolFixture(id, { authorized: false, writable: false });
  const mock = await mockWorkspace(page, { granted: [protocol.protocol] });
  await page.route('**/__dwn-test/protocols', r => r.fulfill({ json: { protocols: [protocol] } }));
  await page.route('**/__dwn-test/protocols/**', r => r.fulfill({ json: { protocol } }));
  return mock;
}

test('Library follows workspace continuation tokens, totals every page and drops revoked data on focus', async ({
  page,
}) => {
  const mock = await workspace(page, 'expenses');
  let revoked = false;
  const pages: string[] = [];
  await page.route('**/api/background/records?*', r => {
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
    await p.route('**/api/background/records?*', r =>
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
  await page.route('**/api/background/records?*', r => {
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
  await page.route('**/api/background/records?*', r => {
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
