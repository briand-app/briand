import { expect, test } from '@playwright/test';
import { expectNoHorizontalOverflow, mockAttachmentStore, seedConversation } from './background-api-mock';
import { mockWorkspace, navigation } from './workspace-mock';

test('pinning and filtering chats keeps one row per conversation and never changes the title', async ({ page }) => {
  const mock = await mockWorkspace(page);
  for (let i = 0; i < 8; i++) {
    seedConversation(
      mock.records,
      { id: 'c-' + i, title: 'Weekend ' + i },
      [],
      new Date(Date.now() - i * 86400000).toISOString(),
    );
  }
  await page.goto('/');
  await navigation(page);
  const history = page.locator('.conversation-list');
  const filter = page.getByRole('searchbox', { name: 'Search conversations' });
  await expect(history.getByRole('heading', { name: 'Yesterday' })).toBeVisible();
  await history.getByRole('button', { name: 'Pin Weekend 6', exact: true }).click();
  await expect(history.getByRole('heading', { name: 'Pinned' })).toBeVisible();
  await expect(history.locator('.conversation-row').first()).toContainText('Weekend 6');
  await expect(history.getByRole('button', { name: 'Weekend 6', exact: true })).toHaveCount(1);
  await filter.fill('Weekend 4');
  await expect(history.locator('.conversation-row')).toHaveCount(1);
  await expect(history.getByRole('heading', { name: 'Pinned' })).toHaveCount(0);
  await filter.clear();
  await history.getByRole('button', { name: 'Unpin Weekend 6', exact: true }).click();
  await expect(history.getByRole('heading', { name: 'Pinned' })).toHaveCount(0);
  await expect(history.locator('.conversation-row').first()).toContainText('Weekend 0');
  expect(mock.requests.some(req => req.method === 'PATCH' && req.path.includes('conversations'))).toBe(false);
});

test('follow-up ideas and the expanded editor preserve the draft until explicitly sent', async ({ page }) => {
  const mock = await mockWorkspace(page);
  seedConversation(mock.records, { id: 'trip', title: 'Trip plan' }, [
    { id: 'u', role: 'user', content: 'What should I pack?' },
    { id: 'a', role: 'assistant', content: 'Take comfortable shoes.' },
  ]);
  await page.goto('/?conversation=trip');
  await page.getByRole('button', { name: 'Follow-up ideas' }).click();
  await page.getByRole('button', { name: 'Next steps' }).click();
  const input = page.getByRole('textbox', { name: 'Message Briand' });
  await expect(input).toHaveValue(/prioritized checklist/);
  await expect(page.getByRole('button', { name: 'Follow-up ideas' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Expand editor' }).click();
  await input.fill('Packing list');
  await input.press('End');
  await input.press('Enter');
  await input.pressSequentially('For Saturday');
  await expect(input).toHaveValue('Packing list\nFor Saturday');
  await input.press('Escape');
  await expect(page.getByRole('button', { name: 'Expand editor' })).toBeVisible();
  expect(mock.requests.filter(r => r.method === 'POST' && r.path === '/api/background/jobs')).toHaveLength(0);
  await page.getByRole('button', { name: 'Expand editor' }).click();
  await input.press('Control+Enter');
  await expect
    .poll(() =>
      mock.requests.filter(r => r.method === 'POST' && r.path === '/api/background/jobs').map(r => r.body.input.text),
    )
    .toEqual(['Packing list\nFor Saturday']);
});

test('chat formats a takeaway, checklist and source link without turning them into app actions', async ({ page }) => {
  const mock = await mockWorkspace(page);
  seedConversation(mock.records, { id: 'trip', title: 'Offline maps' }, [
    {
      id: 'map-answer',
      role: 'assistant',
      content: [
        '## Before the trip',
        '- [x] Choose a route\n- [ ] Save the [walking map](https://example.org/map)',
        '> Download the map **before you lose signal**.',
        '---',
        'Open `route.gpx` in your *offline* map app.',
      ].join('\n\n'),
    },
  ]);
  await page.goto('/?conversation=trip');
  const answer = page.locator('.message-assistant .markdown');
  await expect(answer.getByRole('heading', { name: 'Before the trip' })).toBeVisible();
  const tasks = answer.getByRole('checkbox');
  await expect(tasks).toHaveCount(2);
  await expect(tasks.first()).toBeChecked();
  await expect(tasks.last()).not.toBeChecked();
  await expect(tasks.last()).toBeDisabled();
  const callout = answer.locator('blockquote');
  await expect(callout.locator('strong')).toHaveText('before you lose signal');
  const amber = await callout.evaluate(el => {
    const swatch = document.createElement('span');
    swatch.style.color = getComputedStyle(el).getPropertyValue('--amber');
    return swatch.style.color;
  });
  await expect(callout).toHaveCSS('border-left-color', amber);
  await expect(answer.getByRole('link', { name: /walking map/ })).toHaveAttribute('target', '_blank');
  await expect(answer.getByRole('separator')).toBeVisible();
  await expect(answer.locator('code')).toHaveText('route.gpx');
  await expect(answer.locator('em')).toHaveText('offline');
  await expectNoHorizontalOverflow(page);
});

test('copy code, wrap long lines and copy a table without copying the entire reply', async ({ page, context }) => {
  const mock = await mockWorkspace(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const code = 'const saved = "' + 'weekend'.repeat(30) + '";';
  const table = '| Item | Count |\n| --- | ---: |\n| Shoes | 2 |';
  seedConversation(mock.records, { id: 'rich', title: 'Packing list' }, [
    {
      id: 'rich-answer',
      role: 'assistant',
      content: ['## A quick example', '', '```javascript', code, '```', '', table, '', '> Keep these together.'].join(
        '\n',
      ),
    },
  ]);
  await page.goto('/?conversation=rich');
  const article = page.locator('.message-assistant');
  await expect(article.getByRole('cell', { name: 'Shoes' })).toBeVisible();
  await expect(article.getByText('javascript', { exact: true })).toBeVisible();
  await article.getByRole('button', { name: 'Copy code' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code);
  await article.getByRole('button', { name: 'Wrap' }).click();
  await expect(article.locator('pre')).toHaveCSS('white-space', 'pre-wrap');
  expect(await article.locator('pre').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await article.getByRole('button', { name: 'Copy table' }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(table);
  await expectNoHorizontalOverflow(page);
});

test('long answers start at the first line, with jumps between questions and back to the latest text', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const rows = Array.from({ length: 4 }, (_, i) => [
    { id: 'question-' + i, role: 'user', content: 'How do I plan day ' + (i + 1) + '?' },
    {
      id: 'answer-' + i,
      role: 'assistant',
      content: 'Start early.\n\n' + 'A walking route.\n\n'.repeat(28) + 'Last stop.',
    },
  ]).flat();
  seedConversation(mock.records, { id: 'trip', title: 'Travel' }, rows);
  await page.goto('/?conversation=trip');
  const scroll = page.locator('.chat-scroll');
  const last = page.locator('[data-message-id="answer-3"]');
  await expect(last.locator('.message-author')).toBeInViewport();
  await expect(last.getByText('Last stop.')).not.toBeInViewport();
  await page.getByRole('button', { name: 'Jump to a question' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /How do I plan day 1/ })
    .click();
  await expect(page.locator('[data-message-id="question-0"]')).toBeInViewport();
  await page.getByRole('button', { name: 'Jump to latest' }).click();
  await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(3);
  await expect(last.getByText('Last stop.')).toBeInViewport();
});

test('four attachments leave room to write and file suggestions only prepare a draft', async ({ page }) => {
  const mock = await mockWorkspace(page);
  await mockAttachmentStore(page, {});
  seedConversation(mock.records, { id: 'files', title: 'Trip files' }, [
    { id: 'a', role: 'assistant', content: 'What would you like to compare?' },
  ]);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?conversation=files');
  await page.getByLabel('Choose attachments').setInputFiles(
    [1, 2, 3, 4].map(n => ({
      name: 'Travel itinerary ' + n + '.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Example'),
    })),
  );
  await expect(page.getByRole('button', { name: 'Send message' })).toBeInViewport({ ratio: 1 });
  const input = page.getByRole('textbox', { name: 'Message Briand' });
  await expect(input).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: 'Compare files' }).click();
  await expect(input).toHaveValue(/Compare these files/);
  await expect(page.getByRole('list', { name: 'Selected attachments' }).getByRole('listitem')).toHaveCount(4);
  expect(mock.requests.filter(r => r.method === 'POST' && r.path === '/api/background/jobs')).toHaveLength(0);
  await expectNoHorizontalOverflow(page);
});
