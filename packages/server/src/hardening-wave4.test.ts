import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RSABSSA } from '@cloudflare/blindrsa-ts';
import { ApiError } from '@briand/web/api';
import {
  errorCodeOf,
  errorText,
  isEntitlementErrorCode,
  isRenewalRequiredError,
  isTenantInactiveError,
  isTransientWorkspaceConnectError,
} from '@briand/web/error-text';
import { BrowserDataClient } from '@briand/web/enbox-client';
import {
  claimInviteAndSplitForWallet,
  clearMintConfigCache,
  countMintTokenCredits,
  createMemoryStorage,
  fromBase64Url,
  getSavedMintChangeCredits,
  migrateOnboardingTokensToOwner,
  planBriandAllocation,
  toBase64Url,
  type BlindIssuerJwk,
  type BlindToken,
  type MintConfigDocument,
} from '@briand/web/mint-client';

async function createWave4TestMint() {
  const epoch = '2026-Q4';
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const defs = [
    { aud: 'mint', unit: 'c1' },
    { aud: 'mint', unit: 'c4' },
    { aud: 'mint', unit: 'c16' },
  ];
  const keyMap = new Map<string, { jwk: BlindIssuerJwk; privateKey: CryptoKey; publicKey: CryptoKey }>();
  for (const def of defs) {
    const pair = await RSABSSA.SHA384.generateKey({
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    });
    const rawJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
    const kid = `${def.aud}:${def.unit}:${epoch}`;
    keyMap.set(kid, {
      jwk: {
        kty: 'RSA',
        n: rawJwk.n!,
        e: rawJwk.e!,
        alg: 'PS384',
        use: 'sig',
        kid,
        aud: def.aud,
        unit: def.unit,
        epoch,
        notAfter: future,
        redeemBefore: future,
        active: true,
      },
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
    });
  }

  const config: MintConfigDocument = {
    version: 1,
    issuer: 'https://mint.wave4.test',
    suite: 'RSABSSA-SHA384-PSS-Randomized',
    creditValueUsdCents: 25,
    mintDenominations: [
      { unit: 'c16', credits: 16 },
      { unit: 'c4', credits: 4 },
      { unit: 'c1', credits: 1 },
    ],
    tariffs: [],
    currentEpoch: epoch,
    keys: [...keyMap.values()].map(v => v.jwk),
  };

  let remainingUses = 1;
  let mintCalls = 0;
  const spent = new Set<string>();
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });

  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith('/.well-known/mint-config.json')) {
      return new Response(JSON.stringify(config), { status: 200 });
    }
    if (url.endsWith('/v1/invites/info')) {
      if (body.inviteCode !== 'ENBOX-STARTER104' || remainingUses <= 0) {
        return new Response(JSON.stringify({ valid: false, credits: 0, remainingUses: 0, expiresAt: null }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ valid: true, credits: 104, remainingUses, expiresAt: null }), {
        status: 200,
      });
    }
    if (url.endsWith('/v1/invites/redeem')) {
      mintCalls++;
      if (body.inviteCode !== 'ENBOX-STARTER104' || remainingUses <= 0) {
        return new Response(JSON.stringify({ error: 'Invite exhausted or invalid' }), { status: 400 });
      }
      remainingUses -= 1;
      const signatures = [];
      for (const out of body.outputs as Array<{ kid: string; blindedMsg: string }>) {
        const key = keyMap.get(out.kid)!;
        const blindSig = await suite.blindSign(key.privateKey, fromBase64Url(out.blindedMsg));
        signatures.push({ kid: out.kid, blindSig: toBase64Url(blindSig) });
      }
      return new Response(JSON.stringify({ signatures }), { status: 200 });
    }
    if (url.endsWith('/v1/exchange')) {
      mintCalls++;
      for (const tok of body.inputs as BlindToken[]) {
        const tag = `${tok.kid}:${tok.msg}`;
        assert.equal(spent.has(tag), false);
        spent.add(tag);
      }
      const signatures = [];
      for (const out of body.outputs as Array<{ kid: string; blindedMsg: string }>) {
        const key = keyMap.get(out.kid)!;
        const blindSig = await suite.blindSign(key.privateKey, fromBase64Url(out.blindedMsg));
        signatures.push({ kid: out.kid, blindSig: toBase64Url(blindSig) });
      }
      return new Response(JSON.stringify({ signatures }), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };

  return { config, fetchFn, getMintCalls: () => mintCalls };
}

describe('Wave 4 consumer hardening', () => {
  it('maps ApiError and plain structured errors cleanly via errorText/errorCodeOf/isEntitlementErrorCode', () => {
    const llmApiErr = new ApiError('No credits', 402, [], 'LLM_CREDITS_REQUIRED');
    assert.equal(errorCodeOf(llmApiErr), 'LLM_CREDITS_REQUIRED');
    assert.equal(isEntitlementErrorCode(errorCodeOf(llmApiErr)), true);
    assert.match(errorText(llmApiErr), /AI credits/i);

    const vmPlainErr = Object.assign(new Error('Pass missing'), { code: 'VM_SEAT_REQUIRED' });
    assert.equal(errorCodeOf(vmPlainErr), 'VM_SEAT_REQUIRED');
    assert.equal(isEntitlementErrorCode(errorCodeOf(vmPlainErr)), true);
    assert.match(errorText(vmPlainErr), /Workspace Pass/i);

    const quotaPlainErr = Object.assign(new Error('Quota'), { status: 507 });
    assert.match(errorText(quotaPlainErr), /storage is full/i);

    const largePlainErr = Object.assign(new Error('Too big'), { code: 'DWN_PAYLOAD_TOO_LARGE' });
    assert.match(errorText(largePlainErr), /too large/i);

    const wakeErr = new ApiError('Container starting', 503, [], 'SERVICE_WAKING');
    assert.match(errorText(wakeErr), /waking up/i);

    const rateErr = new ApiError('Too many requests', 429);
    assert.match(errorText(rateErr), /wait a moment/i);

    const inviteErr = new Error('Could not redeem invite (400): Invite exhausted or invalid');
    assert.match(errorText(inviteErr), /invalid, already used, or expired/i);
  });

  it('prevents claimInviteAndSplitForWallet from double-peeling on retries and preserves unclaimed split on owner migration until claimed', async () => {
    clearMintConfigCache();
    const mint = await createWave4TestMint();
    const storage = createMemoryStorage();

    const first = await claimInviteAndSplitForWallet({
      inviteCode: 'ENBOX-STARTER104',
      blindTokenEndpoints: 2,
      mintUrl: 'https://mint.wave4.test',
      storage,
      fetchFn: mint.fetchFn,
    });
    assert.equal(storage.getItem('briand:onboarding-storage-split:v1') !== null, true);
    assert.equal(mint.getMintCalls(), 1);
    assert.equal(countMintTokenCredits(first.tokens, mint.config), 20);
    assert.equal(first.remainingCredits, 84);

    // Repeating claimInviteAndSplitForWallet must return the exact split storage batch without hitting Mint or re-peeling remaining 84 credits.
    const second = await claimInviteAndSplitForWallet({
      inviteCode: 'ENBOX-STARTER104',
      blindTokenEndpoints: 2,
      mintUrl: 'https://mint.wave4.test',
      storage,
      fetchFn: mint.fetchFn,
    });
    assert.equal(mint.getMintCalls(), 1);
    assert.deepEqual(second, first);

    const migrated = migrateOnboardingTokensToOwner('did:dht:wave4owner', storage);
    assert.ok(migrated > 0);
    // Unclaimed popup split must remain preserved until explicitly claimed or reclaimed so storage credits are never silently dropped.
    assert.equal(storage.getItem('briand:onboarding-storage-split:v1') !== null, true);
    assert.equal(getSavedMintChangeCredits('did:dht:wave4owner', mint.config, storage), 84);
    assert.ok(
      planBriandAllocation(getSavedMintChangeCredits('did:dht:wave4owner', mint.config, storage), 'starter')
        .creditsUsed > 0,
    );
    assert.equal(planBriandAllocation(3, 'starter').creditsUsed, 0);

    // Once the popup confirms claiming the split, owner migration clears the split guard cleanly.
    const rawSplit = JSON.parse(storage.getItem('briand:onboarding-storage-split:v1') ?? '{}') as Record<
      string,
      unknown
    >;
    storage.setItem('briand:onboarding-storage-split:v1', JSON.stringify({ ...rawSplit, openerClaimed: true }));
    migrateOnboardingTokensToOwner('did:dht:wave4owner', storage);
    assert.equal(storage.getItem('briand:onboarding-storage-split:v1') !== null, false);
  });

  it('classifies transient workspace connect errors without retrying entitlement, auth, or cancellation failures', () => {
    assert.equal(isTransientWorkspaceConnectError(new ApiError('Bad gateway', 502)), true);
    assert.equal(isTransientWorkspaceConnectError(new ApiError('Service waking', 503, [], 'SERVICE_WAKING')), true);
    assert.equal(isTransientWorkspaceConnectError(new ApiError('Gateway timeout', 504)), true);
    assert.equal(
      isTransientWorkspaceConnectError(new ApiError('Identity propagating', 503, [], 'WORKSPACE_IDENTITY_UNAVAILABLE')),
      true,
    );
    assert.equal(
      isTransientWorkspaceConnectError(new ApiError('DWN propagating', 503, [], 'WORKSPACE_DWN_UNAVAILABLE')),
      true,
    );
    assert.equal(
      isTransientWorkspaceConnectError(new ApiError('Auth unavailable', 503, [], 'WORKSPACE_AUTH_UNAVAILABLE')),
      true,
    );
    assert.equal(isTransientWorkspaceConnectError(new ApiError('Auth busy', 503, [], 'WORKSPACE_AUTH_BUSY')), true);
    assert.equal(isTransientWorkspaceConnectError(new TypeError('Failed to fetch')), true);
    assert.equal(
      isTransientWorkspaceConnectError(
        new Error('Briand could not be reached.', { cause: new TypeError('Failed to fetch') }),
      ),
      true,
    );
    assert.equal(
      isTransientWorkspaceConnectError(
        new Error('Worker container cf-wkr-1 failed internal health check after start.'),
      ),
      true,
    );
    assert.equal(isTransientWorkspaceConnectError(new Error('Container still starting')), true);

    assert.equal(isTransientWorkspaceConnectError(new ApiError('Pass missing', 402, [], 'VM_SEAT_REQUIRED')), false);
    assert.equal(
      isTransientWorkspaceConnectError(new ApiError('Credits missing', 402, [], 'LLM_CREDITS_REQUIRED')),
      false,
    );
    assert.equal(isTransientWorkspaceConnectError(new ApiError('Unauthorized', 401)), false);
    assert.equal(isTransientWorkspaceConnectError(new ApiError('Forbidden', 403)), false);
    assert.equal(isTransientWorkspaceConnectError(new ApiError('Conflict', 409)), false);
    assert.equal(isTransientWorkspaceConnectError(new ApiError('Suspended', 403, [], 'ACCOUNT_SUSPENDED')), false);
    assert.equal(
      isTransientWorkspaceConnectError(new ApiError('Inactive node', 403, [], 'WORKSPACE_TENANT_INACTIVE')),
      false,
    );
    assert.equal(isTransientWorkspaceConnectError(new Error('DID did:dht:abc is not an active tenant.')), false);
    assert.equal(
      isTransientWorkspaceConnectError(new ApiError('Revoked', 401, [], 'WORKSPACE_MANAGEMENT_REVOKED')),
      false,
    );
    const cancelled = new Error('User cancelled connect');
    cancelled.name = 'ConnectDeniedError';
    assert.equal(isTransientWorkspaceConnectError(cancelled), false);

    // Inactive/suspended tenant vs wallet renewal error classification and copy.
    const inactiveErr = new Error('DID did:dht:abc is not an active tenant.');
    const suspendedErr = new Error('Tenant did:dht:abc is suspended.');
    const inactiveApiErr = new ApiError('Enbox Node inactive', 403, [], 'WORKSPACE_TENANT_INACTIVE');
    assert.equal(isTenantInactiveError(inactiveErr), true);
    assert.equal(isTenantInactiveError(suspendedErr), true);
    assert.equal(isTenantInactiveError(inactiveApiErr), true);
    assert.equal(isRenewalRequiredError(inactiveErr), false);
    assert.equal(isRenewalRequiredError(inactiveApiErr), false);
    assert.match(errorText(inactiveErr), /Enbox Node isn’t active.*Credits & Storage/i);
    assert.match(errorText(suspendedErr), /Enbox Node isn’t active/i);

    const renewErr = new Error('Renew your wallet access to enable workspace controls.');
    const revokedApiErr = new ApiError('Revoked', 401, [], 'WORKSPACE_MANAGEMENT_REVOKED');
    assert.equal(isRenewalRequiredError(renewErr), true);
    assert.equal(isRenewalRequiredError(revokedApiErr), true);
    assert.equal(isTenantInactiveError(renewErr), false);
    assert.match(errorText(revokedApiErr), /Renew wallet access/i);
  });

  it('preserves conversationCrdt when offline disconnect fails pending check, allows force disconnect, and reads local records offline', async () => {
    const owner = 'did:example:wave4';
    const secrets = new Map<string, Uint8Array>();
    const local = new Map<string, any>([
      [
        'mem-local-1',
        {
          id: 'mem-local-1',
          timestamp: '00000001',
          dataCid: 'cid-1',
          value: async () => ({
            content: 'Offline synced memory',
            category: 'fact',
            updatedAt: '2026-11-24T00:00:00Z',
          }),
          update: async () => {},
        },
      ],
    ]);
    let offline = true;
    let crdtClosed = false;
    let authDisconnected = false;

    const api: any = {
      connectedDid: owner,
      delegateDid: 'did:jwk:wave4',
      close: () => {},
      agent: {
        secrets: {
          get: async (k: string) => secrets.get(k),
          put: async (k: string, v: Uint8Array) => {
            secrets.set(k, v);
          },
        },
        sync: {
          sync: async () => {
            if (offline) throw new Error('offline');
          },
        },
      },
      using: () => ({
        records: {
          create: async (_type: string, input: any) => {
            const rec = {
              id: 'mem-pending-1',
              timestamp: '00000002',
              dataCid: 'cid-2',
              value: async () => structuredClone(input.data),
              update: async () => {},
            };
            local.set(rec.id, rec);
            return rec;
          },
          read: async (_type: string, input: any) => (typeof input === 'string' ? local.get(input) : undefined),
          query: async (_type: string, input: any) => {
            if (input.from && offline) throw new Error('offline');
            return { records: [...local.values()], next: async () => undefined };
          },
        },
      }),
    };

    const client = new BrowserDataClient({
      createAuth: async () =>
        ({
          session: { did: owner },
          agent: api.agent,
          getConnectionStatus: async () => ({ state: 'active' }),
          disconnect: async () => {
            authDisconnected = true;
          },
        }) as any,
    });
    const internal = client as any;
    internal.enbox = api;
    internal.snapshot = { phase: 'connected', did: owner, delegateDid: 'did:jwk:wave4', connection: 'active' };
    internal.initialized = Promise.resolve(internal.snapshot);
    client.registerConversationCrdt({
      drainOwner: async () => {},
      closeOwner: async () => {
        crdtClosed = true;
      },
    } as any);

    // Offline list() falls back to locally synced DWN records and marks completeness false.
    const listed = await client.list<any>('memory', owner);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].content, 'Offline synced memory');
    assert.equal(client.readCompleteness('memory', owner), false);

    // Pending record blocks normal disconnect BEFORE closing conversationCrdt.
    await client.createDurable('memory', { content: 'Unsynced note', category: 'fact' }, owner);
    await assert.rejects(client.disconnect(), /offline/);
    assert.equal(crdtClosed, false);
    assert.equal(authDisconnected, false);

    // Force disconnect clears local state even when offline.
    await client.disconnect({ force: true });
    assert.equal(crdtClosed, true);
    assert.equal(authDisconnected, true);
    assert.equal(client.getSnapshot().phase, 'disconnected');
  });
});
