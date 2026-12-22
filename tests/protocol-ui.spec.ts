import { test, expect, type Page } from '@playwright/test';
import directory from '@briand/modules/index.json' with { type: 'json' };
import { mockBrowserData } from './browser-data-mock';

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'priority'],
  properties: {
    name: { type: 'string', minLength: 2, title: 'Project name' },
    priority: { type: 'string', enum: ['low', 'high'] },
    active: { type: 'boolean' },
    budget: { type: 'number', minimum: 0 },
    due: { type: 'string', format: 'date' },
    people: { type: 'array', items: { $ref: '#/$defs/person' } },
    address: { $ref: '#/$defs/address' },
  },
  $defs: {
    person: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: { name: { type: 'string' }, email: { type: 'string', format: 'email' } },
    },
    address: {
      type: 'object',
      additionalProperties: false,
      required: ['city'],
      properties: { city: { type: 'string' } },
    },
  },
};
const protocolPath = {
  path: 'project/task',
  type: 'task',
  schemaUri: 'https://example.test/task',
  schema,
  dataFormats: ['application/json'],
  encrypted: true,
  immutable: false,
  parentPath: 'project',
  role: false,
  roles: ['project/editor'],
  tagsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { stage: { type: 'string', enum: ['idea', 'active'] } },
    required: ['stage'],
  },
  rules: { $size: { max: 16384 } },
  supported: true,
};
const parentPath = {
  ...protocolPath,
  path: 'project',
  type: 'project',
  parentPath: undefined,
  schema: { type: 'object', properties: { title: { type: 'string' } } },
  tagsSchema: undefined,
};

async function mockProtocolApi(
  page: Page,
  {
    authorized = true,
    pendingSave = false,
    chatAction = false,
    rawSchema = false,
    validationError = false,
    paginated = false,
  }: {
    authorized?: boolean;
    pendingSave?: boolean;
    chatAction?: boolean;
    rawSchema?: boolean;
    validationError?: boolean;
    paginated?: boolean;
  } = {},
) {
  await mockBrowserData(page, { did: 'did:jwk:owner' });
  let approved = authorized;
  let saves = 0;
  const durableRecords: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  if (chatAction) {
    const date = new Date().toISOString();
    durableRecords.conversation.push({
      id: 'legacy-conversation',
      title: 'Earlier prepared task',
      createdAt: date,
      updatedAt: date,
    });
    durableRecords.message.push({
      id: 'legacy-answer',
      conversationId: 'legacy-conversation',
      role: 'assistant',
      content: 'Review this earlier prepared task.',
      createdAt: date,
      actions: [
        {
          id: 'action-1',
          type: 'record_prepare',
          protocolId: 'project_v1',
          path: 'project/task',
          data: { name: 'From the conversation', priority: 'high' },
          parentContextId: 'parent-context',
          tags: { stage: 'idea' },
          title: 'Review task',
        },
      ],
    });
  }
  const calls: { path: string; method: string; body: any }[] = [];
  const detail = () => ({
    id: 'project_v1',
    label: 'Projects',
    description: 'Structured projects and tasks.',
    protocol: 'https://example.test/projects',
    source: 'imported',
    authorized: approved,
    installed: approved,
    definition: {
      protocol: 'https://example.test/projects',
      published: false,
      types: {
        project: { dataFormats: ['application/json'] },
        task: { schema: 'https://example.test/task', dataFormats: ['application/json'] },
      },
      structure: { project: { task: {} } },
    },
    schemas: { 'https://example.test/task': schema },
    paths: [parentPath, { ...protocolPath, schema: rawSchema ? undefined : protocolPath.schema }],
  });
  const records: any[] = [];
  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const req = route.request(),
        url = new URL(req.url()),
        path = url.pathname,
        method = req.method(),
        body = req.postDataJSON();
      calls.push({ path, method, body });
      const json = (value: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (/^\/api\/(conversations|memories|protocols)/.test(path))
        return json({ error: 'Data must go directly to the DWN.' }, 500);
      if (path === '/api/status')
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:owner',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
        });
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      const durable = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (durable) {
        const [, type, id] = durable;
        const collection = durableRecords[type];
        if (!collection) return json({ error: 'Unknown type' }, 404);
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const record = { ...body.data, id: type + '-' + (collection.length + 1) };
          collection.push(record);
          return json({ record });
        }
        if (method === 'PATCH') {
          const record = collection.find(item => item.id === id);
          Object.assign(record, body.changes);
          return json({ record });
        }
      }
      if (path === '/__dwn-test/memories') return json({ memories: [] });
      if (path === '/__dwn-test/conversations' && method === 'GET')
        return json({ conversations: durableRecords.conversation });
      if (path === '/__dwn-test/conversations/legacy-conversation/messages')
        return json({ messages: durableRecords.message });
      if (path === '/__dwn-test/conversations/legacy-conversation/runs') return json({ runs: [] });
      if (path === '/__dwn-test/conversations' && method === 'POST')
        return json({
          conversation: {
            id: 'chat-1',
            title: body.title,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        });
      if (path.endsWith('/messages') && method === 'POST')
        return json({
          message: { id: 'user-1', role: 'user', content: body.content, createdAt: new Date().toISOString() },
        });
      if (path === '/__dwn-test/protocols')
        return json({ protocols: [{ ...detail(), paths: ['project', 'project/task'] }] });
      if (path === '/__dwn-test/protocols/import') return json({ protocol: { ...detail(), id: 'project_v1' } });
      if (path === '/__dwn-test/protocols/project_v1/authorize') {
        approved = true;
        return json({ ok: true });
      }
      if (path === '/__dwn-test/protocols/project_v1') return json({ protocol: detail() });
      if (
        path === '/__dwn-test/protocols/project_v1/records' &&
        method === 'GET' &&
        paginated &&
        url.searchParams.get('path') === 'project/task'
      )
        return json({
          records: [
            {
              id: url.searchParams.has('cursor') ? 'second' : 'first',
              path: 'project/task',
              data: { name: url.searchParams.has('cursor') ? 'Second task' : 'First task' },
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              immutable: false,
            },
          ],
          incomplete: !url.searchParams.has('cursor'),
          ...(!url.searchParams.has('cursor') ? { nextCursor: 'opaque-page-two' } : {}),
        });
      if (path === '/__dwn-test/protocols/project_v1/records' && method === 'GET')
        return json({
          records:
            url.searchParams.get('path') === 'project'
              ? [
                  {
                    id: 'parent-record',
                    contextId: 'parent-context',
                    path: 'project',
                    data: { title: 'My parent project' },
                    dataFormat: 'application/json',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    encrypted: true,
                    immutable: false,
                  },
                ]
              : records,
        });
      if (path === '/__dwn-test/protocols/project_v1/records' && method === 'POST') {
        saves++;
        if (validationError && saves === 1)
          return json(
            {
              error: 'Correct the record fields.',
              issues: [{ path: '/data/name', message: 'must not be a reserved project name' }],
            },
            400,
          );
        if (pendingSave && saves === 1) return json({ committed: false, pending: true });
        const saved = {
          ...body,
          id: 'saved-task',
          contextId: 'parent-context/saved-task',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          encrypted: true,
          immutable: false,
        };
        records.push(saved);
        return json({ committed: true, record: saved });
      }
      if (path === '/api/inference' && chatAction) {
        const action = {
          id: 'action-1',
          type: 'record_prepare',
          protocolId: 'project_v1',
          path: 'project/task',
          data: { name: 'From the conversation', priority: 'high' },
          parentContextId: 'parent-context',
          tags: { stage: 'idea' },
          title: 'Review task',
        };
        const content = 'I prepared a task for you to review.';
        const result = {
          content,
          actions: [action],
          model: 'test/model',
          reasoningDetails: [],
          subagents: [],
          toolRuns: [],
          generationIds: [],
          durationMs: 100,
          finishReason: 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
        return route.fulfill({
          contentType: 'application/x-ndjson',
          body:
            [
              { type: 'delta', content },
              { type: 'action', action },
              { type: 'done', result },
            ]
              .map(event => JSON.stringify(event))
              .join('\n') + '\n',
        });
      }
      return json({ error: `Unmocked ${method} ${path}` }, 404);
    },
  );
  return { calls };
}
async function openData(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: 'Data', exact: true }).click();
  await page.getByRole('button', { name: 'Edit records', exact: true }).click();
  await page.getByRole('button', { name: /Projects.*Wallet access approved|Projects.*Imported definition/ }).click();
  await page.getByLabel('Record type', { exact: true }).selectOption('project/task');
  await page.getByRole('button', { name: 'New record', exact: true }).click();
}
async function fillRequired(page: Page) {
  await page.getByLabel('Project name', { exact: false }).fill('Cedar');
  await page.getByLabel('Priority', { exact: false }).selectOption('1');
  await page.getByLabel('Parent record', { exact: true }).selectOption('parent-context');
  await page.getByLabel('Stage', { exact: false }).selectOption('0');
}

test('renders generic nested schemas, arrays, enums, metadata and saves exact reviewed data', async ({
  page,
}, testInfo) => {
  const mock = await mockProtocolApi(page);
  await page.goto('/');
  await openData(page);
  await fillRequired(page);
  await page.getByLabel('Active', { exact: true }).selectOption('false');
  await page.getByLabel('Budget', { exact: true }).fill('12.5');
  await page.getByRole('button', { name: 'Add people item' }).click();
  await page
    .getByRole('group', { name: /^People 1/ })
    .getByLabel('Name', { exact: false })
    .fill('Alex');
  await page
    .getByRole('group', { name: /^People 1/ })
    .getByLabel('Email', { exact: true })
    .fill('alex@example.test');
  await page.getByRole('button', { name: 'Add address', exact: true }).click();
  await page.getByLabel('City', { exact: false }).fill('Boston');
  await page.getByText('Record metadata', { exact: true }).click();
  await page.getByLabel('Act using a protocol role').selectOption('project/editor');
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator('.protocol-workspace').evaluate(el => {
    el.scrollTop = 0;
  });
  await page.screenshot({ path: `/tmp/enbox-protocol-form-${testInfo.project.name}.png`, fullPage: true });
  await page.getByRole('button', { name: 'Save record', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Saved and confirmed');
  const sent = mock.calls.find(call => call.path.endsWith('/records') && call.method === 'POST')!.body;
  expect(sent.data).toEqual({
    name: 'Cedar',
    priority: 'high',
    active: false,
    budget: 12.5,
    people: [{ name: 'Alex', email: 'alex@example.test' }],
    address: { city: 'Boston' },
  });
  expect(sent).toMatchObject({
    path: 'project/task',
    parentContextId: 'parent-context',
    protocolRole: 'project/editor',
    tags: { stage: 'idea' },
  });
  expect(sent.idempotencyKey).toBeTruthy();
  await expect(page.getByText('Cedar', { exact: true })).toBeVisible();
});

test('preserves a prepared draft through additional wallet approval and saves only after explicit review', async ({
  page,
}) => {
  const mock = await mockProtocolApi(page, { authorized: false });
  await page.goto('/');
  await openData(page);
  await page.getByLabel('Project name', { exact: false }).fill('Retained draft');
  await page.getByLabel('Priority', { exact: false }).selectOption('0');
  await page.getByLabel('Parent context ID', { exact: false }).fill('parent-context');
  await page.getByLabel('Stage', { exact: false }).selectOption('1');
  await page.getByRole('button', { name: 'Approve access to save' }).click();
  await expect(page.getByRole('button', { name: 'Save record', exact: true })).toBeVisible();
  await expect(page.getByLabel('Project name', { exact: false })).toHaveValue('Retained draft');
  expect(mock.calls.filter(call => call.path.endsWith('/records') && call.method === 'POST')).toHaveLength(0);
  expect(mock.calls.some(call => call.path === '/__dwn-test/protocols/project_v1/authorize')).toBe(true);
  expect(mock.calls.some(call => /^\/api\/(conversations|memories|protocols)/.test(call.path))).toBe(false);
  await page.getByRole('button', { name: 'Save record', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Saved and confirmed');
});

test('retains the idempotency key for an unconfirmed save retry and blocks malformed JSON', async ({ page }) => {
  const mock = await mockProtocolApi(page, { pendingSave: true });
  await page.goto('/');
  await openData(page);
  await fillRequired(page);
  await page.getByRole('button', { name: 'JSON', exact: true }).click();
  await page.getByLabel('Record JSON', { exact: false }).fill('{');
  await page.getByRole('button', { name: 'Save record', exact: true }).click();
  expect(mock.calls.filter(call => call.path.endsWith('/records') && call.method === 'POST')).toHaveLength(0);
  await page.getByLabel('Record JSON', { exact: false }).fill('{"name":"Cedar","priority":"high"}');
  await page.getByRole('button', { name: 'Save record', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('still unconfirmed');
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect(page.getByLabel('Record JSON', { exact: false })).toBeDisabled();
  await page.getByRole('button', { name: 'Retry save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Saved and confirmed');
  const saves = mock.calls.filter(call => call.path.endsWith('/records') && call.method === 'POST');
  expect(saves).toHaveLength(2);
  expect(saves[0].body.idempotencyKey).toEqual(saves[1].body.idempotencyKey);
});

test('opens a chat-prepared record in the generic editor without committing it', async ({ page }) => {
  const mock = await mockProtocolApi(page, { chatAction: true });
  await page.goto('/');
  await page.locator('.app-shell').waitFor();
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: 'Earlier prepared task', exact: true }).click();
  await page.getByRole('button', { name: 'Edit in Your data', exact: true }).click();
  await expect(page.getByLabel('Project name', { exact: false })).toHaveValue('From the conversation');
  expect(mock.calls.filter(call => call.path.endsWith('/records') && call.method === 'POST')).toHaveLength(0);
});

test('imports a definition bundle and falls back to JSON when field schema is absent', async ({ page }) => {
  const mock = await mockProtocolApi(page, { rawSchema: true });
  await page.goto('/');
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: 'Data', exact: true }).click();
  await page.getByRole('button', { name: 'Edit records', exact: true }).click();
  await page.getByRole('button', { name: 'Import definition', exact: true }).click();
  const bundle = {
    definition: {
      protocol: 'https://example.test/projects',
      types: { task: { schema: 'https://example.test/task', dataFormats: ['application/json'] } },
      structure: { task: {} },
    },
    schemas: {},
  };
  await page.getByLabel('Protocol definition JSON').fill(JSON.stringify(bundle));
  await page.getByRole('button', { name: 'Read definition' }).click();
  await page.getByLabel('Record type', { exact: true }).selectOption('project/task');
  await page.getByRole('button', { name: 'New record', exact: true }).click();
  await expect(
    page.getByText('This definition has no bundled field schema. Enter JSON; protocol constraints still apply.'),
  ).toBeVisible();
  await expect(page.getByLabel('Record JSON', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Project name', { exact: false })).toHaveCount(0);
  expect(mock.calls.find(call => call.path === '/__dwn-test/protocols/import')?.body).toEqual(bundle);
});

test('shows server field errors and uses a new intent key when correcting a rejected save', async ({ page }) => {
  const mock = await mockProtocolApi(page, { validationError: true });
  await page.goto('/');
  await openData(page);
  await fillRequired(page);
  await page.getByRole('button', { name: 'Save record', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('/data/name');
  await expect(page.getByRole('alert')).toContainText('must not be a reserved project name');
  await page.getByLabel('Project name', { exact: false }).fill('New Cedar');
  await page.getByRole('button', { name: 'Save record', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Saved and confirmed');
  const saves = mock.calls.filter(call => call.path.endsWith('/records') && call.method === 'POST');
  expect(saves).toHaveLength(2);
  expect(saves[0].body.idempotencyKey).not.toEqual(saves[1].body.idempotencyKey);
});

test('loads the next bounded record page without losing the first page', async ({ page }) => {
  await mockProtocolApi(page, { paginated: true });
  await page.goto('/');
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: 'Data', exact: true }).click();
  await page.getByRole('button', { name: 'Edit records', exact: true }).click();
  await page.getByRole('button', { name: /Projects.*Wallet access approved/ }).click();
  await page.getByLabel('Record type', { exact: true }).selectOption('project/task');
  await expect(page.getByText('First task', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Load more records' }).click();
  await expect(page.getByText('Second task', { exact: true })).toBeVisible();
  await expect(page.getByText('First task', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load more records' })).toHaveCount(0);
});

test('restores an earlier prepared module record after a wallet redirect without saving it automatically', async ({
  page,
}) => {
  await mockBrowserData(page, { did: 'did:jwk:owner' });
  let approved = false;
  const savedRecords: any[] = [];
  const warrantySchema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['applianceName', 'price'],
    properties: {
      applianceName: { type: 'string', maxLength: 4000, description: 'Appliance name' },
      price: { type: 'number', description: 'Purchase price' },
      notes: { type: 'string', maxLength: 4000, description: 'Optional personal notes' },
    },
  };
  const warrantyDetail = () => ({
    id: 'home_warranties_v1',
    label: 'Home Warranties',
    description: 'Track home appliances and warranties.',
    protocol: 'https://enbox.id/modules/custom/home-warranties/v1',
    source: 'imported',
    authorized: approved,
    installed: approved,
    definition: {
      module: 'https://enbox.id/modules/custom/home-warranties/v1',
      published: false,
      types: {
        appliance: {
          schema: 'https://enbox.id/schemas/custom/home-warranties/appliance/v1',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: { appliance: { $size: { max: 65536 } } },
    },
    schemas: { 'https://enbox.id/schemas/custom/home-warranties/appliance/v1': warrantySchema },
    paths: [
      {
        path: 'appliance',
        type: 'appliance',
        schemaUri: 'https://enbox.id/schemas/custom/home-warranties/appliance/v1',
        schema: warrantySchema,
        dataFormats: ['application/json'],
        encrypted: true,
        immutable: false,
        role: false,
        roles: [],
        rules: { $size: { max: 65536 } },
        supported: true,
      },
    ],
  });

  const durableRecords: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const req = route.request(),
        url = new URL(req.url()),
        path = url.pathname,
        method = req.method(),
        body = req.postDataJSON();
      const json = (value: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (path === '/api/status')
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:owner',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
        });
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      const durable = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (durable) {
        const [, type, id] = durable;
        const collection = durableRecords[type];
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const record = { ...body.data, id: type + '-' + (collection.length + 1) };
          collection.push(record);
          return json({ record });
        }
        if (method === 'PATCH') {
          const record = collection.find(item => item.id === id);
          Object.assign(record, body.changes);
          return json({ record });
        }
      }
      if (path === '/__dwn-test/memories') return json({ memories: [] });
      if (path === '/__dwn-test/conversations' && method === 'GET')
        return json({ conversations: durableRecords.conversation });
      const convData = /^\/__dwn-test\/conversations\/([^/]+)\/(messages|runs)$/.exec(path);
      if (convData) {
        const [, cid, k] = convData;
        return json({
          [k]: durableRecords[k === 'messages' ? 'message' : 'run'].filter(item => item.conversationId === cid),
        });
      }
      if (path === '/__dwn-test/protocols') return json({ protocols: [{ ...warrantyDetail(), paths: ['appliance'] }] });
      if (path === '/__dwn-test/protocols/import') return json({ protocol: warrantyDetail() });
      if (path === '/__dwn-test/protocols/home_warranties_v1') return json({ protocol: warrantyDetail() });
      if (path === '/__dwn-test/protocols/home_warranties_v1/authorize') {
        approved = true;
        return json({ ok: true });
      }
      if (path === '/__dwn-test/protocols/home_warranties_v1/records' && method === 'GET')
        return json({ records: savedRecords });
      if (path === '/__dwn-test/protocols/home_warranties_v1/records' && method === 'POST') {
        const saved = {
          ...body,
          id: 'appliance-1',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          encrypted: true,
          immutable: false,
        };
        savedRecords.push(saved);
        return json({ committed: true, record: saved });
      }
      return json({ error: `Unmocked ${method} ${path}` }, 404);
    },
  );

  await page.goto('/');
  await page.locator('.app-shell').waitFor();
  await page.evaluate(async () => {
    const client = '/src/enbox-client.ts',
      workflow = '/src/record-workflow.ts';
    const { browserData } = await import(client);
    const { savePendingRecordWorkflow } = await import(workflow);
    await savePendingRecordWorkflow(browserData, {
      ownerDid: 'did:jwk:owner',
      protocolId: 'home_warranties_v1',
      protocolLabel: 'Home Warranties',
      draft: {
        path: 'appliance',
        data: { applianceName: 'Bosch Dishwasher', price: 849, notes: 'Bought today' },
        dataFormat: 'application/json',
        idempotencyKey: 'bosch-init-1',
      },
      status: 'awaiting-wallet',
    });
  });
  approved = true;
  await page.reload();

  // Auto-resumes directly into ProtocolPanel with Bosch Dishwasher pre-filled!
  await expect(page.getByLabel('Appliance Name', { exact: false })).toHaveValue('Bosch Dishwasher');
  await expect(page.getByLabel('Price', { exact: false })).toHaveValue('849');
  expect(savedRecords).toHaveLength(0);

  // User clicks Save record -> commits once and deletes the workflow secret from session storage
  await page.getByRole('button', { name: 'Save record', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Saved and confirmed');
  expect(savedRecords).toHaveLength(1);
  expect(savedRecords[0].data).toEqual({ applianceName: 'Bosch Dishwasher', price: 849, notes: 'Bought today' });
  const remainingSecret = await page.evaluate(() =>
    sessionStorage.getItem('enbox:mock-workflow:did:jwk:owner:pending-record-workflow'),
  );
  expect(remainingSecret).toBeNull();
});

test('one canonical module gallery opens Tasks with wallet approval', async ({ page }) => {
  await mockProtocolApi(page);
  let approvals = 0;
  const uri = 'https://enbox.id/modules/tasks/v1';
  const summary = () => ({
    id: 'tasks',
    protocol: uri,
    label: 'Tasks',
    description: '',
    source: 'catalog',
    authorized: approvals > 0,
    installed: approvals ? true : null,
  });
  await page.route('**/__dwn-test/protocols', route =>
    route.fulfill({ json: { protocols: [{ ...summary(), paths: ['task'] }] } }),
  );
  await page.route('**/__dwn-test/protocols/tasks', route =>
    route.fulfill({
      json: {
        protocol: {
          ...summary(),
          definition: { module: uri },
          schemas: {},
          paths: [{ ...parentPath, path: 'task', type: 'task' }],
        },
      },
    }),
  );
  await page.route('**/__dwn-test/protocols/tasks/authorize', route => {
    approvals++;
    return route.fulfill({ json: {} });
  });
  await page.route('**/__dwn-test/protocols/tasks/records?**', route => route.fulfill({ json: { records: [] } }));
  await page.goto('/');
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: 'Data', exact: true }).click();
  await page.getByRole('button', { name: 'Edit records', exact: true }).click();

  const packsGallery = page.getByTestId('starter-module-packs');
  await expect(packsGallery).toBeVisible();
  // The same generated IDs appear exactly once, including one entry for all government identity documents.
  const cards = packsGallery.locator('article[data-testid]');
  await expect(cards).toHaveCount(directory.length);
  const ids = await cards.evaluateAll(nodes =>
    nodes.map(node => node.getAttribute('data-testid')!.slice('starter-pack-'.length)),
  );
  expect(ids.sort()).toEqual(directory.map(bundle => bundle.id).sort());
  await expect(packsGallery.getByTestId('starter-pack-identity-documents')).toHaveCount(1);
  await expect(packsGallery.getByText('Driver’s license', { exact: true })).toHaveCount(0);
  const tasksCard = packsGallery.getByTestId('starter-pack-tasks');
  await expect(tasksCard).toContainText('Tasks');
  await expect(tasksCard).toContainText('Available');
  await tasksCard.getByRole('button', { name: 'Allow access' }).click();

  await expect(tasksCard.getByRole('button', { name: 'Open module' })).toBeVisible();
  expect(approvals).toBe(1);
  await expect(tasksCard).toContainText('Installed');
  await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible();
  await expect(page.getByText('Encrypted records')).toBeVisible();
});
