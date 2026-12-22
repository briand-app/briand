/** Browser smoke for a static artifact created by smoke-microapps.ts. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { chromium, expect } from '@playwright/test';

assert.ok(process.argv[2], 'Pass the preview directory reported by smoke-microapps.ts.');
const root = resolve(process.argv[2]);
const headers = await readFile(join(root, '_headers'), 'utf8');
let sampleRecords;
const server = createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, 'http://localhost');
    const file = resolve(root, '.' + pathname + (pathname.endsWith('/') ? 'index.html' : ''));
    if (!file.startsWith(root + '/')) {
      response.writeHead(404).end();
      return;
    }
    for (const line of headers.split('\n').slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) response.setHeader(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    response.setHeader(
      'Content-Type',
      file.endsWith('.js')
        ? 'application/javascript'
        : file.endsWith('.css')
          ? 'text/css'
          : file.endsWith('.json')
            ? 'application/json'
            : 'text/html',
    );
    response.end(sampleRecords && pathname === '/fixtures.json' ? JSON.stringify(sampleRecords) : await readFile(file));
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true });
const errors = [];
async function openApp() {
  // Each new context gets an independent service worker and sample-data cache.
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/?demo=1`);
  const app = page.locator('#app');
  try {
    await app.locator('h1,h2,main').first().waitFor({ timeout: 15000 });
  } catch (error) {
    console.error({
      status: await page.locator('#runtime-status').innerText(),
      frameText: await app.innerText(),
      errors,
    });
    throw error;
  }
  return { page, app };
}

// This representative module pair supports several reasonable workflows. Keep
// the record names, IDs, counts, row order and bookmark data fixed across runs.
const goals = 'https://enbox.id/modules/goals/v1';
const bookmarks = 'https://enbox.id/modules/bookmarks/v1';
const goalNames = ['Finish the hill circuit', 'Walk the canal route'];
const bookTitles = ['The switchback guide', 'The towpath guide'];
const today = new Date();
const dateOffset = days => new Date(today.valueOf() + days * 86400000).toISOString().slice(0, 10);
function goalAndBookmarkRecords(changed) {
  const timestamp = dateOffset(-1) + 'T12:00:00Z';
  const row = (id, data, parent) => ({
    id,
    data,
    dataCid: 'synthetic',
    createdAt: timestamp,
    updatedAt: timestamp,
    contextId: parent ? `${parent}/${id}` : id,
    ...(parent ? { parentContextId: parent } : {}),
  });
  return {
    [`${goals}#goal`]: goalNames.map((name, index) =>
      row(`g${index}`, {
        name,
        state: 'active',
        baseline: { value: '0', unit: 'km' },
        target: { value: '12', unit: 'km' },
        startsOn: dateOffset(-7),
        dueOn: dateOffset(index === 1 ? 4 : changed ? 8 : 1),
        resources: [{ moduleUri: bookmarks, modulePath: 'bookmark', recordId: `b${changed ? 1 - index : index}` }],
      }),
    ),
    [`${goals}#goal/progress`]: goalNames.map((_, index) =>
      row(
        `p${index}`,
        {
          recordedAt: timestamp,
          value: { value: index === 1 ? '6' : changed ? '9' : '3', unit: 'km' },
        },
        `g${index}`,
      ),
    ),
    [`${bookmarks}#bookmark`]: bookTitles.map((title, index) =>
      row(`b${index}`, {
        title,
        state: 'saved',
        url: `https://example.com/trails/${index}`,
        savedAt: timestamp,
      }),
    ),
  };
}
function evidence(before, after) {
  const percent = value => new RegExp(`\\b${value}(?:\\.0+)?\\s*%`);
  if (percent(25).test(before) && !percent(75).test(before) && percent(75).test(after) && !percent(25).test(after)) {
    return 'Goal progress recalculated from 3/12 km to 9/12 km (25% to 75%).';
  }
  for (const [names, outcome] of [
    [goalNames, 'Goal priority'],
    [bookTitles, 'Linked reading'],
  ]) {
    const order = text =>
      [...text.toLowerCase().matchAll(new RegExp(names.join('|').toLowerCase(), 'g'))].map(match => match[0]);
    const first = order(before);
    const second = order(after);
    if (
      first.length &&
      first.length === second.length &&
      first.join('|') !== second.join('|') &&
      new Set([...first, ...second]).size === 2
    ) {
      return `${outcome} changed from ${first.join(', ')} to ${second.join(', ')}.`;
    }
  }
}
async function verifyGoalsAndBookmarks() {
  sampleRecords = goalAndBookmarkRecords(false);
  const initial = await openApp();
  sampleRecords = goalAndBookmarkRecords(true);
  const updated = await openApp();
  const body = view => view.app.locator('body');
  const record = new RegExp([...goalNames, ...bookTitles].join('|'), 'i');
  await Promise.all([initial, updated].map(view => expect(body(view)).toContainText(record)));
  // A generated workflow can live behind one or more controls. Pass repeated
  // --open=Label flags to replay that workflow on both datasets.
  const steps = process.argv.filter(arg => arg.startsWith('--open='));
  for (const flag of steps) {
    for (const view of [initial, updated]) await view.app.getByText(flag.slice(7), { exact: true }).first().click();
  }
  if (!steps.length && !evidence(await body(initial).innerText(), await body(updated).innerText())) {
    // Some boards first ask the user to select the goal they want to work on.
    const selection = [initial, updated].map(view => view.app.getByText(goalNames[0], { exact: true }).first());
    if ((await Promise.all(selection.map(control => control.isVisible()))).every(Boolean)) {
      await Promise.all(selection.map(control => control.click()));
    }
  }
  let result;
  await expect(async () => {
    const [before, after] = await Promise.all([initial, updated].map(view => body(view).innerText()));
    result = evidence(before, after);
    assert.ok(
      result,
      `Expected progress, priority or linked reading to respond to the changed records.\nBefore:\n${before}\nAfter:\n${after}`,
    );
  }).toPass({ timeout: 5000 });
  return result;
}

async function verifyRequestedGoalBoard() {
  // Put the bookmarks in the opposite order to the goals that reference them.
  sampleRecords = goalAndBookmarkRecords(true);
  const [measured, unbased] = sampleRecords[`${goals}#goal`].map(row => row.data);
  const sharedName = 'Walk the trail loop';
  measured.name = unbased.name = sharedName;
  measured.baseline.value = '4';
  measured.target.value = '40';
  delete unbased.baseline;
  unbased.target.value = '83';
  const progress = sampleRecords[`${goals}#goal/progress`];
  for (const [index, row] of [...progress].entries()) {
    row.data.value.value = index === 0 ? '13' : '29';
    const older = structuredClone(row);
    older.id += '-previous';
    older.contextId = `${row.parentContextId}/${older.id}`;
    older.data.recordedAt = dateOffset(-4) + 'T12:00:00Z';
    older.data.value.value = '1';
    progress.push(older);
  }
  const { app } = await openApp();
  const cardFor = (book, unrelated) =>
    app
      .locator('article,section,li,div')
      .filter({ hasText: sharedName })
      .filter({ hasText: book })
      .filter({ hasNotText: unrelated })
      .first();
  const first = cardFor(bookTitles[1], bookTitles[0]);
  const second = cardFor(bookTitles[0], bookTitles[1]);
  // The ratio alone is insufficient. Each card must show its own latest value,
  // remaining distance and the bookmark referenced by that particular record.
  const visibleText = { useInnerText: true };
  const number = value => new RegExp(`(?<![\\d.])${value}(?:\\.0+)?(?![\\d.])`);
  for (const value of [13, 40, 27]) await expect(first).toContainText(number(value), visibleText);
  await expect(first).toContainText(/\b25(?:\.0+)?\s*%/, visibleText);
  for (const value of [29, 83, 54]) await expect(second).toContainText(number(value), visibleText);
  await expect(second).toContainText(/baseline needed/i, visibleText);
  await expect(second).not.toContainText(/\d\s*%/, visibleText);
  return 'Same-name goals resolved distinct saved bookmarks. Latest measurements gave 25% and 27 km remaining for one goal, and an unavailable percentage with 54 km remaining for the other.';
}

try {
  const { page, app } = await openApp();
  const body = app.locator('body');
  await expect.poll(async () => (await body.innerText()).length).toBeGreaterThan(100);
  const controls = await app.locator('input,select,button,summary,a[href]').count();
  const screenshots = [join(root, 'preview-desktop.png'), join(root, 'preview-mobile.png')];
  await page.screenshot({ path: screenshots[0], fullPage: true });
  const search = app.locator('input[type="search"],input[placeholder*="earch"],input[aria-label*="earch"]').first();
  if (await search.isVisible()) {
    const before = await body.innerText();
    await search.fill('NoSuchSyntheticRecord657239');
    await expect.poll(() => body.innerText()).not.toBe(before);
    await search.fill('');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: screenshots[1], fullPage: true });
  let workflow;
  if (process.argv.includes('--goals-bookmarks')) workflow = await verifyGoalsAndBookmarks();
  if (process.argv.includes('--requested-goal-board')) workflow = await verifyRequestedGoalBoard();
  if (!workflow) assert.ok(controls > 0, 'The generated app should expose its requested controls.');
  assert.deepEqual(errors, [], 'Generated app should run without browser exceptions.');
  console.log(
    JSON.stringify({
      passed: true,
      controls,
      heading: await app.locator('h1').allTextContents(),
      workflow,
      screenshots,
    }),
  );
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
