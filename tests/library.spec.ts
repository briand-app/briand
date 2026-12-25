import { expect, test, type Page } from '@playwright/test';
import { expectNoHorizontalOverflow, makeProtocolFixture, makeReceipt, seedConversation } from './background-api-mock';
import { mockWorkspace } from './workspace-mock';

async function library(page: Page, id: string, data: Record<string, unknown>[], authorized = true) {
  const mock = await mockWorkspace(page, { granted: [] });
  const protocol = makeProtocolFixture(id, { authorized });
  const reads: string[] = [];
  await page.route('**/__dwn-test/protocols', route => route.fulfill({ json: { protocols: [protocol] } }));
  await page.route('**/__dwn-test/protocols/**', route => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith('/records')) return route.fulfill({ json: { protocol } });
    const path = url.searchParams.get('path')!;
    reads.push(path);
    return route.fulfill({
      json: { records: path === protocol.paths[0].path ? data.map((row, i) => ({ id: 'item' + i, data: row })) : [] },
    });
  });
  await page.goto('/?view=data');
  await page.getByRole('button', { name: 'List view' }).click();
  await expect(page.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
  expect(reads).toEqual([]);
  await page.locator('.directory-module').click();
  await expect(page.getByRole('heading', { level: 1, name: protocol.label })).toBeVisible();
  return { ...mock, reads };
}

test('locked collections never fetch items or request a wallet connection on open', async ({ page }) => {
  const mock = await library(page, 'recipes', [{ name: 'Private recipe' }], false);
  await expect(page.getByRole('button', { name: 'Allow reading' })).toBeVisible();
  await expect(page.getByText('Private recipe')).toHaveCount(0);
  expect(mock.reads).toEqual([]);
  expect(mock.requests.some(r => r.path.endsWith('/wallet/connect'))).toBe(false);
  await page.getByRole('button', { name: 'All collections' }).click();
  await expect(page.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
});

test('recipes can be searched by ingredient and checked off locally without sending a message or writing', async ({
  page,
}) => {
  const mock = await library(page, 'recipes', [
    {
      name: 'Lemon pasta',
      cuisine: 'Italian',
      ingredients: [{ name: 'Spaghetti', quantity: { value: '200', unit: 'g' } }],
      steps: [{ instruction: 'Cook the pasta.' }],
    },
    { name: 'Tomato soup', cuisine: 'French' },
  ]);
  await page.getByRole('searchbox', { name: 'Search Recipes items' }).fill('spaghetti');
  await expect(page.getByText('Tomato soup')).toHaveCount(0);
  await page.getByRole('button', { name: /Lemon pasta/ }).click();
  await page.getByRole('checkbox', { name: '200 g Spaghetti' }).check();
  await expect(page.getByText('Cook the pasta.')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  expect(mock.reads).toEqual(['recipe']);
  await page.getByRole('button', { name: 'Ask Briand' }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toHaveValue(/Recipes collection/);
  expect(mock.jobs).toHaveLength(0);
  expect(mock.requests.some(r => r.path.endsWith('/wallet/connect'))).toBe(false);
});

test('expense totals follow filters and keep decimal amounts and currencies separate', async ({ page }) => {
  const mock = await library(page, 'expenses', [
    { merchant: 'Corner store', category: 'Food', amount: { amount: '0.10', currency: 'USD' } },
    { merchant: 'Coffee shop', category: 'Food', amount: { amount: '0.20', currency: 'USD' } },
    { merchant: 'Train', category: 'Travel', amount: { amount: '6.50', currency: 'EUR' } },
  ]);
  await expect(page.getByRole('region', { name: 'Spending in USD' })).toContainText('USD 0.30');
  await expect(page.getByRole('region', { name: 'Spending in EUR' })).toContainText('EUR 6.50');
  await page.getByLabel('Filter Expenses items').selectOption('Travel');
  await expect(page.getByText('Coffee shop')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Spending in USD' })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
  expect(mock.reads).toEqual(['expense']);
});

test('task filters preserve the saved state and clear after an empty search', async ({ page }) => {
  await library(page, 'tasks', [
    { title: 'Returned keys', state: 'done' },
    { title: 'Pack lunch', state: 'todo', priority: 'high' },
  ]);
  await expect(page.locator('[data-kind="tasks"] .record-card').first()).toContainText('Pack lunch');
  await page.getByLabel('Filter Tasks items').selectOption('Finished');
  await expect(page.getByText('Pack lunch')).toHaveCount(0);
  await page.getByRole('searchbox').fill('no matching task');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByText('Pack lunch')).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('shelf filters books and keeps media details expandable at phone widths', async ({ page }) => {
  await library(page, 'media-library', [
    { name: 'Night train', '@type': 'Book', creator: [{ name: 'Alex Rivera' }], numberOfPages: 275 },
    { name: 'At sea', '@type': 'Movie' },
  ]);
  await page.getByLabel('Filter Media Library items').selectOption('Book');
  await expect(page.getByText('At sea')).toHaveCount(0);
  await page.getByRole('button', { name: /Night train/ }).click();
  await expect(page.getByText('275', { exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('places only offer an external map link for valid coordinates, without fetching the map', async ({ page }) => {
  const remote: string[] = [];
  await page.route('https://www.openstreetmap.org/**', route => {
    remote.push(route.request().url());
    return route.abort();
  });
  await library(page, 'places', [
    { name: 'Park', coordinates: { latitude: 12, longitude: -23 } },
    { name: 'Cafe', coordinates: { latitude: 999, longitude: -23 } },
  ]);
  await page.getByRole('button', { name: /Park/ }).click();
  await page.getByRole('button', { name: /Cafe/ }).click();
  const link = page.getByRole('link', { name: /Open in OpenStreetMap/ });
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute('href', 'https://www.openstreetmap.org/?mlat=12&mlon=-23#map=16/12/-23');
  expect(remote).toEqual([]);
  await expectNoHorizontalOverflow(page);
});

test('Library protects an unfinished chat draft and preserves collection filters on return', async ({ page }) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  const composer = page.getByRole('textbox', { name: 'Message Briand' });
  await composer.fill('Keep this unsent draft');
  const navigation = page.getByRole('navigation', { name: 'Workspace' }).filter({ visible: true }).first();
  await navigation.getByRole('button', { name: 'Library', exact: true }).click();
  const search = page.getByLabel('Filter collections');
  await search.fill('recipes');
  await page.locator('.directory-module').filter({ hasText: 'Recipes' }).click();
  await expect(page.getByRole('button', { name: 'Ask Briand' })).toBeDisabled();
  await page.getByRole('button', { name: 'All collections' }).click();
  await expect(search).toHaveValue('recipes');
  await navigation.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(composer).toHaveValue('Keep this unsent draft');
  expect(mock.jobs).toHaveLength(0);
});

test('events keep calendar dates in the local timezone and open chronologically', async ({ page }) => {
  await library(page, 'events', [
    { title: 'Lunch', startsAt: '2027-06-15T12:00:00Z' },
    { title: 'Day off', startsOn: '2027-06-13' },
  ]);
  const first = page.locator('[data-kind="events"] .record-card').first();
  await expect(first).toContainText('Day off');
  await expect(first.locator('.calendar-leaf')).toContainText('13');
  await expectNoHorizontalOverflow(page);
});

test('a recipe receipt identifies the quantities before opening Library', async ({ page }) => {
  const module = makeProtocolFixture('recipes').protocol;
  const mock = await mockWorkspace(page, { granted: [module] });
  const reference = { operationId: 'pasta-1', module, path: 'recipe' };
  mock.receipts.push(
    makeReceipt({ ...reference, after: { name: 'Lemon pasta', servings: 2, prepMinutes: 10, cookMinutes: 15 } }),
  );
  seedConversation(mock.records, { id: 'dinner', title: 'Dinner plans' }, [
    {
      id: 'saved',
      role: 'assistant',
      content: 'Saved to Recipes.',
      savedModules: [module],
      savedReceipts: [{ ...reference, status: 'saved', operation: 'create' }],
    },
  ]);
  await page.goto('/?conversation=dinner');
  const receipt = page.getByRole('region', { name: 'Save receipt' });
  await expect(receipt).toContainText('Serves 2');
  await expect(receipt).toContainText('10 min prep');
  await expect(receipt).toContainText('15 min cooking');
  await receipt.getByRole('button', { name: 'Open in Library' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Recipes' })).toBeVisible();
});
