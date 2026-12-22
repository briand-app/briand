import { expect, test } from '@playwright/test';
import { SAVE_CARD_HTML } from '@briand/server/mcp/save-card';

/** Plays the host's side of MCP Apps around the save card, the way Claude or ChatGPT would. */
const host = (
  card: string,
  options: {
    initial?: Record<string, unknown>;
    statusResponse?: Record<string, unknown> | 'hang' | 'error';
    respondResponse?: Record<string, unknown> | 'hang' | 'error';
    skybridge?: boolean;
  } = {},
) => {
  const initial = options.initial ?? {
    status: 'waiting_permission',
    jobId: 'job-1',
    activityUrl: 'https://briand.app/?view=activity&job=job-1',
    approvalUrl: 'https://briand.app/?view=activity&job=job-1',
    headline: 'Save 2 bills and a budget',
    message: 'Waiting for the user to let Briand use Bills and Budgets in their Enbox wallet.',
    items: [
      { collection: 'Bills', title: 'Rent', facts: ['$3,350.00', 'Due', 'Monthly'] },
      { collection: 'Bills', title: 'Electricity', facts: ['$125.00'] },
      { collection: 'Budgets', title: 'Food', facts: ['Monthly', '$1,200.00'] },
    ],
  };
  const done =
    options.statusResponse && typeof options.statusResponse === 'object'
      ? options.statusResponse
      : { ...initial, status: 'succeeded', approvalUrl: undefined, committed: true, message: 'Saved 3 records.' };
  const respondDone =
    options.respondResponse && typeof options.respondResponse === 'object'
      ? options.respondResponse
      : { ...initial, status: 'running', approvalUrl: undefined, question: undefined, message: 'Working on it…' };

  if (options.skybridge) {
    const injected = card.replace(
      '<script>',
      `<script>
        window.__calls = [];
        window.openai = {
          theme: 'dark',
          toolOutput: ${JSON.stringify(initial).replace(/<\//g, '<\\/')},
          callTool: async (name, args) => {
            window.__calls.push({ kind: 'callTool', name, args });
            if (name === 'job_respond') {
              if (${JSON.stringify(options.respondResponse === 'error')}) throw new Error('lost');
              return { structuredContent: ${JSON.stringify(respondDone).replace(/<\//g, '<\\/')} };
            }
            return { structuredContent: ${JSON.stringify(done).replace(/<\//g, '<\\/')} };
          },
          openExternal: async (arg) => { window.__calls.push({ kind: 'openExternal', arg }); },
          sendFollowUpMessage: async (arg) => { window.__calls.push({ kind: 'sendFollowUpMessage', arg }); },
        };
      </script><script>`,
    );
    return `<!doctype html><html><body><iframe id="card" sandbox="allow-scripts allow-same-origin" style="width:520px;height:420px;border:0"></iframe>
    <script>
      const frame = document.getElementById('card');
      frame.srcdoc = ${JSON.stringify(injected).replace(/<\//g, '<\\/')};
    </script></body></html>`;
  }

  return `<!doctype html><html><body>
<iframe id="card" sandbox="allow-scripts" style="width:520px;height:420px;border:0"></iframe>
<script>
  window.calls = [];
  window.statusMode = ${JSON.stringify(typeof options.statusResponse === 'string' ? options.statusResponse : 'ok')};
  window.respondMode = ${JSON.stringify(typeof options.respondResponse === 'string' ? options.respondResponse : 'ok')};
  window.statusPayload = ${JSON.stringify(done).replace(/<\//g, '<\\/')};
  window.respondPayload = ${JSON.stringify(respondDone).replace(/<\//g, '<\\/')};
  const frame = document.getElementById('card');
  const initial = ${JSON.stringify(initial).replace(/<\//g, '<\\/')};
  const send = (message) => frame.contentWindow.postMessage({ jsonrpc: '2.0', ...message }, '*');
  window.sendToCard = send;
  window.addEventListener('message', (event) => {
    const m = event.data; if (!m || m.jsonrpc !== '2.0') return;
    window.calls.push(m);
    if (m.method === 'ui/initialize') send({ id: m.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'test-host' }, hostCapabilities: { openLinks: {} },
      hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': 'rgb(20, 24, 22)' } } } } });
    if (m.method === 'ui/notifications/initialized') send({ method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: 'Waiting' }], structuredContent: initial } });
    if (m.method === 'tools/call') {
      const name = m.params && m.params.name;
      if (name === 'job_status') {
        if (window.statusMode === 'hang') return;
        if (window.statusMode === 'error') { send({ id: m.id, error: { code: -32000, message: 'Host timeout' } }); return; }
        send({ id: m.id, result: { content: [{ type: 'text', text: 'Updated' }], structuredContent: window.statusPayload } });
        return;
      }
      if (name === 'job_respond') {
        if (window.respondMode === 'hang') return;
        if (window.respondMode === 'error') { send({ id: m.id, error: { code: -32000, message: 'Lost response' } }); return; }
        send({ id: m.id, result: { content: [{ type: 'text', text: 'Responded' }], structuredContent: window.respondPayload } });
        return;
      }
    }
    if (['ui/open-link', 'ui/update-model-context', 'ui/message'].includes(m.method)) send({ id: m.id, result: {} });
  });
  frame.srcdoc = ${JSON.stringify(card).replace(/<\//g, '<\\/')};
</script></body></html>`;
};

test('the save card shows the request, opens approval through the host, uses <=5s waitSeconds, and reports the outcome to the model', async ({
  page,
}) => {
  await page.setContent(host(SAVE_CARD_HTML));
  const card = page.frameLocator('#card');
  await expect(card.getByRole('heading', { name: 'Save 2 bills and a budget' })).toBeVisible();
  await expect(card.getByText('$3,350.00')).toBeVisible();
  await expect(
    card.getByText('Waiting for you to let Briand use Bills and Budgets in their Enbox wallet.'),
  ).toBeVisible();
  await expect(card.locator('body')).toHaveCSS('background-color', 'rgb(20, 24, 22)');

  await card.getByRole('button', { name: 'Allow in Briand' }).click();
  const calls = () =>
    page.evaluate(() => (window as unknown as { calls: Array<{ method?: string; params?: any }> }).calls);
  await expect
    .poll(async () => (await calls()).find(call => call.method === 'ui/open-link')?.params.url)
    .toBe('https://briand.app/?view=activity&job=job-1');

  // The card checks progress itself with waitSeconds <= 5; once saved it tells the model without typing anything.
  await expect(card.getByText('Saved 3 records.')).toBeVisible({ timeout: 10_000 });
  const statusCheck = (await calls()).find(call => call.method === 'tools/call');
  expect(statusCheck?.params).toEqual({ name: 'job_status', arguments: { jobId: 'job-1', waitSeconds: 5 } });
  const context = (await calls()).find(call => call.method === 'ui/update-model-context');
  expect(context?.params.content[0].text).toContain('job-1: Saved 3 records.');
  await expect(card.getByRole('button', { name: 'Allow in Briand' })).toBeHidden();

  await card.getByRole('button', { name: 'Tell the assistant' }).click();
  await expect
    .poll(async () => (await calls()).find(call => call.method === 'ui/message')?.params.content.text)
    .toBe('Done in Briand. Saved 3 records.');
  expect((await calls()).some(call => call.method === 'ui/notifications/size-changed')).toBe(true);
});

test('moduleProposal and sharingApprovals render owner links only (never an inline answer form)', async ({ page }) => {
  await page.setContent(
    host(SAVE_CARD_HTML, {
      initial: {
        status: 'waiting_review',
        jobId: 'job-mp',
        approvalUrl: 'https://briand.app/?view=activity&job=job-mp',
        headline: 'Create Wine Cellar collection',
        message: 'Waiting for the user to review and approve “Wine Cellar” in Briand.',
        moduleProposal: { proposalId: 'mp-1', title: 'Wine Cellar' },
        question: 'Should not show inline input',
      },
      statusResponse: 'hang',
    }),
  );
  const card = page.frameLocator('#card');
  await expect(card.getByRole('button', { name: 'Review in Briand' })).toBeVisible();
  await expect(card.locator('#answer-form')).toBeHidden();
});

test('ordinary builder questions reconcile lost job_respond responses via job_status without allowing duplicate answers', async ({
  page,
}) => {
  await page.setContent(
    host(SAVE_CARD_HTML, {
      initial: {
        status: 'waiting_review',
        jobId: 'job-q1',
        activityUrl: 'https://briand.app/?view=activity&job=job-q1',
        approvalUrl: 'https://briand.app/?view=activity&job=job-q1',
        headline: 'Build portfolio app',
        message: 'The app builder asks: “Which exchange should prices come from?”',
        question: 'Which exchange should prices come from?',
        questionRound: 1,
      },
      respondResponse: 'error',
      statusResponse: {
        status: 'succeeded',
        jobId: 'job-q1',
        committed: true,
        message: 'Done.',
        previewUrl: 'https://preview.briand.app/app-1',
      },
    }),
  );
  const card = page.frameLocator('#card');
  await expect(card.locator('#answer-form')).toBeVisible();
  await card.locator('#answer-input').fill('NASDAQ');
  await card.getByRole('button', { name: 'Send answer' }).click();

  // Reconciled via job_status -> transitions to succeeded without allowing a second answer
  await expect(card.getByText('Done.')).toBeVisible({ timeout: 5_000 });
  await expect(card.locator('#answer-form')).toBeHidden();
  const calls = await page.evaluate(
    () => (window as unknown as { calls: Array<{ method?: string; params?: any }> }).calls,
  );
  const respondCall = calls.find(c => c.method === 'tools/call' && c.params?.name === 'job_respond');
  expect(respondCall?.params.arguments).toEqual({
    jobId: 'job-q1',
    action: 'answer',
    answer: 'NASDAQ',
    expectedQuestion: 'Which exchange should prices come from?',
    expectedRound: 1,
  });
  const reconcileCall = calls.find(
    c => c.method === 'tools/call' && c.params?.name === 'job_status' && c.params?.arguments?.waitSeconds === 0,
  );
  expect(reconcileCall).toBeTruthy();
});

test('unresponsive host releases controls with working activity link, teardown stops timers, and late previous-job updates are discarded', async ({
  page,
}) => {
  await page.clock.install();
  await page.setContent(
    host(SAVE_CARD_HTML, {
      initial: {
        status: 'waiting_review',
        jobId: 'job-hang',
        activityUrl: 'https://briand.app/?view=activity&job=job-hang',
        approvalUrl: 'https://briand.app/?view=activity&job=job-hang',
        headline: 'Build app',
        message: 'The app builder asks: “Light or dark?”',
        question: 'Light or dark?',
        questionRound: 1,
      },
      respondResponse: 'hang',
      statusResponse: 'hang',
    }),
  );
  const card = page.frameLocator('#card');
  await expect(card.locator('#answer-form')).toBeVisible();

  await card.locator('#answer-input').fill('Dark');
  await card.getByRole('button', { name: 'Send answer' }).click();
  await expect(card.getByRole('button', { name: 'Send answer' })).toBeDisabled();

  // Advance clock past both job_respond timeout (9.5s) and reconciliation job_status timeout (9.5s)
  await page.clock.runFor(22_000);
  await expect(card.getByRole('button', { name: 'Send answer' })).toBeEnabled();
  await expect(card.getByText(/Could not confirm your answer/)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Answer in Briand' })).toBeVisible();

  // Switch card to job-2; a late poll/status for job-hang must not overwrite job-2
  await page.evaluate(() => {
    const send = (window as unknown as { sendToCard: (m: unknown) => void }).sendToCard;
    send({
      method: 'ui/notifications/tool-result',
      params: {
        content: [{ type: 'text', text: 'Next job' }],
        structuredContent: {
          status: 'waiting_review',
          jobId: 'job-2',
          activityUrl: 'https://briand.app/?view=activity&job=job-2',
          approvalUrl: 'https://briand.app/?view=activity&job=job-2',
          headline: 'Second app',
          message: 'The app builder asks: “Which currency?”',
          question: 'Which currency?',
          questionRound: 1,
        },
      },
    });
  });
  await expect(card.getByRole('heading', { name: 'Second app' })).toBeVisible();

  // Teardown acknowledges and stops all subsequent polling timers
  await page.evaluate(() => {
    const send = (window as unknown as { sendToCard: (m: unknown) => void }).sendToCard;
    send({ id: 999, method: 'ui/resource-teardown', params: {} });
  });
  await expect
    .poll(async () =>
      page.evaluate(() => (window as unknown as { calls: Array<{ id?: number }> }).calls.some(c => c.id === 999)),
    )
    .toBe(true);
  const countAfterTeardown = await page.evaluate(() => (window as unknown as { calls: unknown[] }).calls.length);
  await page.clock.runFor(30_000);
  const countLater = await page.evaluate(() => (window as unknown as { calls: unknown[] }).calls.length);
  expect(countLater).toBe(countAfterTeardown);
});

test('window.openai Skybridge fallback supports inline question answer, cancel, and external links', async ({
  page,
}) => {
  await page.setContent(
    host(SAVE_CARD_HTML, {
      skybridge: true,
      initial: {
        status: 'waiting_review',
        jobId: 'job-sky',
        activityUrl: 'https://briand.app/?view=activity&job=job-sky',
        approvalUrl: 'https://briand.app/?view=activity&job=job-sky',
        headline: 'Build travel tracker',
        message: 'The app builder asks: “Show USD or EUR?”',
        question: 'Show USD or EUR?',
        questionRound: 1,
      },
      respondResponse: {
        status: 'cancelled',
        jobId: 'job-sky',
        message: 'The user declined or cancelled this request.',
      },
    }),
  );
  const card = page.frameLocator('#card');
  await expect(card.getByRole('heading', { name: 'Build travel tracker' })).toBeVisible();
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(card.getByText('You declined or cancelled this request.')).toBeVisible();

  const skyCalls = await page.evaluate(() => {
    const iframe = document.getElementById('card') as HTMLIFrameElement;
    return (iframe.contentWindow as unknown as { __calls: Array<{ kind: string; name?: string; args?: any }> }).__calls;
  });
  expect(skyCalls.some(c => c.kind === 'callTool' && c.name === 'job_respond' && c.args?.action === 'cancel')).toBe(
    true,
  );
});
