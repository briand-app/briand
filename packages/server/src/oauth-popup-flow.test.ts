import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { X25519 } from '@enbox/crypto';
import {
  approveWalletConnectRelay,
  completePopupWalletApproval,
  createWalletIdentityHarness,
  exchangeOAuthToken,
  startAuthorizeTx,
  startMcpHttpTestServer,
} from './test-support/mcp-http-harness.js';

const WALLET_ORIGIN = 'https://wallet.enbox.id';

test('Same-browser dweb-connect popup flow completes without verification emojis, rotates keys on retry, enforces origin/JWK checks, and preserves relay flow', async () => {
  const wallet = await createWalletIdentityHarness({ name: 'Alice Popup', configureBriand: true });
  const srv = await startMcpHttpTestServer({
    dbPath: join(wallet.dir, 'oauth.sqlite'),
    walletConnectUrl: `${WALLET_ORIGIN}/connect/app`,
    didResolver: { resolve: async (did: string) => wallet.harness.agent.did.resolve(did) } as never,
    defaultDwnEndpoints: ['https://dwn.example.test'],
  });

  try {
    const redirectUri = 'http://127.0.0.1:9988/cb';
    const client = srv.grants.registerDcrClient({ client_name: 'Popup Test App', redirect_uris: [redirectUri] });
    const startTx = (scope = 'memory:read module:read offline_access') =>
      startAuthorizeTx(srv.baseUrl, { clientId: client.clientId, redirectUri, scope });
    const postPopup = (
      t: Awaited<ReturnType<typeof startTx>>,
      endpoint: 'popup-request' | 'popup-response',
      body: unknown,
      origin?: string,
    ) =>
      fetch(`${srv.baseUrl}/oauth/authorize/${t.txId}/${endpoint}`, {
        method: 'POST',
        headers: t.popupHeaders(origin),
        body: JSON.stringify(body),
      });
    const getStatus = (t: Awaited<ReturnType<typeof startTx>>) =>
      fetch(`${srv.baseUrl}/oauth/authorize/${t.txId}/status`).then(r => r.json()) as Promise<Record<string, unknown>>;

    // 1. HTML authorize page opens in stage="open" with popup button and NO upfront emojis
    const htmlTx = await startTx('memory:read');
    assert.match(htmlTx.html, /data-stage="open"/);
    assert.match(
      htmlTx.html,
      /<button class="btn btn-full" id="open-wallet-btn" type="button">Open Enbox Wallet<\/button>/,
    );
    assert.doesNotMatch(htmlTx.html, /Match 3 symbols/);

    // 2. Security checks on popup-request & popup-response (foreign Origin 403, wrong walletOrigin 400, private JWK 400, early response 409)
    const tx = await startTx();
    const priv1 = await X25519.generateKey();
    const pub1 = await X25519.computePublicKey({ key: priv1 });
    assert.equal(
      (await postPopup(tx, 'popup-request', { walletEpk: pub1, walletOrigin: WALLET_ORIGIN }, 'https://evil.example'))
        .status,
      403,
    );
    assert.equal(
      (await postPopup(tx, 'popup-request', { walletEpk: pub1, walletOrigin: 'https://evil-wallet.example' })).status,
      400,
    );
    assert.equal((await postPopup(tx, 'popup-request', { walletEpk: priv1, walletOrigin: WALLET_ORIGIN })).status, 400);
    assert.equal((await postPopup(tx, 'popup-response', { payload: 'a.b.c.d.e' })).status, 409);

    // 3. First popup request -> reopen rotates key cleanly with no verification_symbols -> idempotent/conflict popup-response -> token exchange
    const pop1 = await completePopupWalletApproval(srv.baseUrl, tx, wallet.harness, wallet.ownerDid, {
      walletOrigin: WALLET_ORIGIN,
      skipSubmit: true,
    });
    assert.deepEqual([pop1.pop.wallet_origin, pop1.request.reply.mode], [WALLET_ORIGIN, 'post_message']);
    assert.equal((await getStatus(tx)).verification_symbols, null);

    const pop2 = await completePopupWalletApproval(srv.baseUrl, tx, wallet.harness, wallet.ownerDid, {
      walletOrigin: WALLET_ORIGIN,
    });
    assert.equal(pop2.request.reply.mode, 'post_message');
    assert.notEqual(pop2.request.nonce, pop1.request.nonce);

    // Duplicate popup-response is idempotent (200), conflicting payload returns 409
    assert.equal((await postPopup(tx, 'popup-response', { payload: pop2.sealed })).status, 200);
    assert.equal((await postPopup(tx, 'popup-response', { payload: 'x.y.z.w.v' })).status, 409);

    const verifyRes = await tx.postVerify({
      consent_submitted: '1',
      consent_mode: 'initial',
      approved_scopes: 'memory:read module:read offline_access',
      allowed_memory_scopes: 'fact preference',
    });
    assert.equal(verifyRes.status, 303);
    const code = new URL(verifyRes.headers.get('location')!).searchParams.get('code')!;
    const tok = await exchangeOAuthToken<{ access_token: string; scope: string }>(srv.baseUrl, {
      grant_type: 'authorization_code',
      code,
      client_id: client.clientId,
      redirect_uri: redirectUri,
      code_verifier: tx.codeVerifier,
      resource: `${srv.baseUrl}/mcp`,
    });
    assert.deepEqual(
      [tok.status, Boolean(tok.body.access_token), tok.body.scope],
      [200, true, 'memory:read module:read offline_access'],
    );

    // 4. Stale response sealed for superseded popup key fails verification (401)
    const staleTx = await startTx();
    const stalePop1 = await completePopupWalletApproval(srv.baseUrl, staleTx, wallet.harness, wallet.ownerDid, {
      walletOrigin: WALLET_ORIGIN,
      skipSubmit: true,
    });
    await completePopupWalletApproval(srv.baseUrl, staleTx, wallet.harness, wallet.ownerDid, {
      walletOrigin: WALLET_ORIGIN,
      skipSubmit: true,
    });
    await postPopup(staleTx, 'popup-response', { payload: stalePop1.sealed });
    assert.equal((await staleTx.postVerify({ consent_mode: 'initial' })).status, 401);

    // 5. DENIED popup response marks transaction cancelled
    const denyTx = await startTx();
    const denyRes = await postPopup(denyTx, 'popup-response', { payload: 'DENIED' });
    assert.equal(denyRes.status, 200);
    assert.deepEqual(await denyRes.json(), { received: true, denied: true });
    assert.equal((await getStatus(denyTx)).status, 'cancelled');

    // 6. Relay direct_post flow with 3 verification symbols still works alongside popup support
    const relayTx = await startTx();
    const { symbols } = await approveWalletConnectRelay(relayTx.walletUri, wallet.harness, wallet.ownerDid);
    assert.equal(symbols.length, 3);
    assert.equal(((await getStatus(relayTx)).verification_symbols as unknown[]).length, 3);
    assert.equal((await relayTx.postVerify({ consent_mode: 'initial' })).status, 200);
  } finally {
    await srv.close();
    await wallet.close();
  }
});
