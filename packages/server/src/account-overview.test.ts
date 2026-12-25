import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import { buildAccountOverview } from './account-overview.js';
import { EntitlementLedger } from './entitlement-ledger.js';
import { FleetLedger } from './fleet-ledger.js';
import { CloudCoordinator } from './cloud-coordinator.js';
import { UsageLedger } from './usage-ledger.js';
import { createTestAppServer } from './test-support/http-test-harness.js';

describe('account overview & Any-DWN storage inspection', () => {
  it('inspects hosted CF-DWN storage metrics with scoped token, handles external DWN without leaking tokens, and blocks private external IPs', async () => {
    const entitlementLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
    const usageLedger = new UsageLedger({ path: ':memory:' });
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const coordinator = new CloudCoordinator({ fleetLedger });

    const ownerDid = 'did:dht:alice-storage-test';
    entitlementLedger.adminAdjustAccount(ownerDid, { llmUsdCents: 500, vmSeatDays: 30, notes: 'OPERATOR_ONLY_NOTE' });
    const attemptId = usageLedger.begin({
      accountId: ownerDid,
      operationId: 'op-1',
      purpose: 'answer',
      requestedModel: 'test/model',
      streaming: false,
    });
    usageLedger.finish(attemptId, {
      status: 'completed',
      reportedCostDecimal: '0.45',
      usage: { prompt_tokens: 500, completion_tokens: 120 },
    });

    const didResolver: ConnectAuthenticationResolver = {
      resolve: async did => ({
        didResolutionMetadata: {},
        didDocumentMetadata: {},
        didDocument: {
          id: did,
          service: [
            {
              id: '#dwn',
              type: 'DecentralizedWebNode',
              serviceEndpoint: [
                'https://cf-east.dwn.enbox.id',
                'https://custom-node.example',
                'https://internal-ssrf.example',
              ],
            },
          ],
        },
      }),
    };

    const sentHeaders: Array<{ url: string; auth: string | null }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      sentHeaders.push({ url, auth: headers.get('authorization') });

      if (url === 'https://cf-east.dwn.enbox.id/admin/api/tenants/did%3Adht%3Aalice-storage-test') {
        assert.equal(headers.get('authorization'), 'Bearer east-secret-token');
        return new Response(
          JSON.stringify({
            registration: { did: ownerDid, suspended: false },
            quota: { enforceStorageLeaseQuota: true, maxStorageBytes: 100 * 1024 * 1024, maxMessages: null },
            usage: { storageBytes: 24 * 1024 * 1024, messageCount: 256 },
            leases: {
              activeBytes: 100 * 1024 * 1024,
              leases: [{ bytes: 100 * 1024 * 1024, expiresAt: '2027-11-24T00:00:00.000Z' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url === 'https://cf-east.dwn.enbox.id/info') {
        return new Response(JSON.stringify({ server: 'cf-dwn', registrationRequirements: ['blind-token'] }), {
          status: 200,
        });
      }

      if (url === 'https://custom-node.example/info') {
        assert.equal(headers.get('authorization'), null, 'Never send Enbox admin token to external DWN');
        return new Response(JSON.stringify({ server: '@enbox/dwn-server', maxFileSize: 10485760 }), { status: 200 });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const dnsLookup = async (hostname: string) => {
      if (hostname === 'internal-ssrf.example') return [{ address: '169.254.169.254', family: 4 as const }];
      return [{ address: '93.184.216.34', family: 4 as const }];
    };

    try {
      const overview = await buildAccountOverview({
        accountId: ownerDid,
        entitlementLedger,
        usageLedger,
        coordinator,
        provider: 'cloudflare',
        mintUrl: 'https://mint.enbox.id',
        walletUrl: 'https://wallet.enbox.id',
        dwnEastUrl: 'https://cf-east.dwn.enbox.id',
        dwnWestUrl: 'https://cf-west.dwn.enbox.id',
        dwnEastAdminToken: 'east-secret-token',
        dwnWestAdminToken: 'west-secret-token',
        didResolver,
        production: true,
        fetchFn,
        dnsLookup,
      });

      // Read-only overview must NEVER create a machine row when none exists
      assert.equal(fleetLedger.getMachine(ownerDid), undefined);
      assert.equal(overview.workspace.provisioned, false);
      assert.equal(overview.workspace.status, 'not_provisioned');

      assert.equal(overview.walletCreditsUrl, 'https://wallet.enbox.id/settings/credits');
      assert.equal(overview.entitlements?.llmRemainingMicros, 4_550_000);
      assert.equal(overview.entitlements && 'notes' in overview.entitlements, false);
      assert.equal(overview.llmUsage.periodCalls, 1);
      assert.equal(overview.llmUsage.periodInputTokens, 500);
      assert.equal(overview.llmUsage.periodOutputTokens, 120);

      assert.equal(overview.storage.dwnNodes.length, 3);

      const eastNode = overview.storage.dwnNodes[0]!;
      assert.equal(eastNode.provider, 'enbox-cf-east');
      assert.equal(eastNode.reachable, true);
      assert.equal(eastNode.storage?.usedBytes, 24 * 1024 * 1024);
      assert.equal(eastNode.storage?.limitBytes, 100 * 1024 * 1024);
      assert.equal(eastNode.storage?.messageCount, 256);
      assert.equal(eastNode.leases.length, 1);

      const extNode = overview.storage.dwnNodes[1]!;
      assert.equal(extNode.provider, 'external');
      assert.equal(extNode.reachable, true);
      assert.equal(extNode.server, '@enbox/dwn-server');
      assert.equal(extNode.maxFileSize, 10485760);

      const blockedNode = overview.storage.dwnNodes[2]!;
      assert.equal(blockedNode.provider, 'external');
      assert.equal(blockedNode.reachable, false);
      assert.match(blockedNode.note ?? '', /Private or local/i);
      assert.equal(
        sentHeaders.some(r => r.url.includes('internal-ssrf.example')),
        false,
      );
    } finally {
      await coordinator.close();
      fleetLedger.close();
      usageLedger.close();
      entitlementLedger.close();
    }
  });

  it('requires browser auth on GET /api/account/overview and ignores caller query params', async () => {
    const entitlementLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: false });
    const usageLedger = new UsageLedger({ path: ':memory:' });
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const didResolver: ConnectAuthenticationResolver = {
      resolve: async id => ({
        didResolutionMetadata: {},
        didDocumentMetadata: {},
        didDocument: { id },
      }),
    };
    const started = await createTestAppServer({
      origin: 'https://briand.app',
      usageLedger,
      entitlementLedger,
      fleetLedger,
      walletConnectUrl: 'https://wallet.enbox.id/connect/app',
      didResolver,
      provider: 'cloudflare',
      mintUrl: 'https://mint.enbox.id',
      dwnEastUrl: 'https://cf-east.dwn.enbox.id',
      dwnWestUrl: 'https://cf-west.dwn.enbox.id',
    });

    try {
      const browser = started.browser();
      const { ownerDid } = await browser.getAccount();
      fleetLedger.ensureMachine(ownerDid, { machineId: 'vm-1', volumeId: 'vol-1', region: 'wnam', tier: 'starter' });

      assert.equal((await browser.request('/api/account/overview')).status, 401);
      await browser.login();

      const ovRes = await browser.request('/api/account/overview?accountId=did:dht:attacker');
      assert.equal(ovRes.status, 200);
      const ov = (await ovRes.json()) as {
        accountId: string;
        walletCreditsUrl: string;
        workspace: { provisioned: boolean; region: string; provider: string; status: string };
      };
      assert.equal(ov.accountId, ownerDid);
      assert.equal(ov.walletCreditsUrl, 'https://wallet.enbox.id/settings/credits');
      assert.equal(ov.workspace.provisioned, true);
      assert.equal(ov.workspace.provider, 'cloudflare');
      assert.equal(ov.workspace.region, 'wnam');
      assert.equal(ov.workspace.status, 'suspended');
    } finally {
      await started.close();
      fleetLedger.close();
      usageLedger.close();
      entitlementLedger.close();
    }
  });
});
