import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { verifySignedReleaseManifest } from '@briand/shared/confidential-attestation';
import { WebSocket } from 'ws';
import { randomSessionChallenge } from './confidential-attestation-provider.js';
import {
  computeReportDataCommitment,
  createConfidentialChannel,
  decodeBase64Url,
  deriveUserKeyId,
  encodeBase64Url,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  sha256Hex,
} from './confidential-channel.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  ConfidentialSecurityError,
  type ConfidentialChannelBinding,
  type SignedReleaseManifest,
} from './confidential-contracts.js';
import {
  assertConfidentialDevAllowed,
  startConfidentialDevServer,
  startDevTinfoilBlindProxy,
  type DevAttestationConfig,
} from './confidential-dev-main.js';
import { EHBP_ENCAPSULATED_KEY_HEADER, EHBP_RESPONSE_NONCE_HEADER, ENCLAVE_URL_HEADER } from './inference/index.js';

describe('confidential-dev-main (local confidential dev runner)', () => {
  it('strictly refuses to run in production or when /etc/briand/role exists', () => {
    assert.throws(
      () => assertConfidentialDevAllowed({ env: { NODE_ENV: 'production' }, roleFileExists: false }),
      err => err instanceof ConfidentialSecurityError && err.code === 'DEV_RUNNER_FORBIDDEN',
    );
    assert.throws(
      () => assertConfidentialDevAllowed({ env: { BRIAND_CONF_ENV: 'production' }, roleFileExists: false }),
      err => err instanceof ConfidentialSecurityError && err.code === 'DEV_RUNNER_FORBIDDEN',
    );
    assert.throws(
      () => assertConfidentialDevAllowed({ env: { NODE_ENV: 'development' }, roleFileExists: true }),
      err => err instanceof ConfidentialSecurityError && err.code === 'DEV_RUNNER_FORBIDDEN',
    );
    assert.doesNotThrow(() =>
      assertConfidentialDevAllowed({ env: { NODE_ENV: 'development' }, roleFileExists: false }),
    );
  });

  it('serves loopback auth, session lifecycle, attestation config, queue/policy stubs, and real encrypted WS handshake + RPC', async () => {
    const srv = await startConfidentialDevServer({ host: '127.0.0.1', port: 0 });
    try {
      // 1. Health, status, and dev mock attestation config
      const health = (await (await fetch(`${srv.url}/healthz`)).json()) as {
        ok: boolean;
        devMockAttestation: boolean;
      };
      assert.deepEqual(health, { ok: true, devMockAttestation: true });

      const status = (await (await fetch(`${srv.url}/api/status`)).json()) as {
        ok: boolean;
        inferenceReady: boolean;
        devMockAttestation: boolean;
      };
      assert.equal(status.ok, true);
      assert.equal(status.inferenceReady, true);
      assert.equal(status.devMockAttestation, true);

      const attCfg = (await (await fetch(`${srv.url}/api/dev/attestation-config`)).json()) as DevAttestationConfig;
      assert.equal(attCfg.devMockAttestation, true);
      assert.equal(attCfg.channel, 'private-dev');
      assert.equal(attCfg.manifestKey.publicKeyJwk.crv, 'Ed25519');

      // 2. Stateless dev auth challenge/session/overview/logout
      const challenge = (await (
        await fetch(`${srv.url}/api/auth/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as { id: string; nonce: string };
      assert.ok(challenge.id.length >= 16 && challenge.nonce.length >= 16);

      const ownerDid = 'did:dht:devtester1234567890';
      const sessionRes = (await (
        await fetch(`${srv.url}/api/auth/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ did: ownerDid, challengeId: challenge.id }),
        })
      ).json()) as { authenticated: boolean; ownerDid: string; token: string };
      assert.equal(sessionRes.authenticated, true);
      assert.equal(sessionRes.ownerDid, ownerDid);
      assert.ok(sessionRes.token.split('.').length === 3);

      const authHeaders = { authorization: `Bearer ${sessionRes.token}`, 'content-type': 'application/json' };
      const overview = (await (await fetch(`${srv.url}/api/account/overview`, { headers: authHeaders })).json()) as {
        accountId: string;
        walletUrl: string;
        suspended: boolean;
        vmSeatActive: boolean;
        vmSeatExpiresAt: string | null;
        plan: {
          label: string;
          aiActive: boolean;
          totalWeeks: number;
          buckets: {
            privateAi: { percentUsed: number; admissionState: string };
            imageGen: { percentUsed: number; admissionState: string };
            videoGen: { percentUsed: number; admissionState: string };
          };
          mediaImpactPct: Record<string, { estPct: number; maxPct: number }>;
        } | null;
        workspace: { provisioned: boolean; status: string; region: string | null; activeComputeSeconds: number };
      };
      assert.ok(overview.accountId.startsWith('dev_ws_'));
      assert.equal(overview.suspended, false);
      assert.equal(overview.vmSeatActive, true);
      assert.equal('entitlements' in overview, false);
      assert.equal('llmUsage' in overview, false);
      assert.equal('storage' in overview, false);
      assert.equal('walletCreditsUrl' in overview, false);
      assert.equal(overview.plan?.aiActive, true);
      assert.equal(overview.plan?.totalWeeks, 13);
      assert.equal(overview.plan?.buckets.privateAi.admissionState, 'available');
      assert.deepEqual(overview.plan?.mediaImpactPct['image:google/gemini-nano-banana-3'], { estPct: 1, maxPct: 4 });
      assert.deepEqual(overview.plan?.mediaImpactPct['video:google/veo-3.1-lite:720p:6:audio'], {
        estPct: 4,
        maxPct: 6,
      });
      assert.equal(overview.workspace.region, 'local-dev');

      // 3. Queue & key-locker policy stubs (aligned field names: submission, checkpoint_ct, result, error)
      const createdQueueJob = (await (
        await fetch(`${srv.url}/v1/queue/jobs`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ envelope: { v: 1, ct: 'abc' } }),
        })
      ).json()) as { jobId: string; ok: boolean };
      assert.equal(createdQueueJob.ok, true);
      await fetch(`${srv.url}/v1/queue/jobs/${encodeURIComponent(createdQueueJob.jobId)}/checkpoint`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ checkpointSeq: 1, envelope: { v: 1, field: 'checkpoint_ct' } }),
      });
      const listedQueue = (await (
        await fetch(`${srv.url}/v1/queue/jobs?hasCheckpoint=1`, { headers: authHeaders })
      ).json()) as {
        jobs: Array<{ jobId: string; submission?: unknown; checkpoint_ct?: unknown }>;
      };
      const matchedJob = listedQueue.jobs.find(j => j.jobId === createdQueueJob.jobId);
      assert.ok(matchedJob);
      assert.deepEqual(matchedJob.submission, { v: 1, ct: 'abc' });
      assert.deepEqual(matchedJob.checkpoint_ct, { v: 1, field: 'checkpoint_ct' });

      const putPolicy = (await (
        await fetch(`${srv.url}/v1/account/key-locker-policy`, {
          method: 'PUT',
          headers: authHeaders,
          body: JSON.stringify({ zeroStorageOptOut: true }),
        })
      ).json()) as { zeroStorageOptOut: boolean };
      assert.equal(putPolicy.zeroStorageOptOut, true);

      // 4. Create confidential worker session & complete real encrypted WS channel handshake + RPC
      const created = (await (
        await fetch(`${srv.url}/v1/sessions`, { method: 'POST', headers: authHeaders, body: JSON.stringify({}) })
      ).json()) as { sessionId: string; state: string; browserWsUrl: string };
      assert.equal(created.state, 'active');
      assert.ok(created.browserWsUrl.includes(encodeURIComponent(created.sessionId)));

      const polled = (await (
        await fetch(`${srv.url}/v1/sessions/${encodeURIComponent(created.sessionId)}/status`, { headers: authHeaders })
      ).json()) as { sessionId: string; state: string };
      assert.equal(polled.sessionId, created.sessionId);
      assert.equal(polled.state, 'active');

      const ws = new WebSocket(`${srv.wsUrl}${created.browserWsUrl}`, ['briand-v1']);
      const incoming: Record<string, unknown>[] = [];
      const waiters: Array<() => void> = [];
      ws.on('message', raw => {
        incoming.push(JSON.parse(String(raw)) as Record<string, unknown>);
        while (waiters.length) waiters.shift()!();
      });
      const nextMsg = async (predicate: (msg: Record<string, unknown>) => boolean) => {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const idx = incoming.findIndex(predicate);
          if (idx !== -1) return incoming.splice(idx, 1)[0]!;
          await new Promise<void>(resolve => {
            waiters.push(resolve);
            setTimeout(resolve, 50);
          });
        }
        throw new Error(`Timed out waiting for WS message (buffered=${JSON.stringify(incoming.map(m => m.type))})`);
      };

      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      assert.equal(ws.protocol, 'briand-v1');

      const browserKeys = await generateX25519RawKeyPair();
      const challengeB = randomSessionChallenge();
      const deviceId = 'dv_dev_test_0001';
      ws.send(
        JSON.stringify({
          type: 'browser_hello',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: created.sessionId,
          deviceId,
          challengeB,
          pkB: browserKeys.publicKeyBase64Url,
          clientTimeMs: Date.now(),
        }),
      );

      const attMsg = (await nextMsg(m => m.type === 'worker_attestation')) as {
        pkW: string;
        quoteHash: string;
        evidence: { quote: string; manifest: SignedReleaseManifest };
      };
      // Verify the worker's signed release manifest against the dev attestation config public key!
      const verifiedManifest = await verifySignedReleaseManifest(attMsg.evidence.manifest, [attCfg.manifestKey], {
        expectedChannel: 'private-dev',
        expectedRole: 'worker',
        nowSeconds: Math.floor(Date.now() / 1000),
      });
      assert.equal(verifiedManifest.ok, true, verifiedManifest.ok ? '' : verifiedManifest.reason);
      assert.equal(attMsg.evidence.manifest.payload.measurements.mrTd, attCfg.mrTd);

      const quoteBytes = decodeBase64Url(attMsg.evidence.quote);
      const quoteHash = sha256Hex(quoteBytes);
      assert.equal(attMsg.quoteHash, quoteHash);
      const expectedReportData = await computeReportDataCommitment({
        challengeB,
        pkW: attMsg.pkW,
        pkB: browserKeys.publicKeyBase64Url,
        sessionId: created.sessionId,
        role: 'worker',
      });
      assert.deepEqual(quoteBytes.subarray(48 + 520, 48 + 520 + 64), expectedReportData);

      const binding: ConfidentialChannelBinding = {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: created.sessionId,
        quoteHash,
        challengeB,
        pkB: browserKeys.publicKeyBase64Url,
        pkW: attMsg.pkW,
        role: 'browser',
        peerRole: 'worker',
      };
      const channel = await createConfidentialChannel({
        binding,
        localPrivateKey: browserKeys.privateKey,
        isInitiator: true,
      });

      // Confirm channel
      ws.send(
        JSON.stringify({
          type: 'ciphertext_frame',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: created.sessionId,
          deviceId,
          frame: await channel.sealFrame('confirm', { confirmTag: await channel.confirmTag() }),
        }),
      );
      const confirmWire = (await nextMsg(m => m.type === 'ciphertext_frame')) as {
        frame: Parameters<typeof channel.openFrame>[0];
      };
      const confirmOpened = await channel.openFrame<{ confirmTag: string }>(confirmWire.frame);
      assert.equal(confirmOpened.type, 'confirm');
      assert.equal(await channel.verifyConfirmTag(confirmOpened.payload.confirmTag), true);

      // Seal session credentials -> receive session.ready
      const kUser = randomBytes(32);
      const keyId = await deriveUserKeyId(kUser);
      const sealed = await sealWorkerCredentials(binding, binding.pkW, {
        ownerDid,
        grantGeneration: 1,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:dev-delegate' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date().toISOString() },
        keyLockerOptOut: true,
      });
      ws.send(
        JSON.stringify({
          type: 'ciphertext_frame',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: created.sessionId,
          deviceId,
          frame: await channel.sealFrame('session.seal', { requestId: 'dev-seal-1', envelope: sealed }),
        }),
      );
      const readyWire = (await nextMsg(m => m.type === 'ciphertext_frame')) as {
        frame: Parameters<typeof channel.openFrame>[0];
      };
      const readyOpened = await channel.openFrame<{ requestId: string; ready: boolean }>(readyWire.frame);
      assert.equal(readyOpened.type, 'session.ready', JSON.stringify(readyOpened.payload));
      assert.equal(readyOpened.payload.requestId, 'dev-seal-1');
      assert.equal(readyOpened.payload.ready, true);

      // Send concurrent startup encrypted RPCs through loopback background router (verifies ensureLoopback deduplication)
      const concurrentIds = ['dev-rpc-jobs-1', 'dev-rpc-jobs-2', 'dev-rpc-jobs-3', 'dev-rpc-jobs-4'];
      for (const requestId of concurrentIds) {
        ws.send(
          JSON.stringify({
            type: 'ciphertext_frame',
            v: CONFIDENTIAL_CHANNEL_VERSION,
            sessionId: created.sessionId,
            deviceId,
            frame: await channel.sealFrame('rpc.request', {
              requestId,
              method: 'GET',
              path: '/api/background/jobs',
              headers: {},
            }),
          }),
        );
      }
      const rpcById = new Map<string, { status: number; body: { jobs: unknown[] } }>();
      while (rpcById.size < concurrentIds.length) {
        const rpcWire = (await nextMsg(m => m.type === 'ciphertext_frame')) as {
          frame: Parameters<typeof channel.openFrame>[0];
        };
        const rpcOpened = await channel.openFrame<{ requestId: string; status: number; body: { jobs: unknown[] } }>(
          rpcWire.frame,
        );
        if (rpcOpened.type === 'rpc.response') {
          rpcById.set(rpcOpened.payload.requestId, {
            status: rpcOpened.payload.status,
            body: rpcOpened.payload.body,
          });
        }
      }
      for (const requestId of concurrentIds) {
        const reply = rpcById.get(requestId);
        assert.ok(reply, `missing rpc.response for ${requestId}`);
        assert.equal(reply.status, 200);
        assert.ok(Array.isArray(reply.body.jobs));
      }

      // Refresh grants in place via session.refresh_grants (verifies dwnBackend.refreshSession)
      const extraMod = 'https://enbox.id/modules/tasks/v1';
      const refreshedSealed = await sealWorkerCredentials(binding, binding.pkW, {
        ownerDid,
        grantGeneration: 2,
        allowedProtocols: ['https://briand.app/modules/briand-private/v1', extraMod],
        delegatedDwnSession: { delegatePortableDid: { uri: 'did:jwk:dev-delegate' } },
        userKey: { schemaVersion: 1, keyId, kUser: encodeBase64Url(kUser), createdAt: new Date().toISOString() },
        keyLockerOptOut: true,
      });
      ws.send(
        JSON.stringify({
          type: 'ciphertext_frame',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: created.sessionId,
          deviceId,
          frame: await channel.sealFrame('session.refresh_grants', {
            requestId: 'dev-refresh-1',
            envelope: refreshedSealed,
          }),
        }),
      );
      let refreshReady: { requestId: string; ready: boolean; modules?: string[] } | undefined;
      while (!refreshReady) {
        const wire = (await nextMsg(m => m.type === 'ciphertext_frame')) as {
          frame: Parameters<typeof channel.openFrame>[0];
        };
        const opened = await channel.openFrame<{ requestId: string; ready: boolean; modules?: string[] }>(wire.frame);
        if (opened.type === 'session.ready' && opened.payload.requestId === 'dev-refresh-1') {
          refreshReady = opened.payload;
        }
      }
      assert.equal(refreshReady.ready, true);
      assert.deepEqual(refreshReady.modules, ['https://briand.app/modules/briand-private/v1', extraMod]);

      // POST /v1/sessions { forceNew: true } closes the prior session and starts a fresh one
      const forced = (await (
        await fetch(`${srv.url}/v1/sessions`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ forceNew: true }),
        })
      ).json()) as { sessionId: string; state: string };
      assert.equal(forced.state, 'active');
      assert.notEqual(forced.sessionId, created.sessionId);
      assert.equal(
        (
          await fetch(`${srv.url}/v1/sessions/${encodeURIComponent(created.sessionId)}/status`, {
            headers: authHeaders,
          })
        ).status,
        404,
      );

      ws.close();
      const del = (await (
        await fetch(`${srv.url}/v1/sessions/${encodeURIComponent(forced.sessionId)}`, {
          method: 'DELETE',
          headers: authHeaders,
        })
      ).json()) as { terminated: boolean };
      assert.equal(del.terminated, true);
      assert.equal(
        (
          await fetch(`${srv.url}/v1/sessions/${encodeURIComponent(forced.sessionId)}/status`, {
            headers: authHeaders,
          })
        ).status,
        404,
      );
    } finally {
      await srv.close();
    }
  });

  it('coalesces concurrent POST /v1/sessions creates per workspace and runs ephemeral blind Tinfoil proxy safely', async () => {
    const srv = await startConfidentialDevServer({ host: '127.0.0.1', port: 0 });
    try {
      const sessionRes = (await (
        await fetch(`${srv.url}/api/auth/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ did: 'did:dht:coalesce-test-owner' }),
        })
      ).json()) as { token: string };
      const authHeaders = { authorization: `Bearer ${sessionRes.token}`, 'content-type': 'application/json' };
      const [a, b, c] = await Promise.all(
        [0, 1, 2].map(
          async () =>
            (await (
              await fetch(`${srv.url}/v1/sessions`, { method: 'POST', headers: authHeaders, body: '{}' })
            ).json()) as { sessionId: string },
        ),
      );
      assert.equal(a.sessionId, b.sessionId);
      assert.equal(b.sessionId, c.sessionId);
    } finally {
      await srv.close();
    }

    // Ephemeral blind proxy forwards canonical Tinfoil router origins with TINFOIL_API_KEY and blocks non-Tinfoil hosts
    let seenAuth: string | null = null;
    let seenUrl = '';
    const proxy = await startDevTinfoilBlindProxy({
      apiKey: 'tf_test_api_key',
      workerProxyToken: 'dev_worker_proxy_tok',
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(url);
        seenAuth = new Headers(init?.headers).get('authorization');
        return new Response('opaque-ehbp-bytes', {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            [EHBP_RESPONSE_NONCE_HEADER]: 'nonce-xyz',
          },
        });
      }) as typeof fetch,
    });
    try {
      const badHostRes = await fetch(`${proxy.proxyURL}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer dev_worker_proxy_tok',
          [ENCLAVE_URL_HEADER]: 'https://evil.example/',
          [EHBP_ENCAPSULATED_KEY_HEADER]: 'enc-key-1',
        },
        body: 'ct',
      });
      assert.equal(badHostRes.status, 403);

      const okRes = await fetch(`${proxy.proxyURL}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer dev_worker_proxy_tok',
          [ENCLAVE_URL_HEADER]: 'https://inference.tinfoil.sh',
          [EHBP_ENCAPSULATED_KEY_HEADER]: 'enc-key-1',
        },
        body: 'ct',
      });
      assert.equal(okRes.status, 200);
      assert.equal(seenUrl, 'https://inference.tinfoil.sh/v1/chat/completions');
      assert.equal(seenAuth, 'Bearer tf_test_api_key');
      assert.equal(okRes.headers.get(EHBP_RESPONSE_NONCE_HEADER), 'nonce-xyz');
      assert.equal(await okRes.text(), 'opaque-ehbp-bytes');
    } finally {
      await proxy.close();
    }
  });
});
