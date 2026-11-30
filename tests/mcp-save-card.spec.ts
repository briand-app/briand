import { expect, test } from '@playwright/test';
import { SAVE_CARD_HTML } from '@briand/enclave/mcp/save-card';

/** Plays the host's side of MCP Apps around the save card, the way Claude or ChatGPT would. */
const host = (card: string) => `<!doctype html><html><body>
<iframe id="card" sandbox="allow-scripts" style="width:520px;height:420px;border:0"></iframe>
<script>
  window.calls = [];
  const frame = document.getElementById('card');
  const pending = { status: 'waiting_permission', jobId: 'job-1', approvalUrl: 'https://briand.pages.dev/?view=activity&job=job-1',
    headline: 'Save 2 bills and a budget', message: 'Waiting for the user to let Briand use Bills and Budgets in their Enbox wallet.',
    items: [{ collection: 'Bills', title: 'Rent', facts: ['$3,350.00', 'Due', 'Monthly'] }, { collection: 'Bills', title: 'Electricity', facts: ['$125.00'] },
      { collection: 'Budgets', title: 'Food', facts: ['Monthly', '$1,200.00'] }] };
  const done = { ...pending, status: 'succeeded', approvalUrl: undefined, committed: true, message: 'Saved 3 records.' };
  const send = (message) => frame.contentWindow.postMessage({ jsonrpc: '2.0', ...message }, '*');
  window.addEventListener('message', (event) => {
    const m = event.data; if (!m || m.jsonrpc !== '2.0') return;
    window.calls.push(m);
    if (m.method === 'ui/initialize') send({ id: m.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'test-host' }, hostCapabilities: { openLinks: {} },
      hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': 'rgb(20, 24, 22)' } } } } });
    if (m.method === 'ui/notifications/initialized') send({ method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: 'Waiting' }], structuredContent: pending } });
    if (m.method === 'tools/call') send({ id: m.id, result: { content: [{ type: 'text', text: 'Saved' }], structuredContent: done } });
    if (['ui/open-link', 'ui/update-model-context', 'ui/message'].includes(m.method)) send({ id: m.id, result: {} });
  });
  frame.srcdoc = ${JSON.stringify(card).replace(/<\//g, '<\\/')};
</script></body></html>`;

test('the save card shows the request, opens approval through the host, and reports the outcome to the model', async ({ page }) => {
  await page.setContent(host(SAVE_CARD_HTML));
  const card = page.frameLocator('#card');
  await expect(card.getByRole('heading', { name: 'Save 2 bills and a budget' })).toBeVisible();
  await expect(card.getByText('$3,350.00')).toBeVisible();
  await expect(card.getByText('Waiting for you to let Briand use Bills and Budgets in their Enbox wallet.')).toBeVisible();
  await expect(card.locator('body')).toHaveCSS('background-color', 'rgb(20, 24, 22)');

  await card.getByRole('button', { name: 'Allow in Briand' }).click();
  const calls = () => page.evaluate(() => (window as unknown as { calls: Array<{ method?: string; params?: any }> }).calls);
  await expect.poll(async () => (await calls()).find(call => call.method === 'ui/open-link')?.params.url).toBe('https://briand.pages.dev/?view=activity&job=job-1');

  // The card checks progress itself; once saved it tells the model without the user typing anything.
  await expect(card.getByText('Saved 3 records.')).toBeVisible({ timeout: 10_000 });
  const statusCheck = (await calls()).find(call => call.method === 'tools/call');
  expect(statusCheck?.params).toEqual({ name: 'job_status', arguments: { jobId: 'job-1' } });
  const context = (await calls()).find(call => call.method === 'ui/update-model-context');
  expect(context?.params.content[0].text).toContain('job-1: Saved 3 records.');
  await expect(card.getByRole('button', { name: 'Allow in Briand' })).toBeHidden();

  await card.getByRole('button', { name: 'Tell the assistant' }).click();
  await expect.poll(async () => (await calls()).find(call => call.method === 'ui/message')?.params.content.text).toBe('Done in Briand. Saved 3 records.');
  expect((await calls()).some(call => call.method === 'ui/notifications/size-changed')).toBe(true);
});
