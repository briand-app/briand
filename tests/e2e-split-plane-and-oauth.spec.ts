import { test, expect, type Page } from '@playwright/test';
import { canonicalProposalSignBytes, generateEd25519KeyPair, toBase64Url } from '@briand/shared/capability-contract';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { protocolPaths } from '@briand/shared/record-schema';
import { mockBrowserData } from './browser-data-mock';

async function signWorkerProposal(
  input: Parameters<typeof canonicalProposalSignBytes>[0],
  privateKeyJwk: JsonWebKey,
): Promise<string> {
  const privKey = await crypto.subtle.importKey('jwk', privateKeyJwk, { name: 'Ed25519' }, false, ['sign']);
  const sig = new Uint8Array(
    await crypto.subtle.sign('Ed25519', privKey, canonicalProposalSignBytes(input) as BufferSource),
  );
  return toBase64Url(sig);
}

const ts = '2026-11-11T12:00:00.000Z';

async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
}

test('ConnectorPanel confirms & dismisses server-staged MCP proposals, saves & dismisses prepared module drafts, and enrolls a tool via Enbox Wallet PIN', async ({
  page,
}) => {
  await mockBrowserData(page, { connected: true, bitemporal: true });

  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    purge: [],
    memory: [],
  };

  const connectors: any[] = [
    {
      entryId: 'conn-claude-verified',
      ownerDid: 'did:jwk:user',
      parentSpiffeId: 'spiffe://enbox.id/owner/abc123/coordinator/cloud',
      spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
      clientId: 'cimd-claude.ai-11223344',
      displayName: 'Claude',
      verifiedOrigin: 'https://claude.ai',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI, 'https://enbox.id/protocols/home-inventory/v1'],
      allowedMemoryScopes: ['decision', 'preference', 'fact'],
      allowedCapabilities: ['inference', 'validator'],
      fidesPolicy: { allowWithPrivateDwnTaint: true, taintAdded: ['untrusted-external'] },
      grantGeneration: 1,
      defaultTtlSeconds: 300,
      createdAt: ts,
      updatedAt: ts,
    },
  ];

  const serverProposals: any[] = [
    {
      proposalId: 'srv-prop-confirm-1',
      status: 'pending',
      memory: {
        id: 'mem-staged-confirm-1',
        content: 'Adopt per-user Fly Machines with bubblewrap isolation for worker execution.',
        category: 'decision',
        kind: 'decision',
        status: 'unreviewed',
        originClass: 'agent',
        provenance: {
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
          workloadKind: 'connector',
          originClass: 'agent',
          clientId: 'cimd-claude.ai-11223344',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
          taintLabels: ['untrusted-external'],
          recordedAt: ts,
        },
        createdAt: ts,
        updatedAt: ts,
      },
    },
    {
      proposalId: 'srv-prop-dismiss-2',
      status: 'pending',
      memory: {
        id: 'mem-staged-dismiss-2',
        content: 'Store plaintext worker private keys in shared gateway memory.',
        category: 'decision',
        kind: 'decision',
        status: 'unreviewed',
        originClass: 'agent',
        provenance: {
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
          workloadKind: 'connector',
          originClass: 'agent',
          clientId: 'cimd-claude.ai-11223344',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
          taintLabels: ['untrusted-external'],
          recordedAt: ts,
        },
        createdAt: ts,
        updatedAt: ts,
      },
    },
  ];

  const preparedDrafts: any[] = [
    {
      draftId: 'draft-save-1',
      entryId: 'conn-claude-verified',
      actorSpiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
      idempotencyKey: 'mcp_draft_home_inv_0001',
      protocol: 'https://enbox.id/protocols/home-inventory/v1',
      path: 'item',
      data: { name: 'Synology NAS Backup Unit', room: 'Office', valueUsd: 650 },
      status: 'pending',
      createdAt: ts,
    },
    {
      draftId: 'draft-dismiss-2',
      entryId: 'conn-claude-verified',
      actorSpiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
      idempotencyKey: 'mcp_draft_home_inv_0002',
      protocol: 'https://enbox.id/protocols/home-inventory/v1',
      path: 'item',
      data: { name: 'Duplicate Unneeded Item', room: 'Garage', valueUsd: 10 },
      status: 'pending',
      createdAt: ts,
    },
  ];

  const proposalVerdicts: Array<{ proposalId: string; verdict: string; committedRecordId?: string }> = [];
  let inventoryApprovals = 0;
  const draftVerdicts: Array<{ draftId: string; verdict: string; committedRecordId?: string }> = [];
  const savedProtocolRecords: Array<{ protocolId: string; body: any }> = [];
  const enrollEvents: Array<{ step: string; payload: any }> = [];
  let enrollStatusCalls = 0;

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      const body = req.postDataJSON();
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

      if (path === '/api/status') {
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
        });
      }
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      const durable = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (durable) {
        const [, type, id] = durable;
        const collection = (records[type] ??= []);
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const rec = { ...body.data, id: `dwn-${type}-${collection.length + 1}` };
          collection.push(rec);
          return json({ record: rec }, 201);
        }
        if (method === 'PATCH') {
          const rec = collection.find(item => item.id === id);
          if (rec) Object.assign(rec, body.changes);
          return json({ record: rec });
        }
      }
      if (path === '/__dwn-test/conversations' && method === 'GET') {
        return json({ conversations: records.conversation });
      }
      if (path === '/__dwn-test/memories' && method === 'GET') {
        return json({ memories: records.memory });
      }
      if (path === '/__dwn-test/protocols' && method === 'GET') {
        return json({
          protocols: [
            {
              id: 'home-inventory',
              protocol: 'https://enbox.id/protocols/home-inventory/v1',
              authorized: true,
            },
          ],
        });
      }
      if (path === '/__dwn-test/protocols/home-inventory' && method === 'GET') {
        return json({
          protocol: {
            id: 'home-inventory',
            authorized: inventoryApprovals > 1,
            writable: inventoryApprovals > 1,
            installed: inventoryApprovals > 1 ? true : null,
            paths: [
              {
                path: 'item',
                supported: true,
                schema: {
                  type: 'object',
                  properties: { name: { type: 'string' }, room: { type: 'string' }, valueUsd: { type: 'number' } },
                },
              },
            ],
          },
        });
      }
      if (path === '/__dwn-test/protocols/home-inventory/authorize' && method === 'POST') {
        inventoryApprovals++;
        return inventoryApprovals === 1 ? json({ error: 'Wallet approval was declined.' }, 403) : json({});
      }
      const protoSave = /^\/__dwn-test\/protocols\/([^/]+)\/records$/.exec(path);
      if (protoSave && method === 'POST') {
        const protocolId = decodeURIComponent(protoSave[1]);
        savedProtocolRecords.push({ protocolId, body });
        return json({
          committed: true,
          record: { id: `dwn-proto-${savedProtocolRecords.length}` },
        });
      }

      if (path === '/api/connectors' && method === 'GET') {
        return json({
          connectors,
          serverProposals,
          preparedDrafts,
        });
      }

      const propVerdictMatch = /^\/api\/connectors\/proposals\/([^/]+)\/verdict$/.exec(path);
      if (propVerdictMatch && method === 'POST') {
        const proposalId = decodeURIComponent(propVerdictMatch[1]);
        proposalVerdicts.push({ proposalId, ...body });
        const target = serverProposals.find(p => p.proposalId === proposalId);
        if (target) target.status = body.verdict;
        return json({ proposal: target });
      }

      const draftVerdictMatch = /^\/api\/connectors\/drafts\/([^/]+)\/verdict$/.exec(path);
      if (draftVerdictMatch && method === 'POST') {
        const draftId = decodeURIComponent(draftVerdictMatch[1]);
        draftVerdicts.push({ draftId, ...body });
        const target = preparedDrafts.find(d => d.draftId === draftId);
        if (target) target.status = body.verdict;
        return json({ draft: target });
      }

      if (path === '/api/connectors/enroll/start' && method === 'POST') {
        enrollEvents.push({ step: 'start', payload: body });
        return json(
          {
            transactionId: 'tx-wallet-enroll-1',
            walletUri:
              'https://enbox-wallet.pages.dev/connect#request_uri=https%3A%2F%2Fenbox.id%2Fwallet%2Fconnect%2Fauthorize%2Fhandle-1.jwt&encryption_key=encKeyBase64Url123',
            requestUri: 'https://enbox.id/wallet/connect/authorize/handle-1.jwt',
            expiresAt: '2099-01-01T00:00:00Z',
          },
          201,
        );
      }

      if (path === '/api/connectors/enroll/tx-wallet-enroll-1/status' && method === 'GET') {
        enrollStatusCalls += 1;
        return json({
          transactionId: 'tx-wallet-enroll-1',
          status: enrollStatusCalls >= 2 ? 'callback_received' : 'awaiting_wallet',
          hasWalletResponse: enrollStatusCalls >= 2,
          verificationSymbols: [
            { id: 0, emoji: '🦊', label: 'Fox' },
            { id: 1, emoji: '🚀', label: 'Rocket' },
            { id: 2, emoji: '🎸', label: 'Guitar' },
          ],
          expiresAt: '2099-01-01T00:00:00Z',
        });
      }

      if (path === '/api/connectors/enroll/verify' && method === 'POST') {
        enrollEvents.push({ step: 'verify', payload: body });
        if (body.transactionId !== 'tx-wallet-enroll-1') {
          return json({ error: 'Unknown wallet transaction.' }, 404);
        }
        const enrolled = {
          entryId: 'conn-codex-cli',
          ownerDid: 'did:jwk:user',
          parentSpiffeId: 'spiffe://enbox.id/owner/abc123/coordinator/cloud',
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/codex-cli',
          clientId: 'codex-cli',
          displayName: 'Codex CLI',
          allowedProtocols: [ASSISTANT_PROTOCOL_URI],
          allowedMemoryScopes: ['decision', 'preference', 'fact', 'session'],
          allowedCapabilities: ['inference', 'validator'],
          fidesPolicy: { allowWithPrivateDwnTaint: true, taintAdded: ['untrusted-external'] },
          grantGeneration: 1,
          defaultTtlSeconds: 300,
          createdAt: ts,
          updatedAt: ts,
        };
        connectors.unshift(enrolled);
        return json({ connector: enrolled });
      }

      return json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  );

  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();

  // 1. Confirm first server-staged MCP proposal -> commits to browser DWN + records confirmed verdict
  const confirmCard = panel.getByTestId('suggestion-card-mem-staged-confirm-1');
  await expect(confirmCard).toContainText(
    'Adopt per-user Fly Machines with bubblewrap isolation for worker execution.',
  );
  await confirmCard.getByRole('button', { name: 'Confirm' }).click();
  await expect(confirmCard).toHaveCount(0);

  expect(records.memory).toHaveLength(1);
  expect(records.memory[0].content).toBe('Adopt per-user Fly Machines with bubblewrap isolation for worker execution.');
  expect(records.memory[0].status).toBe('confirmed');
  expect(records.memory[0].originClass).toBe('agent');
  expect(proposalVerdicts).toEqual([
    {
      proposalId: 'srv-prop-confirm-1',
      verdict: 'confirmed',
      committedRecordId: 'dwn-memory-1',
    },
  ]);

  // 2. Dismiss second server-staged MCP proposal -> never writes to browser DWN
  const dismissCard = panel.getByTestId('suggestion-card-mem-staged-dismiss-2');
  await expect(dismissCard).toContainText('Store plaintext worker private keys in shared gateway memory.');
  await dismissCard.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dismissCard).toHaveCount(0);

  expect(records.memory).toHaveLength(1);
  expect(proposalVerdicts).toHaveLength(2);
  expect(proposalVerdicts[1]).toEqual({
    proposalId: 'srv-prop-dismiss-2',
    verdict: 'dismissed',
  });

  // 3. Save first prepared module draft -> saves to browser protocol store + records confirmed verdict
  const saveDraftCard = panel.getByTestId('draft-card-draft-save-1');
  await expect(saveDraftCard).toContainText('home inventory · item');
  await expect(saveDraftCard).toContainText('Synology NAS Backup Unit');
  await saveDraftCard.getByRole('button', { name: 'Save draft' }).click();
  await expect(panel).toContainText('Wallet approval was declined.');
  expect(inventoryApprovals).toBe(1);
  expect(savedProtocolRecords).toHaveLength(0);
  await saveDraftCard.getByRole('button', { name: 'Save draft' }).click();
  await expect(saveDraftCard).toHaveCount(0);

  expect(savedProtocolRecords).toHaveLength(1);
  expect(savedProtocolRecords[0].protocolId).toBe('home-inventory');
  expect(savedProtocolRecords[0].body.path).toBe('item');
  expect(savedProtocolRecords[0].body.data.name).toBe('Synology NAS Backup Unit');
  expect(draftVerdicts).toEqual([
    {
      draftId: 'draft-save-1',
      verdict: 'confirmed',
      committedRecordId: 'dwn-proto-1',
    },
  ]);

  // 4. Dismiss second prepared module draft -> records dismissed verdict without saving to browser DWN
  const dismissDraftCard = panel.getByTestId('draft-card-draft-dismiss-2');
  await dismissDraftCard.getByRole('button', { name: 'Dismiss draft' }).click();
  await expect(dismissDraftCard).toHaveCount(0);
  expect(savedProtocolRecords).toHaveLength(1);
  expect(draftVerdicts).toHaveLength(2);
  expect(draftVerdicts[1]).toEqual({
    draftId: 'draft-dismiss-2',
    verdict: 'dismissed',
  });

  // 5. Enroll a new external tool via Enbox Wallet fragment URI + SAS 3-symbol verification
  await panel.getByRole('button', { name: 'Approve new tool with Enbox Wallet' }).click();
  await panel.getByLabel('Tool client ID').fill('codex-cli');
  await panel.getByLabel('Tool display name').fill('Codex CLI');
  await panel.getByRole('button', { name: 'Start wallet approval' }).click();

  const walletLink = panel.getByRole('link', { name: 'Open Enbox Wallet' });
  await expect(walletLink).toBeVisible();
  const href = await walletLink.getAttribute('href');
  expect(href).toContain('#request_uri=');
  expect(href).toContain('encryption_key=');
  expect(href).not.toContain('?request_uri=');

  const symbolsList = panel.getByRole('list', { name: 'Verification symbols' });
  await expect(symbolsList).toBeVisible();
  await expect(symbolsList).toContainText('Fox');
  await expect(symbolsList).toContainText('Rocket');
  await expect(symbolsList).toContainText('Guitar');

  const codexCard = panel.getByTestId('connector-card-codex-cli');
  await expect(codexCard).toBeVisible();
  await expect(codexCard).toContainText('Codex CLI');
  expect(enrollEvents).toMatchObject([
    { step: 'start', payload: { clientId: 'codex-cli', displayName: 'Codex CLI' } },
    { step: 'verify', payload: { transactionId: 'tx-wallet-enroll-1' } },
  ]);
});

test('Unified InboxPanel aggregates worker proposals, connector suggestions, module drafts, and unreviewed memories with taint-aware verification', async ({
  page,
}) => {
  await mockBrowserData(page, { connected: true, bitemporal: true });
  const tasks = PROTOCOL_CATALOG.find(bundle => bundle.id === 'tasks')!;
  const taskModule = {
    ...tasks,
    protocol: tasks.definition.module,
    authorized: true,
    writable: true,
    installed: true,
    paths: protocolPaths(tasks),
  };

  // Mint a real self-certifying did:jwk worker identity so BrowserWorkersClient verifies Ed25519 signatures end-to-end
  const workerKeys = await generateEd25519KeyPair();
  const canonicalPub = {
    crv: 'Ed25519' as const,
    kty: 'OKP' as const,
    x: String(workerKeys.publicKeyJwk.x),
  };
  const workerDid = `did:jwk:${toBase64Url(new TextEncoder().encode(JSON.stringify(canonicalPub)))}`;

  const cleanWorkerData = {
    content: 'Clean cron-generated weekly engineering summary.',
    category: 'planning',
    kind: 'fact',
  };
  const cleanWorkerSig = await signWorkerProposal(
    {
      proposalId: 'wp-clean-1',
      runId: 'run-cron-1',
      workerDid,
      slotIndex: 1,
      targetProtocol: ASSISTANT_PROTOCOL_URI,
      targetPath: 'memory',
      recordData: cleanWorkerData,
    },
    workerKeys.privateKeyJwk,
  );

  const webhookWorkerData = {
    content: 'External webhook alert: dependency security patch v2.4.1 published.',
    category: 'project',
    kind: 'fact',
  };
  const webhookWorkerSig = await signWorkerProposal(
    {
      proposalId: 'wp-webhook-2',
      runId: 'run-hook-2',
      workerDid,
      slotIndex: 1,
      targetProtocol: ASSISTANT_PROTOCOL_URI,
      targetPath: 'memory',
      recordData: webhookWorkerData,
    },
    workerKeys.privateKeyJwk,
  );

  // A proposal that claims the escrowed worker DID but is signed by a different key. It has no
  // `untrusted-external` taint, so it is batch-eligible, and must fail real verification without
  // stopping the rest of the batch.
  const forgerKeys = await generateEd25519KeyPair();
  const forgedWorkerData = {
    content: 'Forged note that must never reach the vault.',
    category: 'planning',
    kind: 'fact',
  };
  const forgedWorkerSig = await signWorkerProposal(
    {
      proposalId: 'wp-forged-0',
      runId: 'run-forged-0',
      workerDid,
      slotIndex: 1,
      targetProtocol: ASSISTANT_PROTOCOL_URI,
      targetPath: 'memory',
      recordData: forgedWorkerData,
    },
    forgerKeys.privateKeyJwk,
  );

  const workerProposals: any[] = [
    {
      schemaVersion: 1,
      id: 'wp-forged-0',
      proposalId: 'wp-forged-0',
      runId: 'run-forged-0',
      slotIndex: 1,
      workerDid,
      workerName: 'Atlas',
      title: 'Forged Planning Note',
      summary: 'Signed with a key that does not match the escrowed worker identity.',
      targetProtocol: ASSISTANT_PROTOCOL_URI,
      targetPath: 'memory',
      recordData: forgedWorkerData,
      taintLabels: ['private-dwn'],
      workerSignature: forgedWorkerSig,
      status: 'pending',
      createdAt: ts,
    },
    {
      schemaVersion: 1,
      id: 'wp-clean-1',
      proposalId: 'wp-clean-1',
      runId: 'run-cron-1',
      slotIndex: 1,
      workerDid,
      workerName: 'Atlas',
      title: 'Weekly Engineering Summary',
      summary: 'Cron digest from clean private context.',
      targetProtocol: ASSISTANT_PROTOCOL_URI,
      targetPath: 'memory',
      recordData: cleanWorkerData,
      taintLabels: ['private-dwn'],
      workerSignature: cleanWorkerSig,
      workerPublicKeyJwk: canonicalPub,
      status: 'pending',
      createdAt: ts,
    },
    {
      schemaVersion: 1,
      id: 'wp-webhook-2',
      proposalId: 'wp-webhook-2',
      runId: 'run-hook-2',
      slotIndex: 1,
      workerDid,
      workerName: 'Atlas',
      title: 'Inbound Webhook Security Advisory',
      summary: 'Staged from authenticated external webhook.',
      targetProtocol: ASSISTANT_PROTOCOL_URI,
      targetPath: 'memory',
      recordData: webhookWorkerData,
      taintLabels: ['untrusted-external'],
      workerSignature: webhookWorkerSig,
      workerPublicKeyJwk: canonicalPub,
      status: 'pending',
      createdAt: ts,
    },
  ];

  const serverProposals: any[] = [
    {
      proposalId: 'conn-prop-1',
      status: 'pending',
      memory: {
        id: 'mem-conn-1',
        content: 'Standardize API pagination cursors on opaque base64url tokens.',
        category: 'decision',
        kind: 'decision',
        status: 'unreviewed',
        originClass: 'agent',
        provenance: {
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
          workloadKind: 'connector',
          originClass: 'agent',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
          recordedAt: ts,
        },
        createdAt: ts,
        updatedAt: ts,
      },
    },
  ];

  const preparedDrafts: any[] = [
    {
      draftId: 'mod-draft-1',
      entryId: 'conn-claude-verified',
      actorSpiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
      idempotencyKey: 'mcp_draft_tasks_00001',
      protocol: taskModule.protocol,
      path: 'task',
      data: { title: 'Audit webhook HMAC rotation', state: 'todo' },
      status: 'pending',
      createdAt: ts,
    },
  ];

  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    purge: [],
    memory: [],
    worker: [
      {
        schemaVersion: 1,
        slotIndex: 1,
        workerDid,
        name: 'Atlas',
        role: 'Research Specialist',
        specialty: 'Research Specialist',
        portableIdentity: { publicKeys: [{ ...canonicalPub, kid: `${workerDid}#0`, alg: 'EdDSA' }] },
        dwnEndpoints: [],
        activeGrantIds: [],
        status: 'proposal_ready',
        createdAt: ts,
        updatedAt: ts,
      },
    ],
  };

  const savedProtocolRecords: any[] = [];

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      const body = req.postDataJSON();
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

      if (path === '/api/status') {
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
        });
      }
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      const durable = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (durable) {
        const [, type, id] = durable;
        const collection = (records[type] ??= []);
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const rec = { ...body.data, id: `dwn-${type}-${collection.length + 1}` };
          collection.push(rec);
          return json({ record: rec }, 201);
        }
        if (method === 'PATCH') {
          const rec = collection.find(item => item.id === id);
          if (rec) Object.assign(rec, body.changes);
          return json({ record: rec });
        }
      }
      if (path === '/__dwn-test/conversations') return json({ conversations: [] });
      if (path === '/__dwn-test/memories') return json({ memories: records.memory });
      if (path === '/__dwn-test/protocols' && method === 'GET') {
        return json({ protocols: [{ ...taskModule, paths: taskModule.paths.map(path => path.path) }] });
      }
      if (path === '/__dwn-test/protocols/' + taskModule.id && method === 'GET') {
        return json({ protocol: taskModule });
      }
      if (path === '/__dwn-test/protocols/' + taskModule.id + '/records' && method === 'POST') {
        savedProtocolRecords.push(body);
        return json({ committed: true, record: { id: `task-rec-${savedProtocolRecords.length}` } });
      }
      if (path === '/api/fleet/proposals' && method === 'GET') {
        return json({ proposals: workerProposals.filter(p => p.status === 'pending') });
      }
      if (path === '/api/connectors' && method === 'GET') {
        return json({ connectors: [], serverProposals, preparedDrafts });
      }
      const workerVerdict = /^\/api\/fleet\/workers\/(\d+)\/proposals\/([^/]+)\/verdict$/.exec(path);
      if (workerVerdict && method === 'POST') {
        const propId = decodeURIComponent(workerVerdict[2]);
        const found = workerProposals.find(p => p.proposalId === propId);
        if (found) found.status = body.status;
        return json({
          proposal: found,
          node: { slot: { slotIndex: 1, workerDid }, proposals: workerProposals },
          overview: { workers: [] },
        });
      }
      const connVerdict = /^\/api\/connectors\/proposals\/([^/]+)\/verdict$/.exec(path);
      if (connVerdict && method === 'POST') {
        const propId = decodeURIComponent(connVerdict[1]);
        const found = serverProposals.find(p => p.proposalId === propId);
        if (found) found.status = body.verdict;
        return json({ proposal: found });
      }
      const draftVerdict = /^\/api\/connectors\/drafts\/([^/]+)\/verdict$/.exec(path);
      if (draftVerdict && method === 'POST') {
        const draftId = decodeURIComponent(draftVerdict[1]);
        const found = preparedDrafts.find(d => d.draftId === draftId);
        if (found) found.status = body.verdict;
        return json({ draft: found });
      }

      return json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  );

  await page.goto('/');
  await openNavigation(page);

  // Sidebar live Inbox badge reflects all 5 pending items (3 worker + 1 connector + 1 module draft)
  await expect(page.getByTestId('sidebar-inbox-count')).toHaveText('5');
  await page
    .locator('.sidebar')
    .getByRole('button', { name: /^Inbox/ })
    .click();

  // Remote items open the connected-tools section automatically.
  await expect(
    page.locator('details.legacy-review', { hasText: 'From connected tools and earlier sessions' }),
  ).toHaveAttribute('open', '');
  const inbox = page.getByRole('region', { name: 'Review Inbox' });
  await expect(inbox).toBeVisible();
  await expect(inbox.getByRole('tab', { name: 'All (5)' })).toBeVisible();
  await expect(inbox.getByRole('tab', { name: 'Briefings (3)' })).toBeVisible();
  await expect(inbox.getByRole('tab', { name: 'Connected Tools (1)' })).toBeVisible();
  await expect(inbox.getByRole('tab', { name: 'Module Drafts (1)' })).toBeVisible();

  // The batch only covers signed worker proposals without the `untrusted-external` taint. Connector
  // suggestions and prepared module drafts carry no worker signature and always need individual review.
  const batchBtn = inbox.getByTestId('inbox-approve-all-verified');
  await expect(batchBtn).toHaveText(/Save all briefings \(2\)/);
  await batchBtn.click();

  // The forged proposal fails real Ed25519 verification, but the batch continues and still reports progress
  await expect(inbox.getByRole('status')).toContainText(
    'Approved 1 signed worker proposal. 1 could not be verified and was left for review.',
  );
  await expect(inbox.getByRole('alert')).toContainText('Refusing to commit worker proposal');
  expect(records.memory).toHaveLength(1);
  expect(records.memory[0].content).toBe(cleanWorkerData.content);
  expect(savedProtocolRecords).toHaveLength(0);
  expect(workerProposals.find(p => p.proposalId === 'wp-forged-0')?.status).toBe('pending');

  // Forged, untrusted-external, connector, and draft items all remain for explicit human review
  await expect(inbox.getByTestId('inbox-worker-proposal-wp-clean-1')).toHaveCount(0);
  const forgedCard = inbox.getByTestId('inbox-worker-proposal-wp-forged-0');
  await expect(forgedCard).toBeVisible();
  const connectorCard = inbox.getByTestId('inbox-connector-proposal-conn-prop-1');
  await expect(connectorCard).toBeVisible();
  const draftCard = inbox.getByTestId('inbox-module-draft-mod-draft-1');
  await expect(draftCard).toBeVisible();
  const webhookCard = inbox.getByTestId('inbox-worker-proposal-wp-webhook-2');
  await expect(webhookCard).toBeVisible();
  expect(workerProposals.find(item => item.proposalId === 'wp-webhook-2')?.status).toBe('pending');

  // Explicitly approve the external webhook proposal -> verifies Ed25519 signature and writes to DWN
  await webhookCard.getByRole('button', { name: 'Save to My Data' }).click();
  await expect(webhookCard).toHaveCount(0);
  expect(records.memory).toHaveLength(2);

  // Individually review the connector suggestion and the prepared module draft
  await connectorCard.getByRole('button', { name: 'Approve & Save' }).click();
  await expect(connectorCard).toHaveCount(0);
  expect(records.memory).toHaveLength(3);
  await draftCard.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(draftCard).toHaveCount(0);
  expect(savedProtocolRecords).toHaveLength(1);
  expect(savedProtocolRecords[0].data.title).toBe('Audit webhook HMAC rotation');
  expect(savedProtocolRecords[0].data.state).toBe('todo');

  // Dismissing the forged proposal (never written to the vault) empties the queue, so its section goes away
  await forgedCard.getByRole('button', { name: 'Done / Dismiss' }).click();
  await expect(
    page.locator('details.legacy-review', { hasText: 'From connected tools and earlier sessions' }),
  ).toHaveCount(0);
  expect(workerProposals.find(p => p.proposalId === 'wp-forged-0')?.status).toBe('rejected');
  expect(records.memory.some(m => m.content === forgedWorkerData.content)).toBe(false);
});
