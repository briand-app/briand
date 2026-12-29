import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { describe, it } from 'node:test';
import {
  type AttestationEvidenceBundle,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type TdxVerifierBackend,
  computeGcpMrOwner,
  cosignReleaseManifest,
  serializeReleaseManifestPayload,
} from '../../shared/src/confidential-attestation.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  computeEnvelopeSenderAuth,
  encodeBase64Url,
  generateChallengeB,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  unsealWorkerCredentials,
} from '../../shared/src/confidential-channel.js';
import { buildKeyLockerPermissionScopes } from '../../shared/src/key-locker-scope.js';
import {
  REKOR_COOLING_OFF_SECONDS,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
  type RekorTransparencyProof,
  computeC2spKeyHint,
  encodeSpkiDerToRekorPemBase64,
  serializeRekorSetPayload,
} from '../../shared/src/rekor-proof.js';
import { KeyLockerClient, validateKeyLockerBaseUrl } from './client.js';
import { resolveStartupHaMode } from './key-locker-main.js';
import { generatePeerKeyPair, sealPeerHandoffState } from './peer-handoff.js';
import { KeyLockerPeerSync } from './peer-sync.js';
import { HttpKeyLockerRefereeClient, validateRefereeBaseUrl } from './referee-client.js';
import { createDwnRevocationChecker } from './revocation.js';
import {
  assertPrivateBindHost,
  createKeyLockerHttpServer,
  createKeyLockerPeerServer,
  listenKeyLockerServer,
} from './server.js';
import { KeyLockerService, type KeyLockerServiceOptions } from './service.js';
import {
  KEY_LOCKER_COOLING_OFF_SECONDS,
  KeyLockerError,
  deriveConfidentialWorkspaceId,
  type AttestationEvidence,
  type AttestationVerifier,
  type BrowserKeyLockerAction,
  type ConfidentialWakeCredentials,
  type KeyLockerRefereeClient,
  type SealedWorkerWakeBundle,
  type StaticCredentialBundle,
  type WakeReason,
} from './types.js';
import { createKeyLockerAttestationVerifier } from './verifier.js';

const NOW_MS = 1_766_800_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const BUILD_SEC = NOW_SEC - 3_600;
const INTERACTIVE_OPT = { interactiveDelegateDid: 'did:jwk:interactive-browser' } as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>(resolve => server.close(() => resolve()));
}

function makeNarrowGrants() {
  return buildKeyLockerPermissionScopes(['https://briand.app/modules/briand-private/v1']).map((scope, idx) => ({
    recordId: `grant-${idx}`,
    encodedData: Buffer.from(JSON.stringify({ scope }), 'utf8').toString('base64url'),
  }));
}

function makeBundle(ownerDid: string, overrides: Partial<StaticCredentialBundle> = {}): StaticCredentialBundle {
  return {
    ownerDid,
    keyId: 'kid-0001',
    kUser: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'),
    delegatedDwnSession: {
      delegatePortableDid: { uri: `did:jwk:${ownerDid.slice(-4)}` },
      delegateGrants: makeNarrowGrants(),
      scopeProtocols: ['https://briand.app/modules/briand-private/v1'],
    },
    allowedProtocols: ['https://briand.app/modules/briand-private/v1'],
    grantGeneration: 1,
    issuedAt: NOW_MS - 1_000,
    expiresAt: NOW_MS + 3_600_000,
    permittedWakeReasons: ['routine', 'memory.dream', 'mcp'],
    ...overrides,
  };
}

function makeVerifier(
  expectedMrOwner = 'aa'.repeat(48),
  verifiedPkB = encodeBase64Url(Buffer.alloc(32, 0x22)),
): AttestationVerifier {
  return {
    async verify({ evidence, expectedRole, expectedChallengeB, referenceTimeSeconds, maxClockSkewSeconds = 450 }) {
      if (evidence.role !== expectedRole) return { ok: false, code: 'WRONG_ROLE', reason: 'Role mismatch.' };
      if (expectedChallengeB !== undefined && evidence.challengeB !== expectedChallengeB) {
        return { ok: false, code: 'CHALLENGE_INVALID', reason: 'Challenge mismatch.' };
      }
      if (evidence.mrOwner !== expectedMrOwner) {
        return { ok: false, code: 'WRONG_MR_OWNER', reason: 'MR_OWNER mismatch.' };
      }
      if (evidence.guestTimeSeconds < evidence.imageBuildTimeSeconds) {
        return { ok: false, code: 'CLOCK_BEFORE_BUILD', reason: 'Clock before build date.' };
      }
      if (Math.abs(evidence.guestTimeSeconds - referenceTimeSeconds) > maxClockSkewSeconds) {
        return { ok: false, code: 'CLOCK_OUT_OF_SYNC', reason: 'Clock skew exceeded.' };
      }
      if (evidence.quote === 'tampered') return { ok: false, code: 'INVALID_QUOTE', reason: 'Quote tampered.' };
      const quoteHash = createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex');
      return {
        ok: true,
        quoteHash,
        verifiedKeyIds: ['release-key-1', 'release-key-2'],
        rekorIntegratedTimeSeconds: referenceTimeSeconds - KEY_LOCKER_COOLING_OFF_SECONDS - 60,
        verifiedRole: expectedRole,
        verifiedPkB,
      };
    },
  };
}

function makeService(overrides: Partial<KeyLockerServiceOptions> = {}): KeyLockerService {
  return new KeyLockerService({
    zone: 'us-central1-a',
    role: 'active',
    verifier: makeVerifier(),
    revocationChecker: {
      async check() {
        return { revoked: false };
      },
    },
    nowMs: () => NOW_MS,
    ...overrides,
  });
}

function makeEvidence(
  pkW: string,
  sessionId: string,
  role: 'worker' | 'key-locker',
  overrides: Partial<AttestationEvidence> = {},
): AttestationEvidence {
  return {
    quote: Buffer.from(`valid-tdx-quote-${sessionId}-${role}`).toString('base64url'),
    mrOwner: 'aa'.repeat(48),
    mrTd: 'bb'.repeat(48),
    pkW,
    sessionId,
    role,
    guestTimeSeconds: NOW_SEC,
    imageBuildTimeSeconds: BUILD_SEC,
    ...overrides,
  };
}

async function issueAndWake(
  service: KeyLockerService,
  input: {
    ownerDid?: string;
    workspaceId?: string;
    wakeReason?: WakeReason;
    workerPk: string;
    sessionId: string;
    evidenceOverrides?: Partial<AttestationEvidence>;
  },
) {
  const { challengeB } = service.issueChallenge('wake');
  return service.wakeUnwrap({
    ownerDid: input.ownerDid,
    workspaceId: input.workspaceId,
    wakeReason: input.wakeReason ?? 'routine',
    challengeB,
    workerEvidence: makeEvidence(input.workerPk, input.sessionId, 'worker', {
      challengeB,
      ...input.evidenceOverrides,
    }),
  });
}

async function unsealWakeBundleForWorker(
  sealed: SealedWorkerWakeBundle,
  workerPriv: CryptoKey,
  workerPkW: string,
): Promise<ConfidentialWakeCredentials> {
  const initiatorBinding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId: sealed.sessionId,
    quoteHash: sealed.quoteHash,
    challengeB: sealed.challengeB,
    pkB: sealed.pkB,
    pkW: workerPkW,
    role: 'key-locker',
    peerRole: 'worker',
  };
  return unsealWorkerCredentials<ConfidentialWakeCredentials>(sealed, workerPriv, initiatorBinding);
}

async function startControlServer(
  service: KeyLockerService,
  opts?: {
    sessionId?: string;
    klKeys?: Awaited<ReturnType<typeof generateX25519RawKeyPair>>;
    verifier?: AttestationVerifier;
    nowMs?: () => number;
  },
) {
  const klKeys = opts?.klKeys ?? (await generateX25519RawKeyPair());
  const verifier = opts?.verifier ?? makeVerifier(undefined, klKeys.publicKeyBase64Url);
  const nowMs = opts?.nowMs ?? (() => NOW_MS);
  const server = createKeyLockerHttpServer(service, {
    tdxAuth: {
      keyLockerSessionId: opts?.sessionId ?? 'kl-http-test',
      keyLockerPrivateKey: klKeys.privateKey,
      keyLockerPublicKeyBase64Url: klKeys.publicKeyBase64Url,
      verifyWorkerAuth: verifier,
      nowMs,
      generateSelfEvidence: async ({ challengeB, sessionId }) => ({
        schemaVersion: 1,
        quote: Buffer.from(`kl-quote-${challengeB}`).toString('base64url'),
        collateral: {
          pckCrlIssuerChain: '',
          rootCaCrl: '',
          pckCrl: '',
          tcbInfoIssuerChain: '',
          tcbInfo: '{}',
          tcbInfoSignature: '',
          qeIdentityIssuerChain: '',
          qeIdentity: '{}',
          qeIdentitySignature: '',
        },
        guestTimeSeconds: Math.floor(nowMs() / 1000),
        pkW: klKeys.publicKeyBase64Url,
        sessionId,
        role: 'key-locker',
        manifest: {} as never,
      }),
    },
  });
  const { host, port } = await listenKeyLockerServer(server, { host: '127.0.0.1', port: 0 });
  return { server, host, port, baseUrl: `http://${host}:${port}`, klKeys, close: () => closeServer(server) };
}

async function sealBrowserAction(input: {
  client: KeyLockerClient;
  browserKeys: Awaited<ReturnType<typeof generateX25519RawKeyPair>>;
  workerToken: string;
  action: BrowserKeyLockerAction;
  expectedPkKL?: string;
}) {
  const challengeB = generateChallengeB();
  const att = await input.client.fetchBrowserAttestation({
    challengeB,
    pkB: input.browserKeys.publicKeyBase64Url,
    workerToken: input.workerToken,
  });
  if (input.expectedPkKL !== undefined) assert.equal(att.pkKL, input.expectedPkKL);
  const quoteHash = createHash('sha256').update(Buffer.from(att.evidence.quote, 'base64url')).digest('hex');
  const binding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId: att.sessionId,
    quoteHash,
    challengeB,
    pkB: input.browserKeys.publicKeyBase64Url,
    pkW: att.pkKL,
    role: 'browser',
    peerRole: 'key-locker',
  };
  const sealedAction = await sealWorkerCredentials(binding, att.pkKL, input.action);
  const senderAuth = await computeEnvelopeSenderAuth(input.browserKeys.privateKey, att.pkKL, binding, sealedAction);
  return { challengeB, sealedAction, senderAuth };
}

// Shared fault-injectable Referee mirror matching Cloudflare VmAllocatorDO semantics.
class FaultableRefereeHub {
  leaderNodeId: string | null = null;
  term = 0;
  clusterEpoch = 0;
  minSafeRevision = 0;
  expiresAtMs = 0;
  readonly leaseTtlMs: number;

  constructor(
    private readonly getMonoClock: () => number,
    leaseTtlMs = 20_000,
  ) {
    this.leaseTtlMs = leaseTtlMs;
  }

  clientFor(
    nodeId: string,
    faults?: {
      unreachable?: () => boolean;
      throwHttp503OnNextRenew?: () => boolean;
      dropNextRenewReplyAfterCommit?: () => boolean;
      hangRenew?: () => Promise<void> | undefined;
      hangAcquire?: () => Promise<void> | undefined;
      onRelease?: () => Promise<void> | void;
    },
  ): KeyLockerRefereeClient {
    const checkReachable = () => {
      if (faults?.unreachable?.()) throw new Error('Referee unreachable');
    };
    return {
      nodeId,
      status: async () => {
        checkReachable();
        const now = this.getMonoClock();
        return {
          leaderNodeId: now < this.expiresAtMs ? this.leaderNodeId : null,
          term: this.term,
          clusterEpoch: this.clusterEpoch,
          minSafeRevision: this.minSafeRevision,
          expiresAtMs: this.expiresAtMs,
          remainingMs: Math.max(0, this.expiresAtMs - now),
        };
      },
      acquire: async ({ clusterEpoch, stateRevision, allowFreshEpoch }) => {
        await faults?.hangAcquire?.();
        checkReachable();
        const now = this.getMonoClock();
        if (this.leaderNodeId && now < this.expiresAtMs && this.leaderNodeId !== nodeId) {
          return {
            ok: false,
            reason: 'lease_held',
            leaderNodeId: this.leaderNodeId,
            term: this.term,
            clusterEpoch: this.clusterEpoch,
            minSafeRevision: this.minSafeRevision,
            retryAfterMs: Math.max(0, this.expiresAtMs - now),
          };
        }
        if (this.clusterEpoch === 0) {
          this.clusterEpoch = 1;
          this.minSafeRevision = 0;
        } else if (clusterEpoch !== this.clusterEpoch || stateRevision < this.minSafeRevision) {
          if (!allowFreshEpoch) {
            return {
              ok: false,
              reason: 'stale_state',
              leaderNodeId: null,
              term: this.term,
              clusterEpoch: this.clusterEpoch,
              minSafeRevision: this.minSafeRevision,
            };
          }
          this.clusterEpoch += 1;
          this.minSafeRevision = 0;
        }
        this.term += 1;
        this.leaderNodeId = nodeId;
        this.expiresAtMs = now + this.leaseTtlMs;
        return {
          ok: true,
          term: this.term,
          clusterEpoch: this.clusterEpoch,
          minSafeRevision: this.minSafeRevision,
          leaseTtlMs: this.leaseTtlMs,
          expiresAtMs: this.expiresAtMs,
        };
      },
      renew: async ({ term, minSafeRevision }) => {
        await faults?.hangRenew?.();
        if (faults?.throwHttp503OnNextRenew?.()) {
          throw new KeyLockerError('Cloudflare Referee HTTP 503', 'HTTP_503', 503);
        }
        checkReachable();
        const now = this.getMonoClock();
        if (this.leaderNodeId !== nodeId || this.term !== term || now >= this.expiresAtMs) {
          return { ok: false, reason: 'lease_lost' };
        }
        this.minSafeRevision = Math.max(this.minSafeRevision, minSafeRevision);
        this.expiresAtMs = now + this.leaseTtlMs;
        if (faults?.dropNextRenewReplyAfterCommit?.()) {
          throw new Error('Simulated dropped Referee reply AFTER commit succeeded');
        }
        return {
          ok: true,
          term: this.term,
          clusterEpoch: this.clusterEpoch,
          minSafeRevision: this.minSafeRevision,
          leaseTtlMs: this.leaseTtlMs,
          expiresAtMs: this.expiresAtMs,
        };
      },
      release: async ({ term, minSafeRevision }) => {
        await faults?.onRelease?.();
        checkReachable();
        if (this.leaderNodeId !== nodeId || this.term !== term) return { ok: false };
        this.minSafeRevision = Math.max(this.minSafeRevision, minSafeRevision);
        this.expiresAtMs = 0;
        this.leaderNodeId = null;
        return { ok: true };
      },
    };
  }
}

async function createHaPair(opts?: {
  revocationA?: (ownerDid: string, gen: number) => Promise<{ revoked: boolean; reason?: 'revoked' | 'unreachable' }>;
  onReleaseA?: () => Promise<void> | void;
  onAfterCommitA?: (rev: number, defaultSync: (rev: number) => Promise<void>) => Promise<void> | void;
  withControlServers?: boolean;
  bootstrap?: boolean;
  leaseTtlMs?: number;
}) {
  const verifier = makeVerifier();
  let clock = NOW_MS;
  let monoClock = 10_000;
  const hub = new FaultableRefereeHub(() => monoClock, opts?.leaseTtlMs);
  const state = {
    partitionPeers: false,
    partitionAReferee: false,
    partitionBReferee: false,
    dropNextSyncNotifyToB: false,
    dropNextSyncAckFromB: false,
    return503OnPeerNotifyA: false,
    hangNotifyToBForRevision: undefined as number | undefined,
    hangNotifyPromise: undefined as Promise<void> | undefined,
    onHangNotifyStarted: undefined as (() => void) | undefined,
    dropNextARenewReplyAfterCommit: false,
    throwHttp503OnNextARenew: false,
    hangRenewA: undefined as Promise<void> | undefined,
    onHangRenewAStarted: undefined as (() => void) | undefined,
    hangAcquireB: undefined as Promise<void> | undefined,
    onHangAcquireBStarted: undefined as (() => void) | undefined,
  };

  let syncA!: KeyLockerPeerSync;
  let syncB!: KeyLockerPeerSync;

  const makeNode = async (side: 'A' | 'B') => {
    const keys = await generatePeerKeyPair();
    const getSync = () => (side === 'A' ? syncA : syncB);
    const defaultSync = (rev: number) =>
      getSync()
        .syncBackupToRevision(rev)
        .then(() => {});
    const svc = makeService({
      zone: side === 'A' ? 'us-central1-a' : 'us-central1-b',
      role: 'backup',
      verifier,
      revocationChecker: {
        async check(ownerDid, gen) {
          return side === 'A' && opts?.revocationA ? opts.revocationA(ownerDid, gen) : { revoked: false };
        },
      },
      nowMs: () => clock,
      onCommit: nextRev => getSync().commitMutation(nextRev),
      onAfterCommit: rev =>
        side === 'A' && opts?.onAfterCommitA ? opts.onAfterCommitA(rev, defaultSync) : defaultSync(rev),
    });
    const peerSrv = createKeyLockerPeerServer(svc, {
      keyLockerPrivateKey: keys.privateKey,
      keyLockerPublicKeyBase64Url: keys.publicKeyBase64Url,
      generateSelfPeerEvidence: async ({ challengeB }) =>
        makeEvidence(keys.publicKeyBase64Url, `kl-${side.toLowerCase()}`, 'key-locker', { challengeB }),
      onPeerNotify: o => getSync().handlePeerNotify(o),
    });
    const addr = await listenKeyLockerServer(peerSrv);
    const ctrl = opts?.withControlServers
      ? await startControlServer(svc, { sessionId: `kl-${side.toLowerCase()}-ctrl`, klKeys: keys, verifier })
      : undefined;
    return { keys, svc, peerSrv, addr, ctrl };
  };

  const [nodeA, nodeB] = await Promise.all([makeNode('A'), makeNode('B')]);

  const makeFetchFor =
    (side: 'A' | 'B'): typeof fetch =>
    async (input, init) => {
      const urlStr = String(input);
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (side === 'A' && urlStr.endsWith('/kl/v1/peer/notify')) {
        const parsed = (() => {
          try {
            return JSON.parse(bodyStr) as { expectedRevision?: number };
          } catch {
            return {};
          }
        })();
        if (
          state.hangNotifyPromise &&
          state.hangNotifyToBForRevision !== undefined &&
          parsed.expectedRevision === state.hangNotifyToBForRevision
        ) {
          state.onHangNotifyStarted?.();
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new Error('Aborted hanging peer notify'));
            if (init?.signal?.aborted) return onAbort();
            init?.signal?.addEventListener('abort', onAbort, { once: true });
            state.hangNotifyPromise!.then(() => {
              init?.signal?.removeEventListener('abort', onAbort);
              resolve();
            });
          });
          return new Response(JSON.stringify({ ok: false }), { status: 503 });
        }
        if (state.return503OnPeerNotifyA) {
          return new Response(JSON.stringify({ ok: false }), { status: 503 });
        }
        if (state.dropNextSyncNotifyToB && bodyStr.includes('"mode":"sync"')) {
          state.dropNextSyncNotifyToB = false;
          throw new Error('Simulated dropped sync notify before reaching B');
        }
      }
      if (state.partitionPeers) throw new Error('Simulated peer partition');
      const res = await fetch(input, init);
      if (side === 'A' && urlStr.endsWith('/kl/v1/peer/notify') && bodyStr.includes('"mode":"sync"')) {
        if (state.dropNextSyncAckFromB) {
          state.dropNextSyncAckFromB = false;
          throw new Error('Simulated dropped sync ACK after B imported snapshot');
        }
      }
      return res;
    };

  const consumeFlag = (key: 'throwHttp503OnNextARenew' | 'dropNextARenewReplyAfterCommit') => {
    if (!state[key]) return false;
    state[key] = false;
    return true;
  };

  const buildSyncB = (nodeId: string) =>
    new KeyLockerPeerSync({
      peerUrl: `http://${nodeA.addr.host}:${nodeA.addr.port}`,
      referee: hub.clientFor(nodeId, {
        unreachable: () => state.partitionBReferee,
        hangAcquire: () => {
          if (state.hangAcquireB) state.onHangAcquireBStarted?.();
          return state.hangAcquireB;
        },
      }),
      allowLoopback: true,
      service: nodeB.svc,
      localPrivateKey: nodeB.keys.privateKey,
      localPublicKeyBase64Url: nodeB.keys.publicKeyBase64Url,
      peerVerifier: verifier,
      generateSelfPeerEvidence: async ({ challengeB }) =>
        makeEvidence(nodeB.keys.publicKeyBase64Url, 'kl-b', 'key-locker', { challengeB }),
      fetchImpl: makeFetchFor('B'),
      nowMs: () => clock,
      monotonicNowMs: () => monoClock,
      safetyMarginMs: 3_000,
    });

  syncA = new KeyLockerPeerSync({
    peerUrl: `http://${nodeB.addr.host}:${nodeB.addr.port}`,
    referee: hub.clientFor('kl_a', {
      unreachable: () => state.partitionAReferee,
      throwHttp503OnNextRenew: () => consumeFlag('throwHttp503OnNextARenew'),
      dropNextRenewReplyAfterCommit: () => consumeFlag('dropNextARenewReplyAfterCommit'),
      hangRenew: () => {
        if (state.hangRenewA) state.onHangRenewAStarted?.();
        return state.hangRenewA;
      },
      onRelease: opts?.onReleaseA,
    }),
    allowLoopback: true,
    service: nodeA.svc,
    localPrivateKey: nodeA.keys.privateKey,
    localPublicKeyBase64Url: nodeA.keys.publicKeyBase64Url,
    peerVerifier: verifier,
    generateSelfPeerEvidence: async ({ challengeB }) =>
      makeEvidence(nodeA.keys.publicKeyBase64Url, 'kl-a', 'key-locker', { challengeB }),
    fetchImpl: makeFetchFor('A'),
    nowMs: () => clock,
    monotonicNowMs: () => monoClock,
    safetyMarginMs: 3_000,
  });
  syncB = buildSyncB('kl_b');

  if (opts?.bootstrap !== false) {
    await syncA.tick();
    await syncB.tick();
  }

  return {
    hub,
    verifier,
    svcA: nodeA.svc,
    svcB: nodeB.svc,
    syncA,
    get syncB() {
      return syncB;
    },
    restartSyncB: (nodeId = 'kl_b2') => {
      syncB = buildSyncB(nodeId);
      return syncB;
    },
    addrA: nodeA.addr,
    addrB: nodeB.addr,
    ctrlUrlA: nodeA.ctrl?.baseUrl,
    ctrlUrlB: nodeB.ctrl?.baseUrl,
    state,
    getClock: () => clock,
    getMonoClock: () => monoClock,
    advanceClock: (ms: number) => {
      clock += ms;
    },
    advanceMono: (ms: number) => {
      monoClock += ms;
    },
    close: async () => {
      syncA.stop();
      syncB.stop();
      await Promise.all([
        closeServer(nodeA.peerSrv),
        closeServer(nodeB.peerSrv),
        ...(nodeA.ctrl ? [nodeA.ctrl.close()] : []),
        ...(nodeB.ctrl ? [nodeB.ctrl.close()] : []),
      ]);
    },
  };
}

describe('KeyLockerService (2-VM active/backup TDX Key Locker)', () => {
  it('wraps ~16 KB static bundles, rejects mutable/oversized payloads, and seals ConfidentialSessionCredentials via shared HPKE', async () => {
    let clock = NOW_MS;
    const kl = makeService({ nowMs: () => clock });

    // Accepts full 63-collection catalog-sized static bundle (~500 KiB) within the 768 KiB cap.
    const fullCatalogGrants = Array.from({ length: 63 }, (_, idx) => ({
      recordId: `grant-catalog-${idx}`,
      authorization: {
        signature: {
          payload: 'A'.repeat(2400),
          signatures: [{ protected: 'B'.repeat(1200), signature: 'C'.repeat(2400) }],
        },
      },
      encodedData: Buffer.from(
        JSON.stringify({
          scope: { interface: 'Records', method: 'Read', module: `https://schemas.enbox.org/col-${idx}/v1` },
        }),
        'utf8',
      ).toString('base64url'),
    }));
    const fullCatalogProtocols = [
      'https://briand.app/modules/briand-private/v1',
      ...Array.from({ length: 63 }, (_, idx) => `https://schemas.enbox.org/col-${idx}/v1`),
    ];
    const sdkSized = await kl.putBundle(
      makeBundle('did:dht:sdk-sized', {
        allowedProtocols: fullCatalogProtocols,
        delegatedDwnSession: {
          delegatePortableDid: { uri: 'did:jwk:kl-sdk-sized' },
          delegateGrants: fullCatalogGrants,
          scopeProtocols: fullCatalogProtocols,
        },
      }),
      INTERACTIVE_OPT,
    );
    assert.equal(sdkSized.stored, true);

    // Reject oversized bundle (>768 KiB), mutable SQLite fields, and invalid base64url kUser.
    await assert.rejects(
      () =>
        kl.putBundle(
          makeBundle('did:dht:alice', {
            delegatedDwnSession: {
              delegatePortableDid: { uri: 'did:jwk:oversize' },
              delegateGrants: makeNarrowGrants(),
              blob: 'x'.repeat(800_000),
            },
          }),
          INTERACTIVE_OPT,
        ),
      { code: 'BUNDLE_TOO_LARGE' },
    );
    await assert.rejects(
      () =>
        kl.putBundle(
          { ...makeBundle('did:dht:alice'), sqlite: 'raw-db' } as unknown as StaticCredentialBundle,
          INTERACTIVE_OPT,
        ),
      { code: 'INVALID_BUNDLE_PAYLOAD' },
    );
    await assert.rejects(
      () => kl.putBundle(makeBundle('did:dht:alice', { kUser: 'not+valid/base64url!' }), INTERACTIVE_OPT),
      { code: 'INVALID_KEY_LENGTH' },
    );

    const bundle = makeBundle('did:dht:alice');
    assert.equal((await kl.putBundle(bundle, INTERACTIVE_OPT)).stored, true);

    const worker = await generatePeerKeyPair();
    const chal = kl.issueChallenge('wake');
    const wake = await kl.wakeUnwrap({
      ownerDid: 'did:dht:alice',
      wakeReason: 'routine',
      challengeB: chal.challengeB,
      workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', { challengeB: chal.challengeB }),
    });
    const opened = await unsealWakeBundleForWorker(wake.sealedBundle, worker.privateKey, worker.publicKeyBase64Url);
    assert.equal(opened.kUser, bundle.kUser);
    assert.equal(opened.ownerDid, bundle.ownerDid);
    assert.equal(opened.keyId, bundle.keyId);
    assert.equal(opened.peerTimeSeconds, Math.floor(clock / 1000));
    assert.equal(opened.wake.reason, 'routine');
    assert.equal(opened.wake.leaseId, wake.leaseId);
    assert.equal(opened.wake.leaseExpiresAtMs, wake.leaseExpiresAtMs);
    assert.equal(opened.wake.keyLockerEpoch, 1);

    // Replayed and wrong-purpose challenges fail closed.
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'routine',
          challengeB: chal.challengeB,
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', { challengeB: chal.challengeB }),
        }),
      { code: 'CHALLENGE_INVALID' },
    );
    const handoffChal = kl.issueChallenge('peer_handoff');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice',
          wakeReason: 'routine',
          challengeB: handoffChal.challengeB,
          workerEvidence: makeEvidence(worker.publicKeyBase64Url, 'sess-w1', 'worker', {
            challengeB: handoffChal.challengeB,
          }),
        }),
      { code: 'CHALLENGE_INVALID' },
    );

    // Tampered quote, disallowed wake reason, and clock skew all fail closed.
    await assert.rejects(
      () =>
        issueAndWake(kl, {
          ownerDid: 'did:dht:alice',
          workerPk: worker.publicKeyBase64Url,
          sessionId: 'sess-w1',
          evidenceOverrides: { quote: 'tampered' },
        }),
      { code: 'INVALID_QUOTE' },
    );
    await assert.rejects(
      () =>
        issueAndWake(kl, {
          ownerDid: 'did:dht:alice',
          wakeReason: 'push',
          workerPk: worker.publicKeyBase64Url,
          sessionId: 'sess-w1',
        }),
      { code: 'WAKE_REASON_DENIED' },
    );
    await assert.rejects(
      () =>
        issueAndWake(kl, {
          ownerDid: 'did:dht:alice',
          workerPk: worker.publicKeyBase64Url,
          sessionId: 'sess-w1',
          evidenceOverrides: { guestTimeSeconds: NOW_SEC - 600 },
        }),
      { code: 'CLOCK_OUT_OF_SYNC' },
    );
    clock += 10;
  });

  it('does not leak a fencing lease when sealing fails', async () => {
    const kl = makeService();
    await kl.putBundle(makeBundle('did:dht:frank'), INTERACTIVE_OPT);
    // All-zero X25519 key passes mock verifier but fails inside sealWorkerCredentials.
    await assert.rejects(() =>
      issueAndWake(kl, {
        ownerDid: 'did:dht:frank',
        workerPk: Buffer.alloc(32).toString('base64url'),
        sessionId: 'sess-seal-fail',
      }),
    );
    assert.equal(kl.getActiveLease('did:dht:frank'), undefined);
  });

  it('enforces revocation, DWN-unreachable fail-closed, and zero-storage opt-out toggle', async () => {
    let revState: { revoked: boolean; reason?: 'revoked' | 'unreachable' } = { revoked: false };
    const kl = makeService({
      revocationChecker: {
        async check() {
          return revState;
        },
      },
    });
    await kl.putBundle(makeBundle('did:dht:bob'), INTERACTIVE_OPT);
    const w = await generatePeerKeyPair();

    revState = { revoked: false, reason: 'unreachable' };
    await assert.rejects(
      () =>
        issueAndWake(kl, {
          ownerDid: 'did:dht:bob',
          wakeReason: 'mcp',
          workerPk: w.publicKeyBase64Url,
          sessionId: 's-bob-1',
        }),
      { code: 'DWN_UNAVAILABLE' },
    );
    assert.equal(kl.hasBundle('did:dht:bob'), true);
    assert.equal(kl.getOwnerStatus({ ownerDid: 'did:dht:bob' }).enrolled, true);

    revState = { revoked: true, reason: 'revoked' };
    await assert.rejects(
      () =>
        issueAndWake(kl, {
          ownerDid: 'did:dht:bob',
          wakeReason: 'mcp',
          workerPk: w.publicKeyBase64Url,
          sessionId: 's-bob-1',
        }),
      { code: 'DELEGATION_REVOKED' },
    );
    assert.equal(kl.hasBundle('did:dht:bob'), false);
    const afterRevStatus = kl.getOwnerStatus({ ownerDid: 'did:dht:bob' });
    assert.equal(afterRevStatus.enrolled, false);
    assert.equal(afterRevStatus.nextGrantGeneration, 2);

    revState = { revoked: false };
    await kl.putBundle(makeBundle('did:dht:bob', { grantGeneration: 2 }), INTERACTIVE_OPT);
    const opt = await kl.setZeroStorageOptOut('did:dht:bob', true);
    assert.equal(opt.deletedBundle, true);
    assert.equal(kl.hasBundle('did:dht:bob'), false);
    assert.deepEqual(await kl.putBundle(makeBundle('did:dht:bob'), INTERACTIVE_OPT), {
      stored: false,
      reason: 'zero_storage_opt_out',
    });
    await assert.rejects(
      () => issueAndWake(kl, { ownerDid: 'did:dht:bob', workerPk: w.publicKeyBase64Url, sessionId: 's-bob-2' }),
      { code: 'ZERO_STORAGE_OPT_OUT' },
    );
  });

  it('cryptographically shreds purged credentials across old backup snapshots via wrapping-key rotation', async () => {
    const kl = makeService();
    const aliceBundle = makeBundle('did:dht:alice');
    const carolBundle = makeBundle('did:dht:carol');
    await kl.putBundle(aliceBundle, INTERACTIVE_OPT);
    await kl.putBundle(carolBundle, INTERACTIVE_OPT);

    const oldBackup = kl.exportEncryptedBackupSnapshot();
    const oldAliceRecord = oldBackup.records.find(r => r.ownerDid === 'did:dht:alice')!;
    assert.ok(oldAliceRecord);
    assert.equal(kl.attemptDecryptBackupRecord(oldAliceRecord).kUser, aliceBundle.kUser);

    const purged = await kl.purgeOwner('did:dht:alice', { shredNow: true });
    assert.equal(purged.purged, true);
    assert.equal(purged.newKeyVersion, 2);
    assert.deepEqual(purged.destroyedVersions, [1]);

    assert.throws(() => kl.attemptDecryptBackupRecord(oldAliceRecord), { code: 'WRAPPING_KEY_DESTROYED' });
    const carolLive = kl.exportEncryptedBackupSnapshot().records.find(r => r.ownerDid === 'did:dht:carol')!;
    assert.equal(carolLive.keyVersion, 2);
    assert.equal(kl.attemptDecryptBackupRecord(carolLive).kUser, carolBundle.kUser);

    await assert.rejects(() => kl.putBundle(aliceBundle, INTERACTIVE_OPT), { code: 'PURGED_GRANT_GENERATION' });
  });

  it('fences replacement VMs until active lease expires and checks bundle expiry & revocation on renewLease', async () => {
    let clock = NOW_MS;
    let revState: { revoked: boolean; reason?: 'revoked' | 'unreachable' } = { revoked: false };
    const kl = makeService({
      revocationChecker: {
        async check() {
          return revState;
        },
      },
      leaseDurationMs: 10_000,
      fencingGraceMs: 2_000,
      nowMs: () => clock,
    });
    await kl.putBundle(makeBundle('did:dht:dana', { expiresAt: NOW_MS + 15_000 }), INTERACTIVE_OPT);
    const w1 = await generatePeerKeyPair();
    const w2 = await generatePeerKeyPair();

    const first = await issueAndWake(kl, {
      ownerDid: 'did:dht:dana',
      workerPk: w1.publicKeyBase64Url,
      sessionId: 'sess-old',
    });

    // Live revocation failure rejects renewal (unreachable fails closed without deleting lease).
    revState = { revoked: false, reason: 'unreachable' };
    const renewUnreach = await kl.renewLease({
      ownerDid: 'did:dht:dana',
      sessionId: 'sess-old',
      leaseId: first.leaseId,
    });
    assert.equal(renewUnreach.ok, false);
    assert.equal(renewUnreach.reason, 'dwn_unavailable');

    // Replacement VM cannot unwrap while old VM lease is live (even during fencing grace margin!).
    revState = { revoked: false };
    clock += 11_000;
    await assert.rejects(
      () => issueAndWake(kl, { ownerDid: 'did:dht:dana', workerPk: w2.publicKeyBase64Url, sessionId: 'sess-new' }),
      { code: 'LEASE_ACTIVE_FENCING' },
    );

    // Old partitioned VM cannot renew past lease expiry, AND late renewLease MUST NOT delete the fencing entry.
    const renew = await kl.renewLease({ ownerDid: 'did:dht:dana', sessionId: 'sess-old', leaseId: first.leaseId });
    assert.equal(renew.ok, false);
    assert.equal(renew.reason, 'lease_expired');
    await assert.rejects(
      () => issueAndWake(kl, { ownerDid: 'did:dht:dana', workerPk: w2.publicKeyBase64Url, sessionId: 'sess-new-2' }),
      { code: 'LEASE_ACTIVE_FENCING' },
    );

    // Store fresh bundle & confirm revoked renewal kills lease, then bundle expiry kills renewal.
    await kl.putBundle(makeBundle('did:dht:eve', { expiresAt: clock + 5_000 }), INTERACTIVE_OPT);
    const eveLease = await issueAndWake(kl, {
      ownerDid: 'did:dht:eve',
      workerPk: w2.publicKeyBase64Url,
      sessionId: 'sess-eve',
    });
    revState = { revoked: true, reason: 'revoked' };
    const renewRev = await kl.renewLease({
      ownerDid: 'did:dht:eve',
      sessionId: 'sess-eve',
      leaseId: eveLease.leaseId,
    });
    assert.equal(renewRev.ok, false);
    assert.equal(renewRev.reason, 'delegation_revoked');

    revState = { revoked: false };
    await kl.putBundle(makeBundle('did:dht:gabe', { expiresAt: clock + 5_000 }), INTERACTIVE_OPT);
    const gabeLease = await issueAndWake(kl, {
      ownerDid: 'did:dht:gabe',
      workerPk: w2.publicKeyBase64Url,
      sessionId: 'sess-gabe',
    });
    clock += 6_000;
    const renewExpBundle = await kl.renewLease({
      ownerDid: 'did:dht:gabe',
      sessionId: 'sess-gabe',
      leaseId: gabeLease.leaseId,
    });
    assert.equal(renewExpBundle.ok, false);
    assert.equal(renewExpBundle.reason, 'bundle_expired');
    assert.equal(kl.hasBundle('did:dht:gabe'), false);
  });

  it('performs RAM-to-RAM attested peer handoff across 2 zones with challenge binding and zero downtime failover', async () => {
    const zoneB = makeService({ zone: 'us-central1-b', role: 'backup' });
    const zoneA = makeService({
      onAfterCommit: () => {
        zoneB.importPeerState(zoneA.exportPeerState());
      },
    });

    const bundle = makeBundle('did:dht:erin');
    await zoneA.putBundle(bundle, INTERACTIVE_OPT);
    const w = await generatePeerKeyPair();
    await assert.rejects(
      () =>
        zoneB.wakeUnwrap({
          ownerDid: 'did:dht:erin',
          wakeReason: 'routine',
          challengeB: 'chal-standby',
          workerEvidence: makeEvidence(w.publicKeyBase64Url, 'sess-erin', 'worker', { challengeB: 'chal-standby' }),
        }),
      { code: 'NOT_ACTIVE_LEADER' },
    );

    zoneA.zeroize();
    zoneB.promoteToActive();

    const replacementKeys = await generatePeerKeyPair();
    const badChal = zoneB.issueChallenge('peer_handoff');
    await assert.rejects(
      () =>
        zoneB.preparePeerHandoff(
          makeEvidence(replacementKeys.publicKeyBase64Url, 'kl-repl-bad', 'key-locker', {
            mrOwner: 'ff'.repeat(48),
            challengeB: badChal.challengeB,
          }),
          badChal.challengeB,
        ),
      { code: 'WRONG_MR_OWNER' },
    );
    const okChal = zoneB.issueChallenge('peer_handoff');
    const packet = await zoneB.preparePeerHandoff(
      makeEvidence(replacementKeys.publicKeyBase64Url, 'kl-repl-ok', 'key-locker', { challengeB: okChal.challengeB }),
      okChal.challengeB,
    );
    // Replay rejected!
    await assert.rejects(
      () =>
        zoneB.preparePeerHandoff(
          makeEvidence(replacementKeys.publicKeyBase64Url, 'kl-repl-ok', 'key-locker', {
            challengeB: okChal.challengeB,
          }),
          okChal.challengeB,
        ),
      { code: 'CHALLENGE_INVALID' },
    );

    const zoneAReplacement = makeService({ role: 'backup' });
    await zoneAReplacement.acceptPeerHandoff({
      packet,
      recipientPrivateKey: replacementKeys.privateKey,
      recipientPublicKeyBase64Url: replacementKeys.publicKeyBase64Url,
    });
    zoneAReplacement.promoteToActive();
    const woke = await issueAndWake(zoneAReplacement, {
      ownerDid: 'did:dht:erin',
      workerPk: w.publicKeyBase64Url,
      sessionId: 'sess-erin-2',
    });
    const opened = await unsealWakeBundleForWorker(woke.sealedBundle, w.privateKey, w.publicKeyBase64Url);
    assert.equal(opened.kUser, bundle.kUser);
  });

  it('requires authenticated caller credentials and private bind host on HTTP server', async () => {
    const kl = makeService();
    assert.throws(() => assertPrivateBindHost('0.0.0.0'), { code: 'INVALID_BIND_HOST' });
    assert.throws(() => assertPrivateBindHost('8.8.8.8'), { code: 'INVALID_BIND_HOST' });
    assert.equal(assertPrivateBindHost('10.42.0.5'), '10.42.0.5');
    assert.equal(assertPrivateBindHost('127.0.0.1'), '127.0.0.1');

    const ctrl = await startControlServer(kl, { verifier: makeVerifier() });
    try {
      // Unauthenticated protected endpoints fail closed with 401; legacy static admin routes return 404.
      assert.equal((await fetch(`${ctrl.baseUrl}/kl/v1/owner-status`, { method: 'POST' })).status, 401);
      assert.equal(
        (
          await fetch(`${ctrl.baseUrl}/kl/v1/owner-status`, {
            method: 'POST',
            headers: { Authorization: 'Bearer wrong_token_0123456789abcdef' },
          })
        ).status,
        401,
      );
      assert.equal((await fetch(`${ctrl.baseUrl}/kl/v1/bundle`, { method: 'POST' })).status, 404);
      assert.equal((await fetch(`${ctrl.baseUrl}/kl/v1/rotate`, { method: 'POST' })).status, 404);

      // Malformed JSON returns 400 INVALID_JSON instead of 500.
      const badJsonRes = await fetch(`${ctrl.baseUrl}/kl/v1/challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-valid-json',
      });
      assert.equal(badJsonRes.status, 400);
      assert.equal(((await badJsonRes.json()) as { code?: string }).code, 'INVALID_JSON');

      // /kl/v1/wake accepts >64 KiB payloads (up to 1 MiB) for real GCP CCEL + PCS collateral + Rekor proof.
      const okChal = await fetch(`${ctrl.baseUrl}/kl/v1/challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ purpose: 'wake' }),
      });
      assert.equal(okChal.status, 200);
      const chalJson = (await okChal.json()) as { challengeB: string };
      assert.ok(chalJson.challengeB.length >= 32);

      await kl.putBundle(makeBundle('did:dht:large-ccel'), INTERACTIVE_OPT);
      const largeWorker = await generatePeerKeyPair();
      const wakeRes = await fetch(`${ctrl.baseUrl}/kl/v1/wake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerDid: 'did:dht:large-ccel',
          wakeReason: 'routine',
          challengeB: chalJson.challengeB,
          workerEvidence: makeEvidence(largeWorker.publicKeyBase64Url, 'sess-big-ccel', 'worker', {
            challengeB: chalJson.challengeB,
            quote: 'A'.repeat(280_000),
          }),
        }),
      });
      assert.equal(wakeRes.status, 200);
    } finally {
      await ctrl.close();
    }
  });

  it('rejects over-broad DWN grant bundles at storage time with SCOPE_EXCEEDS_LEAST_PRIVILEGE', async () => {
    const kl = makeService();
    const encodeGrant = (scope: Record<string, unknown>) => ({
      recordId: 'g1',
      encodedData: Buffer.from(JSON.stringify({ scope }), 'utf8').toString('base64url'),
    });

    await assert.rejects(
      () =>
        kl.putBundle(
          makeBundle('did:dht:overbroad-1', {
            allowedProtocols: ['https://briand.app/modules/workspace-secrets/v1'],
          }),
          INTERACTIVE_OPT,
        ),
      { code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE' },
    );
    await assert.rejects(
      () =>
        kl.putBundle(
          makeBundle('did:dht:overbroad-2', {
            delegatedDwnSession: {
              delegatePortableDid: { uri: 'did:jwk:overbroad-2' },
              delegateGrants: [
                encodeGrant({ interface: 'Records', method: 'Write', module: 'https://schemas.enbox.org/tasks/v1' }),
              ],
            },
          }),
          INTERACTIVE_OPT,
        ),
      { code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE' },
    );
    await assert.rejects(
      () =>
        kl.putBundle(
          makeBundle('did:dht:overbroad-3', {
            delegatedDwnSession: {
              delegatePortableDid: { uri: 'did:jwk:overbroad-3' },
              delegateGrants: [
                encodeGrant({
                  interface: 'Records',
                  method: 'Delete',
                  module: 'https://briand.app/modules/briand-private/v1',
                }),
              ],
            },
          }),
          INTERACTIVE_OPT,
        ),
      { code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE' },
    );
  });

  it('enforces cryptographic 2-of-3 cosigning, 48h Rekor delay, and role binding on both wakeUnwrap and peer-handoff', async () => {
    const ROOT_HASH = '33'.repeat(32);
    const TRUST_ROOTS = '44'.repeat(32);
    const MR_TD = '11'.repeat(48);
    const RT_MR = '22'.repeat(48);
    const GCP_PROJECT = '1018323314383';
    const GCP_ZONE = 'us-central1-a';
    const GCP_INSTANCE = '2388010074548373083';
    const MR_OWNER = await computeGcpMrOwner({
      projectNumber: GCP_PROJECT,
      zone: GCP_ZONE,
      instanceId: GCP_INSTANCE,
    });

    async function makeSigner(keyId: string) {
      const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
      const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as {
        kty: 'OKP';
        crv: 'Ed25519';
        x: string;
      };
      return {
        privateKey: pair.privateKey,
        pinned: { keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: pubJwk.x } } satisfies PinnedManifestPublicKey,
      };
    }

    const [s1, s2, s3] = await Promise.all([makeSigner('cosign-1'), makeSigner('cosign-2'), makeSigner('cosign-3')]);

    // Test P-256 (ES256) Rekor log key matching production rekor.sigstore.dev cryptography.
    const rekorPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const rekorSpki = new Uint8Array(await crypto.subtle.exportKey('spki', rekorPair.publicKey));
    const rekorLogId = createHash('sha256').update(rekorSpki).digest('hex');
    const origin = 'rekor.sigstore.dev - 1193050959916656506';
    const pinnedRekor: PinnedRekorLogKey = {
      logId: rekorLogId,
      origin,
      publicKeySpkiDerBase64: Buffer.from(rekorSpki).toString('base64'),
      algorithm: 'ES256',
    };

    function p1363ToDer(raw: Uint8Array): Uint8Array {
      const encInt = (b: Uint8Array) => {
        let i = 0;
        while (i < b.length - 1 && b[i] === 0) i += 1;
        let sl = b.subarray(i);
        if ((sl[0]! & 0x80) !== 0) sl = Buffer.concat([Buffer.from([0x00]), sl]);
        return Buffer.concat([Buffer.from([0x02, sl.length]), sl]);
      };
      const body = Buffer.concat([encInt(raw.subarray(0, 32)), encInt(raw.subarray(32, 64))]);
      return Buffer.concat([Buffer.from([0x30, body.length]), body]);
    }

    async function signRekor(msg: Uint8Array): Promise<Uint8Array> {
      const p1363 = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rekorPair.privateKey, msg as BufferSource),
      );
      return p1363ToDer(p1363);
    }

    const loggingPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const loggingSpki = new Uint8Array(await crypto.subtle.exportKey('spki', loggingPair.publicKey));
    const pinnedLoggingKey: PinnedRekorLoggingKey = {
      keyId: 'rekor-p256-logger-1',
      publicKeySpkiDerBase64: Buffer.from(loggingSpki).toString('base64'),
      algorithm: 'ES256',
    };

    async function makeProof(payload: ReleaseManifestPayload, integratedTime: number): Promise<RekorTransparencyProof> {
      const manifestBytes = serializeReleaseManifestPayload(payload);
      const manifestHash = createHash('sha256').update(manifestBytes).digest('hex');
      const entrySigP1363 = new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          loggingPair.privateKey,
          manifestBytes as BufferSource,
        ),
      );
      const entrySigDer = p1363ToDer(entrySigP1363);
      const entryBytes = Buffer.from(
        JSON.stringify({
          apiVersion: '0.0.1',
          kind: 'hashedrekord',
          spec: {
            data: { hash: { algorithm: 'sha256', value: manifestHash } },
            signature: {
              content: Buffer.from(entrySigDer).toString('base64'),
              publicKey: { content: encodeSpkiDerToRekorPemBase64(loggingSpki) },
            },
          },
        }),
        'utf8',
      );
      const entryBodyBase64 = entryBytes.toString('base64');
      const leafHash = createHash('sha256')
        .update(Buffer.concat([Buffer.from([0x00]), entryBytes]))
        .digest();
      const noteBody = `${origin}\n1\n${leafHash.toString('base64')}`;
      const noteSig = await signRekor(Buffer.from(`${noteBody}\n`, 'utf8'));
      const c2spKeyName = origin.split(/\s+/)[0]!;
      const keyHint = await computeC2spKeyHint(rekorSpki);
      const checkpoint = `${noteBody}\n\n\u2014 ${c2spKeyName} ${Buffer.concat([Buffer.from(keyHint), Buffer.from(noteSig)]).toString('base64')}\n`;
      const globalLogIndex = 4_616_970_053;
      const setPayload = serializeRekorSetPayload({
        entryBodyBase64,
        integratedTime,
        logId: rekorLogId,
        logIndex: globalLogIndex,
      });
      const setSig = await signRekor(setPayload);
      return {
        entryBodyBase64,
        logId: rekorLogId,
        logIndex: globalLogIndex,
        inclusionLogIndex: 0,
        treeSize: 1,
        rootHash: leafHash.toString('hex'),
        hashes: [],
        checkpoint,
        integratedTime,
        signedEntryTimestamp: Buffer.from(setSig).toString('base64'),
      };
    }

    function makePayloadForRole(role: 'worker' | 'key-locker'): ReleaseManifestPayload {
      return {
        schemaVersion: 1,
        releaseId: `2026.12.29-${role}`,
        channel: 'private-experimental',
        role,
        imageBuildTimeSeconds: NOW_SEC - REKOR_COOLING_OFF_SECONDS - 3600,
        expiresAtSeconds: NOW_SEC + 30 * 86_400,
        measurements: {
          mrTd: MR_TD,
          rtMr0: RT_MR,
          rtMr1: RT_MR,
          rtMr2: RT_MR,
          expectedCmdline: `console=ttyS0 roothash=${ROOT_HASH} briand.role=${role}`,
          expectedDmVerityRootHash: ROOT_HASH,
          allowedMrOwners: [MR_OWNER],
          allowedGcpProjects: [GCP_PROJECT],
          allowedGcpZones: [GCP_ZONE],
        },
        tdAttributesPolicy: {
          requireDebugOff: true,
          requirePerfmonOff: true,
          requireSeptVeDisable: true,
          rejectMigratable: true,
        },
        trustRootsSha256: TRUST_ROOTS,
        secureBootMode: 'custom-uefi',
        buildFingerprint: `sha256:${role}-good`,
      };
    }

    const stubTdxBackend: TdxVerifierBackend = {
      verify() {
        return {
          ok: true,
          tcbStatus: 'UpToDate',
          advisoryIds: [],
          mrTd: MR_TD,
          mrOwner: MR_OWNER,
          rtMrs: { rtMr0: RT_MR, rtMr1: RT_MR, rtMr2: RT_MR, rtMr3: '00'.repeat(48) },
          quoteVersion: 4,
          ccelVerified: true,
        };
      },
    };

    const klKeys = await generatePeerKeyPair();
    const verifier = createKeyLockerAttestationVerifier({
      localPkB: klKeys.publicKeyBase64Url,
      pinnedManifestKeys: [s1.pinned, s2.pinned, s3.pinned],
      pinnedRekorLogs: [pinnedRekor],
      pinnedRekorLoggingKeys: [pinnedLoggingKey],
      expectedTrustRootsSha256: TRUST_ROOTS,
      verifierBackend: stubTdxBackend,
    });

    const kl = makeService({ zone: GCP_ZONE, verifier });
    const aliceBundle = makeBundle('did:dht:alice-gov');
    await kl.putBundle(aliceBundle, INTERACTIVE_OPT);

    function wrapEvidence(
      pkW: string,
      sessionId: string,
      role: 'worker' | 'key-locker',
      challengeB: string,
      manifest: Awaited<ReturnType<typeof cosignReleaseManifest>>,
    ): AttestationEvidence {
      const quote = encodeBase64Url(Buffer.from(`tdx-quote-${sessionId}-${role}`));
      const bundle: AttestationEvidenceBundle = {
        schemaVersion: 1,
        quote,
        ccel: encodeBase64Url(Buffer.from('ccel-bytes')),
        collateral: {
          pckCrlIssuerChain: 'PEM',
          rootCaCrl: 'AAAA',
          pckCrl: 'AAAA',
          tcbInfoIssuerChain: 'PEM',
          tcbInfo: '{}',
          tcbInfoSignature: 'AAAA',
          qeIdentityIssuerChain: 'PEM',
          qeIdentity: '{}',
          qeIdentitySignature: 'AAAA',
        },
        guestTimeSeconds: NOW_SEC,
        gcpPzid: { projectNumber: GCP_PROJECT, zone: GCP_ZONE, instanceId: GCP_INSTANCE },
        pkW,
        sessionId,
        role,
        manifest,
      };
      return {
        quote,
        mrOwner: MR_OWNER,
        mrTd: MR_TD,
        pkW,
        sessionId,
        role,
        challengeB,
        guestTimeSeconds: NOW_SEC,
        imageBuildTimeSeconds: manifest.payload.imageBuildTimeSeconds,
        bundle,
      };
    }

    const maturedTime = NOW_SEC - REKOR_COOLING_OFF_SECONDS - 10;
    const youngTime = NOW_SEC - REKOR_COOLING_OFF_SECONDS + 60;
    const workerPayload = makePayloadForRole('worker');
    const klPayload = makePayloadForRole('key-locker');
    const [workerMaturedProof, workerYoungProof, klMaturedProof, klYoungProof] = await Promise.all([
      makeProof(workerPayload, maturedTime),
      makeProof(workerPayload, youngTime),
      makeProof(klPayload, maturedTime),
      makeProof(klPayload, youngTime),
    ]);

    const [workerCosigned, workerOneSig, workerTooYoung, klCosigned, klTooYoung] = await Promise.all([
      cosignReleaseManifest(
        workerPayload,
        [
          { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
          { keyId: s3.pinned.keyId, privateKey: s3.privateKey },
        ],
        { transparencyProof: workerMaturedProof },
      ),
      cosignReleaseManifest(workerPayload, [{ keyId: s1.pinned.keyId, privateKey: s1.privateKey }], {
        transparencyProof: workerMaturedProof,
      }),
      cosignReleaseManifest(
        workerPayload,
        [
          { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
          { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
        ],
        { transparencyProof: workerYoungProof },
      ),
      cosignReleaseManifest(
        klPayload,
        [
          { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
          { keyId: s3.pinned.keyId, privateKey: s3.privateKey },
        ],
        { transparencyProof: klMaturedProof },
      ),
      cosignReleaseManifest(
        klPayload,
        [
          { keyId: s1.pinned.keyId, privateKey: s1.privateKey },
          { keyId: s2.pinned.keyId, privateKey: s2.privateKey },
        ],
        { transparencyProof: klYoungProof },
      ),
    ]);

    const [workerKeys, replKlKeys] = await Promise.all([generatePeerKeyPair(), generatePeerKeyPair()]);

    // 1. 1-of-3 worker manifest fails MANIFEST_QUORUM_NOT_MET
    const c1 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice-gov',
          wakeReason: 'routine',
          challengeB: c1.challengeB,
          workerEvidence: wrapEvidence(workerKeys.publicKeyBase64Url, 'w-1sig', 'worker', c1.challengeB, workerOneSig),
        }),
      { code: 'MANIFEST_QUORUM_NOT_MET' },
    );

    // 2. 47h59m worker manifest fails COOLING_OFF_PERIOD_NOT_ELAPSED (zero bypass)
    const c2 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice-gov',
          wakeReason: 'routine',
          challengeB: c2.challengeB,
          workerEvidence: wrapEvidence(
            workerKeys.publicKeyBase64Url,
            'w-young',
            'worker',
            c2.challengeB,
            workerTooYoung,
          ),
        }),
      { code: 'COOLING_OFF_PERIOD_NOT_ELAPSED' },
    );

    // 3. Key-locker manifest presented for worker wake fails ROLE_MISMATCH
    const c3 = kl.issueChallenge('wake');
    await assert.rejects(
      () =>
        kl.wakeUnwrap({
          ownerDid: 'did:dht:alice-gov',
          wakeReason: 'routine',
          challengeB: c3.challengeB,
          workerEvidence: wrapEvidence(
            workerKeys.publicKeyBase64Url,
            'w-wrong-role',
            'worker',
            c3.challengeB,
            klCosigned,
          ),
        }),
      { code: 'ROLE_MISMATCH' },
    );

    // 4. Valid 2-of-3 + 48h Rekor proof succeeds for wakeUnwrap!
    const c4 = kl.issueChallenge('wake');
    const woke = await kl.wakeUnwrap({
      ownerDid: 'did:dht:alice-gov',
      wakeReason: 'routine',
      challengeB: c4.challengeB,
      workerEvidence: wrapEvidence(workerKeys.publicKeyBase64Url, 'w-good', 'worker', c4.challengeB, workerCosigned),
    });
    const opened = await unsealWakeBundleForWorker(
      woke.sealedBundle,
      workerKeys.privateKey,
      workerKeys.publicKeyBase64Url,
    );
    assert.equal(opened.kUser, aliceBundle.kUser);

    // 5. Peer-handoff ALSO enforces 48h cooling-off & role binding!
    const h1 = kl.issueChallenge('peer_handoff');
    await assert.rejects(
      () =>
        kl.preparePeerHandoff(
          wrapEvidence(replKlKeys.publicKeyBase64Url, 'kl-young', 'key-locker', h1.challengeB, klTooYoung),
          h1.challengeB,
        ),
      { code: 'COOLING_OFF_PERIOD_NOT_ELAPSED' },
    );
    const h2 = kl.issueChallenge('peer_handoff');
    await assert.rejects(
      () =>
        kl.preparePeerHandoff(
          wrapEvidence(replKlKeys.publicKeyBase64Url, 'kl-wrong-role', 'key-locker', h2.challengeB, workerCosigned),
          h2.challengeB,
        ),
      { code: 'ROLE_MISMATCH' },
    );
    const h3 = kl.issueChallenge('peer_handoff');
    const handoffPacket = await kl.preparePeerHandoff(
      wrapEvidence(replKlKeys.publicKeyBase64Url, 'kl-good', 'key-locker', h3.challengeB, klCosigned),
      h3.challengeB,
    );
    assert.equal(handoffPacket.version, 1);
  });

  it('supports zero-static-secret TDX HTTP control plane, browser-sealed HPKE actions, workspaceId wake unwrap, ephemeral leaseToken, and KeyLockerClient', async () => {
    let clock = NOW_MS;
    const [klKeys, workerKeys, browserKeys] = await Promise.all([
      generateX25519RawKeyPair(),
      generateX25519RawKeyPair(),
      generateX25519RawKeyPair(),
    ]);
    const verifier = makeVerifier(undefined, klKeys.publicKeyBase64Url);
    const kl = makeService({ verifier, nowMs: () => clock });
    const ctrl = await startControlServer(kl, {
      sessionId: 'kl-vm-1',
      klKeys,
      verifier,
      nowMs: () => clock,
    });
    try {
      assert.throws(() => validateKeyLockerBaseUrl('https://evil.example:8443'), { code: 'INVALID_KEY_LOCKER_URL' });
      assert.throws(() => validateKeyLockerBaseUrl('http://127.0.0.1:8443'), { code: 'INVALID_KEY_LOCKER_URL' });
      assert.equal(validateKeyLockerBaseUrl('http://10.42.0.99:8443'), 'http://10.42.0.99:8443');

      const client = new KeyLockerClient({ baseUrl: ctrl.baseUrl, allowLoopback: true, nowMs: () => clock });
      const ownerDid = 'did:dht:alice-tdx-http';
      const workspaceId = deriveConfidentialWorkspaceId(ownerDid);
      const workerToken = await client.ensureWorkerToken(ownerDid, async challengeB =>
        makeEvidence(workerKeys.publicKeyBase64Url, 'w-interactive-1', 'worker', { challengeB }),
      );
      assert.ok(workerToken.length >= 32);

      // Unauthenticated `/kl/v1/attestation` fails closed with 401
      const unauthAttRes = await fetch(`${ctrl.baseUrl}/kl/v1/attestation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeB: generateChallengeB(), pkB: browserKeys.publicKeyBase64Url }),
      });
      assert.equal(unauthAttRes.status, 401);

      // Removed legacy admin endpoint `/kl/v1/bundle` returns 404 even with workerToken
      const directRes = await fetch(`${ctrl.baseUrl}/kl/v1/bundle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workerToken}` },
        body: JSON.stringify({ bundle: makeBundle('did:dht:alice'), interactiveDelegateDid: 'did:jwk:browser' }),
      });
      assert.equal(directRes.status, 404);

      // Cross-tenant owner-status query (by DID or unknown workspaceId) is rejected with 403 OWNER_MISMATCH
      await assert.rejects(() => client.getOwnerStatus({ ownerDid: 'did:dht:victim-other', workerToken }), {
        code: 'OWNER_MISMATCH',
      });
      await assert.rejects(
        () =>
          client.getOwnerStatus({ workspaceId: deriveConfidentialWorkspaceId('did:dht:never-enrolled'), workerToken }),
        { code: 'OWNER_MISMATCH' },
      );

      const sealAction = (action: BrowserKeyLockerAction) =>
        sealBrowserAction({
          client,
          browserKeys,
          workerToken,
          action,
          expectedPkKL: klKeys.publicKeyBase64Url,
        });

      // Forged VPC MITM action missing valid skB senderAuth is rejected with 403 BROWSER_ACTION_AUTH_FAILED
      const forgedEnvelope = await sealAction({ action: 'purge', ownerDid, shredNow: true });
      await assert.rejects(
        () =>
          client.forwardBrowserAction({
            challengeB: forgedEnvelope.challengeB,
            sealedAction: forgedEnvelope.sealedAction,
            senderAuth: 'A'.repeat(43),
            workerToken,
          }),
        { code: 'BROWSER_ACTION_AUTH_FAILED' },
      );

      // Browser attests Key Locker and HPKE-seals `put_bundle` directly to pkKL (opaque to worker!)
      const bundle = makeBundle(ownerDid);
      const putEnvelope = await sealAction({
        action: 'put_bundle',
        bundle,
        interactiveDelegateDid: 'did:jwk:interactive-tab',
      });
      assert.equal((await client.forwardBrowserAction({ ...putEnvelope, workerToken })).stored, true);

      // Cross-tenant sealed purge attempt from Alice's worker targeting Bob is rejected with 403 OWNER_MISMATCH!
      const crossEnvelope = await sealAction({ action: 'purge', ownerDid: 'did:dht:victim-other', shredNow: true });
      await assert.rejects(() => client.forwardBrowserAction({ ...crossEnvelope, workerToken }), {
        code: 'OWNER_MISMATCH',
      });

      // Replay of the same browser-sealed action with the consumed challengeB fails closed!
      await assert.rejects(() => client.forwardBrowserAction({ ...putEnvelope, workerToken }), {
        code: 'CHALLENGE_INVALID',
      });

      // Status lookup works by opaque workspaceId without needing ownerDid
      const status = await client.getOwnerStatus({ workspaceId, workerToken });
      assert.equal(status.enrolled, true);
      assert.equal(status.zeroStorageOptOut, false);
      assert.equal(status.grantGeneration, 1);
      assert.equal(status.nextGrantGeneration, 2);

      // Unattended wake unwrap works strictly by opaque workspaceId (zero ownerDid on relay!)
      const wake = await client.requestWakeUnwrap({
        workspaceId,
        wakeReason: 'routine',
        buildWorkerEvidence: async wakeChal =>
          makeEvidence(workerKeys.publicKeyBase64Url, 'w-unattended-1', 'worker', { challengeB: wakeChal }),
      });
      assert.ok(wake.leaseToken.length >= 32);
      const creds = await unsealWakeBundleForWorker(
        wake.sealedBundle,
        workerKeys.privateKey,
        workerKeys.publicKeyBase64Url,
      );
      assert.equal(creds.ownerDid, ownerDid);
      assert.equal(creds.kUser, bundle.kUser);

      // Lease renew & release authenticate with the ephemeral leaseToken (supports workspaceId too!)
      clock += 30_000;
      const renewed = await client.renewLease({ sessionId: 'w-unattended-1', leaseId: wake.leaseId, ownerDid });
      assert.equal(renewed.ok, true);
      assert.ok((renewed.leaseExpiresAtMs ?? 0) > wake.leaseExpiresAtMs);
      await client.releaseLease({ sessionId: 'w-unattended-1', leaseId: wake.leaseId, workspaceId });

      // Browser-sealed `purge` advances `nextGrantGeneration` so re-enrollment succeeds cleanly!
      const purgeEnvelope = await sealAction({ action: 'purge', ownerDid, shredNow: true });
      await client.forwardBrowserAction({ ...purgeEnvelope, workerToken });
      const postPurgeStatus = await client.getOwnerStatus({ ownerDid, workerToken });
      assert.equal(postPurgeStatus.enrolled, false);
      assert.equal(postPurgeStatus.nextGrantGeneration, 2);

      const reEnrollEnvelope = await sealAction({
        action: 'put_bundle',
        bundle: makeBundle(ownerDid, { grantGeneration: postPurgeStatus.nextGrantGeneration }),
        interactiveDelegateDid: 'did:jwk:interactive-tab',
      });
      assert.equal((await client.forwardBrowserAction({ ...reEnrollEnvelope, workerToken })).stored, true);

      // Browser-sealed `set_opt_out` deletes the stored bundle and blocks future wakes
      const optEnvelope = await sealAction({ action: 'set_opt_out', ownerDid, optOut: true });
      const optRes = await client.forwardBrowserAction({ ...optEnvelope, workerToken });
      assert.equal(optRes.optOut, true);
      assert.equal(optRes.deletedBundle, true);

      await assert.rejects(
        () =>
          client.requestWakeUnwrap({
            workspaceId,
            wakeReason: 'routine',
            buildWorkerEvidence: async wakeChal =>
              makeEvidence(workerKeys.publicKeyBase64Url, 'w-unattended-2', 'worker', { challengeB: wakeChal }),
          }),
        { code: 'ZERO_STORAGE_OPT_OUT' },
      );
    } finally {
      await ctrl.close();
    }
  });

  it('checks live DWN revocations fail-closed via createDwnRevocationChecker', async () => {
    const revokedGrantIds = new Set<string>();
    const downEndpoints = new Set<string>();
    const checker = createDwnRevocationChecker({
      resolveEndpoints: async () => ['https://dwn-a.test', 'https://dwn-b.test'],
      transport: {
        async sendDwnRequest({ dwnUrl, message }) {
          if (downEndpoints.has(dwnUrl)) throw new Error('ECONNREFUSED');
          const filter = (message.descriptor as { filter?: { parentId?: string } })?.filter;
          return { status: { code: filter?.parentId && revokedGrantIds.has(filter.parentId) ? 200 : 404 } };
        },
      },
    });

    assert.deepEqual(await checker.check('did:dht:alice', 1, { grantRecordIds: [] }), {
      revoked: false,
      reason: 'unreachable',
    });
    assert.deepEqual(await checker.check('did:dht:alice', 1, { grantRecordIds: ['grant-1', 'grant-2'] }), {
      revoked: false,
    });
    downEndpoints.add('https://dwn-a.test');
    assert.deepEqual(await checker.check('did:dht:alice', 1, { grantRecordIds: ['grant-1'] }), {
      revoked: false,
      reason: 'unreachable',
    });
    downEndpoints.add('https://dwn-b.test');
    assert.deepEqual(await checker.check('did:dht:alice', 1, { grantRecordIds: ['grant-1'] }), {
      revoked: false,
      reason: 'unreachable',
    });
    downEndpoints.clear();
    revokedGrantIds.add('grant-2');
    assert.deepEqual(await checker.check('did:dht:alice', 1, { grantRecordIds: ['grant-1', 'grant-2'] }), {
      revoked: true,
      reason: 'revoked',
    });
  });

  it('handles cross-owner purgeOwner key rotation concurrently during wakeUnwrap async DWN check', async () => {
    const revStarted = deferred();
    const revGate = deferred();
    const kl = makeService({
      revocationChecker: {
        async check(ownerDid) {
          if (ownerDid === 'did:dht:alice-race') {
            revStarted.resolve();
            await revGate.promise;
          }
          return { revoked: false };
        },
      },
    });
    const aliceBundle = makeBundle('did:dht:alice-race');
    await kl.putBundle(aliceBundle, INTERACTIVE_OPT);
    await kl.putBundle(makeBundle('did:dht:bob-race'), INTERACTIVE_OPT);

    const w = await generatePeerKeyPair();
    const wakePromise = issueAndWake(kl, {
      ownerDid: 'did:dht:alice-race',
      workerPk: w.publicKeyBase64Url,
      sessionId: 'sess-alice-race',
    });
    await revStarted.promise;
    // Bob purges with cryptographic shredding while Alice's DWN check is in flight -> rotates wrapping key 1 -> 2!
    const purged = await kl.purgeOwner('did:dht:bob-race', { shredNow: true });
    assert.equal(purged.newKeyVersion, 2);
    revGate.resolve();

    const woke = await wakePromise;
    const opened = await unsealWakeBundleForWorker(woke.sealedBundle, w.privateKey, w.publicKeyBase64Url);
    assert.equal(opened.kUser, aliceBundle.kUser);
    assert.equal(opened.wake.keyLockerEpoch, 2);
  });

  it('enforces Referee-backed 2-VM HA: exclusive lease, synchronous replication, zero split-brain on partition, planned drain, and stale-RAM wipe (no ghost purges)', async () => {
    assert.deepEqual(resolveStartupHaMode({ haMode: 'standalone' }), { mode: 'standalone', initialRole: 'active' });
    assert.deepEqual(
      resolveStartupHaMode({
        haMode: 'ha',
        peerUrl: 'http://10.42.0.11:8444',
        refereeUrl: 'https://private-api.briand.app',
      }),
      { mode: 'ha', initialRole: 'backup' },
    );
    // Missing or unrecognized mode (e.g. metadata outage) and partial HA endpoints must fail closed.
    for (const badConfig of [
      {},
      { haMode: 'invalid' },
      { haMode: 'ha', peerUrl: 'http://10.42.0.11:8444' },
      { haMode: 'ha', refereeUrl: 'https://private-api.briand.app' },
      { refereeUrl: 'https://private-api.briand.app' },
      { haMode: 'standalone', peerUrl: 'http://10.42.0.11:8444' },
    ]) {
      assert.throws(() => resolveStartupHaMode(badConfig), { code: 'INVALID_HA_CONFIG' });
    }

    const pair = await createHaPair({ withControlServers: true, bootstrap: false });
    try {
      // 1. Cold bootstrap: both start as backup; A acquires exclusive epoch=1 lease, B stays backup.
      await pair.syncA.tick();
      await pair.syncB.tick();
      assert.equal(pair.svcA.isServingActive(), true);
      assert.equal(pair.svcB.isServingActive(), false);
      assert.equal(pair.svcA.getClusterEpoch(), 1);
      assert.equal((await fetch(`${pair.ctrlUrlA}/healthz`)).status, 200);
      assert.equal((await fetch(`${pair.ctrlUrlB}/healthz`)).status, 503);

      // 2. Critical mutations replicate to B and active rejects incoming `/peer/notify` with 409 PEER_ALREADY_ACTIVE.
      await pair.svcA.putBundle(makeBundle('did:dht:alice-ha'), INTERACTIVE_OPT);
      assert.equal(pair.svcB.hasBundle('did:dht:alice-ha'), true);
      assert.equal(pair.svcB.getClusterEpoch(), 1);
      assert.equal(pair.svcB.getStateRevision(), pair.svcA.getStateRevision());
      const notifyActiveRes = await fetch(`http://${pair.addrA.host}:${pair.addrA.port}/kl/v1/peer/notify`, {
        method: 'POST',
      });
      assert.equal(notifyActiveRes.status, 409);

      // 3. VM-to-VM network partition: B cannot reach A, tries Referee -> lease_held -> ZERO split-brain!
      pair.state.partitionPeers = true;
      await pair.syncB.tick();
      assert.equal(pair.svcA.isServingActive(), true);
      assert.equal(pair.svcB.isServingActive(), false);

      // 4. Degraded critical purge during partition: A cannot push to B, so A advances Referee minSafeRevision!
      await pair.svcA.purgeOwner('did:dht:alice-ha', { shredNow: true });
      assert.equal(pair.svcA.hasBundle('did:dht:alice-ha'), false);
      assert.equal(pair.svcB.hasBundle('did:dht:alice-ha'), true);
      assert.equal(pair.hub.minSafeRevision, pair.svcA.getStateRevision());

      // 5. Partition A from Referee too: at +17.5s (> 20s - 3s margin), A steps down locally (control /healthz -> 503)
      //    BEFORE lease expires at +20s, while B still sees lease_held (>= 2.5s mutual exclusion gap!).
      pair.state.partitionAReferee = true;
      pair.advanceMono(17_500);
      assert.equal(pair.svcA.isServingActive(), false);
      assert.equal((await fetch(`${pair.ctrlUrlA}/healthz`)).status, 503);
      await pair.syncB.tick();
      assert.equal(pair.svcB.isServingActive(), false);

      // 6. At +20.5s, lease expires. B holds stale RAM (missed purge!): tick 1 waits for confirmation,
      //    tick 2 wipes stale RAM and acquires clean clusterEpoch=2 (purged bundle NEVER resurrected).
      pair.advanceMono(3_000);
      await pair.syncB.tick();
      assert.equal(pair.svcB.isServingActive(), false);
      await pair.syncB.tick();
      assert.equal(pair.svcB.isServingActive(), true);
      assert.equal(pair.svcB.getClusterEpoch(), 2);
      assert.equal(pair.svcB.hasBundle('did:dht:alice-ha'), false);
      assert.equal((await fetch(`${pair.ctrlUrlB}/healthz`)).status, 200);

      // 6b. Conservative post-wipe global wake fence prevents overlapping replacement workers for one full
      //     leaseDuration + fencingGrace and replicates via KeyLockerPeerState so fast handoff cannot bypass it.
      await pair.svcB.putBundle(makeBundle('did:dht:post-wipe-fence'), INTERACTIVE_OPT);
      const exportedWithFence = pair.svcB.exportPeerState();
      assert.ok(
        typeof exportedWithFence.globalWakeFenceUntilMs === 'number' &&
          exportedWithFence.globalWakeFenceUntilMs > pair.getClock(),
      );
      const wPostWipe = await generatePeerKeyPair();
      await assert.rejects(
        () =>
          issueAndWake(pair.svcB, {
            ownerDid: 'did:dht:post-wipe-fence',
            workerPk: wPostWipe.publicKeyBase64Url,
            sessionId: 'sess-post-wipe',
          }),
        { code: 'LEASE_ACTIVE_FENCING' },
      );
      pair.advanceClock(65_000); // Past 60s lease + 2s grace -> wakes permitted again!
      const wokeAfterFence = await issueAndWake(pair.svcB, {
        ownerDid: 'did:dht:post-wipe-fence',
        workerPk: wPostWipe.publicKeyBase64Url,
        sessionId: 'sess-post-wipe',
      });
      pair.advanceClock(45_000);
      assert.equal(
        (
          await pair.svcB.renewLease({
            ownerDid: 'did:dht:post-wipe-fence',
            sessionId: 'sess-post-wipe',
            leaseId: wokeAfterFence.leaseId,
          })
        ).ok,
        true,
      );

      // 7. Network heals; A rejoins as backup, pulls clean epoch=2 (including renewed worker lease!) from B,
      //    and planned drain hands over to A with ZERO wait while preserving the renewed lease fence!
      pair.state.partitionPeers = false;
      pair.state.partitionAReferee = false;
      await pair.svcB.putBundle(makeBundle('did:dht:bob-epoch2'), INTERACTIVE_OPT);
      assert.equal(pair.svcA.getClusterEpoch(), 2);
      assert.equal(pair.svcA.hasBundle('did:dht:bob-epoch2'), true);

      assert.deepEqual(await pair.syncB.drainAndReleaseLease(5_000), { synced: true, released: true });
      assert.equal(pair.svcB.isServingActive(), false);
      assert.equal(pair.svcA.isServingActive(), true);
      assert.equal(pair.svcA.getClusterEpoch(), 2);
      assert.equal(pair.svcA.hasBundle('did:dht:bob-epoch2'), true);
      pair.advanceClock(25_000); // 70s after original wake, still 35s left on renewed lease!
      const wOverlap = await generatePeerKeyPair();
      await assert.rejects(
        () =>
          issueAndWake(pair.svcA, {
            ownerDid: 'did:dht:post-wipe-fence',
            workerPk: wOverlap.publicKeyBase64Url,
            sessionId: 'sess-overlap',
          }),
        { code: 'LEASE_ACTIVE_FENCING' },
      );

      // 8. A -> B -> A term-scoped revision safety (`startLeaderTerm` jumps B strictly above A).
      const syncB2 = pair.restartSyncB('kl_boot_b2');
      pair.state.partitionPeers = true;
      await pair.svcA.putBundle(makeBundle('did:dht:extra-1'), INTERACTIVE_OPT);
      await pair.svcA.putBundle(makeBundle('did:dht:extra-2'), INTERACTIVE_OPT);
      pair.state.partitionPeers = false;
      await syncB2.tick();
      assert.equal(pair.svcB.hasBundle('did:dht:bob-epoch2'), true);
      pair.advanceMono(21_000);
      await pair.syncA.tick();
      await syncB2.tick();
      assert.equal(pair.svcB.isServingActive(), true);
      assert.ok(pair.svcB.getStateRevision() > pair.svcA.getStateRevision());
      await pair.svcB.purgeOwner('did:dht:bob-epoch2', { shredNow: true });
      assert.equal(pair.svcA.hasBundle('did:dht:bob-epoch2'), false);
      pair.advanceMono(21_000);
      await syncB2.tick();
      await pair.syncA.tick();
      assert.equal(pair.svcA.isServingActive(), true);
      assert.equal(pair.svcA.hasBundle('did:dht:bob-epoch2'), false);

      // 9. Bounded yield: empty freshly-booted node yields to a reachable fresher backup for `maxYieldTicks - 1`,
      //    then acquires leadership itself if that fresher backup cannot reach Referee (no dual-backup deadlock!).
      const replKeys = await generatePeerKeyPair();
      const replSvc = makeService({
        zone: 'us-central1-b',
        role: 'backup',
        verifier: pair.verifier,
        nowMs: pair.getClock,
      });
      await pair.hub.clientFor('kl_a').release({ term: pair.syncA.getCurrentTerm(), minSafeRevision: 0 });
      pair.svcA.demoteToBackup();
      const replSync = new KeyLockerPeerSync({
        peerUrl: `http://${pair.addrA.host}:${pair.addrA.port}`,
        referee: pair.hub.clientFor('kl_boot_repl_empty'),
        allowLoopback: true,
        service: replSvc,
        localPrivateKey: replKeys.privateKey,
        localPublicKeyBase64Url: replKeys.publicKeyBase64Url,
        peerVerifier: pair.verifier,
        generateSelfPeerEvidence: async ({ challengeB }) =>
          makeEvidence(replKeys.publicKeyBase64Url, 'kl-repl', 'key-locker', { challengeB }),
        nowMs: pair.getClock,
        monotonicNowMs: pair.getMonoClock,
        staleEpochConfirmTicks: 1,
        maxYieldTicks: 2,
      });
      await replSync.tick();
      assert.equal(replSvc.isServingActive(), false);
      await replSync.tick();
      assert.equal(replSvc.isServingActive(), true);
      assert.equal(replSvc.getClusterEpoch(), 3);
      replSync.stop();
    } finally {
      await pair.close();
    }
  });

  it('blocks VPC MITM peer handoff injection and authenticates HttpKeyLockerRefereeClient', async () => {
    let clock = NOW_MS;
    const [activeKeys, backupKeys, attackerKeys] = await Promise.all([
      generatePeerKeyPair(),
      generatePeerKeyPair(),
      generatePeerKeyPair(),
    ]);
    const verifier = makeVerifier();

    // 1. VPC MITM replacing `packet` while forwarding genuine `senderEvidence` is rejected cryptographically.
    const activeService = makeService({ verifier, nowMs: () => clock });
    const backupService = makeService({ zone: 'us-central1-b', role: 'backup', verifier, nowMs: () => clock });
    await activeService.putBundle(makeBundle('did:dht:alice-mitm'), INTERACTIVE_OPT);

    const activePeerServer = createKeyLockerPeerServer(activeService, {
      keyLockerPrivateKey: activeKeys.privateKey,
      keyLockerPublicKeyBase64Url: activeKeys.publicKeyBase64Url,
      generateSelfPeerEvidence: async ({ challengeB }) =>
        makeEvidence(activeKeys.publicKeyBase64Url, 'kl-active', 'key-locker', { challengeB }),
    });
    const activeAddr = await listenKeyLockerServer(activePeerServer);
    const noopReferee: KeyLockerRefereeClient = {
      nodeId: 'kl_noop',
      status: async () => ({
        leaderNodeId: null,
        term: 0,
        clusterEpoch: 0,
        minSafeRevision: 0,
        expiresAtMs: 0,
        remainingMs: 0,
      }),
      acquire: async () => ({
        ok: false,
        reason: 'lease_held',
        leaderNodeId: 'a',
        term: 1,
        clusterEpoch: 1,
        minSafeRevision: 0,
      }),
      renew: async () => ({ ok: false, reason: 'lease_lost' }),
      release: async () => ({ ok: false }),
    };

    try {
      const mitmFetch: typeof fetch = async (input, init) => {
        const res = await fetch(input, init);
        if (String(input).endsWith('/kl/v1/peer/handoff') && res.ok) {
          const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
            challengeB: string;
            replacementEvidence: AttestationEvidence;
            senderChallengeB: string;
          };
          const realBody = (await res.json()) as { packet: unknown; senderEvidence: AttestationEvidence };
          const senderQuoteHash = createHash('sha256')
            .update(Buffer.from(realBody.senderEvidence.quote, 'base64url'))
            .digest('hex');
          const forgedPacket = await sealPeerHandoffState({
            state: {
              clusterEpoch: 1,
              stateRevision: 999,
              activeKeyVersion: 1,
              wrappingKeys: [{ version: 1, keyBase64Url: Buffer.alloc(32, 7).toString('base64url') }],
              records: [],
              zeroStorageOptOuts: [],
              purgedOwners: {},
              leases: [],
            },
            recipientEvidence: reqBody.replacementEvidence,
            expectedChallengeB: reqBody.challengeB,
            verifier,
            referenceTimeSeconds: Math.floor(clock / 1000),
            prepareSenderAuth: async () => ({
              senderPrivateKey: attackerKeys.privateKey,
              senderPublicKeyBase64Url: activeKeys.publicKeyBase64Url,
              senderQuoteHash,
              senderChallengeB: reqBody.senderChallengeB,
            }),
          });
          return new Response(JSON.stringify({ packet: forgedPacket, senderEvidence: realBody.senderEvidence }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return res;
      };

      const mitmBackupSync = new KeyLockerPeerSync({
        peerUrl: `http://${activeAddr.host}:${activeAddr.port}`,
        referee: noopReferee,
        allowLoopback: true,
        service: backupService,
        localPrivateKey: backupKeys.privateKey,
        localPublicKeyBase64Url: backupKeys.publicKeyBase64Url,
        peerVerifier: verifier,
        generateSelfPeerEvidence: async ({ challengeB }) =>
          makeEvidence(backupKeys.publicKeyBase64Url, 'kl-backup', 'key-locker', { challengeB }),
        fetchImpl: mitmFetch,
        nowMs: () => clock,
      });
      await assert.rejects(() => mitmBackupSync.pullStateFromActive(), { code: 'PEER_HANDOFF_AUTH_FAILED' });
      assert.equal(backupService.getStateRevision(), 0);
      mitmBackupSync.stop();

      // 2. HttpKeyLockerRefereeClient enforces HTTPS, caches TDX token, re-auths on 401, and falls back to
      //    still-valid cached token if proactive 60-minute refresh fails or hangs.
      assert.throws(() => validateRefereeBaseUrl('http://private-api.briand.app'), { code: 'INVALID_REFEREE_URL' });
      let authCount = 0;
      let rejectFirstLease = true;
      let failChallenge = false;
      let releaseHangingChallenge: (() => void) | undefined;
      let hangNextChallenge = false;
      const refereeClient = new HttpKeyLockerRefereeClient({
        baseUrl: 'https://private-api.briand.app/',
        nodeId: 'kl_boot_1234',
        zone: 'us-central1-a',
        instanceId: '123456',
        pkKL: activeKeys.publicKeyBase64Url,
        nowMs: () => clock,
        generateSelfBundle: async ({ challengeB, sessionId }) => ({
          schemaVersion: 1,
          quote: Buffer.from(`quote:${challengeB}:${sessionId}`).toString('base64url'),
          collateral: {} as never,
          guestTimeSeconds: Math.floor(clock / 1000),
          gcpPzid: { zone: 'us-central1-a', instanceId: '123456' },
          pkW: activeKeys.publicKeyBase64Url,
          sessionId,
          role: 'key-locker',
          manifest: {} as never,
          source: 'configfs-tsm',
        }),
        fetchImpl: async url => {
          const path = new URL(String(url)).pathname;
          if (path === '/v1/key-locker/referee/challenge') {
            if (failChallenge) return new Response('unavailable', { status: 503 });
            if (hangNextChallenge) {
              hangNextChallenge = false;
              await new Promise<void>(resolve => {
                releaseHangingChallenge = resolve;
              });
            }
            return new Response(JSON.stringify({ challengeB: `ch-${authCount + 1}`, relayPkB: 'pk-relay' }), {
              status: 200,
            });
          }
          if (path === '/v1/key-locker/referee/auth') {
            authCount += 1;
            return new Response(
              JSON.stringify({ refereeToken: `tok-${authCount}`, expiresAtMs: clock + 12 * 3_600_000 }),
              { status: 200 },
            );
          }
          if (path === '/v1/key-locker/referee/lease') {
            if (rejectFirstLease) {
              rejectFirstLease = false;
              return new Response(JSON.stringify({ ok: false, code: 'UNAUTHORIZED' }), { status: 401 });
            }
            return new Response(
              JSON.stringify({
                ok: true,
                term: 1,
                clusterEpoch: 1,
                minSafeRevision: 0,
                leaseTtlMs: 20_000,
                expiresAtMs: clock + 20_000,
              }),
              { status: 200 },
            );
          }
          return new Response('not found', { status: 404 });
        },
      });
      assert.equal((await refereeClient.acquire({ clusterEpoch: 0, stateRevision: 0 })).ok, true);
      assert.equal(authCount, 2); // Initial auth + automatic re-auth on 401!
      await refereeClient.acquire({ clusterEpoch: 1, stateRevision: 0 });
      assert.equal(authCount, 2); // Cached token reused!
      clock += 11 * 3_600_000 + 30 * 60_000;
      failChallenge = true;
      assert.equal((await refereeClient.renew({ term: 1, minSafeRevision: 0 })).ok, true);
      assert.equal(authCount, 2);
      await new Promise(resolve => setTimeout(resolve, 10));
      failChallenge = false;
      hangNextChallenge = true;
      const [r1, r2] = await Promise.all([
        refereeClient.renew({ term: 1, minSafeRevision: 0 }),
        refereeClient.renew({ term: 1, minSafeRevision: 0 }),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(authCount, 2);
      releaseHangingChallenge?.();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(authCount, 3);
    } finally {
      await closeServer(activePeerServer);
    }
  });

  it('unifies credential retirement across purge and opt-out (preserving generation floor & unexpired lease fence)', async () => {
    const kl = makeService({ leaseDurationMs: 60_000 });

    // 1. Grant generation monotonicity + lease generation binding (keeps expiry fence active on supersede).
    const owner = 'did:dht:alice-gen';
    await kl.putBundle(makeBundle(owner, { grantGeneration: 2 }), INTERACTIVE_OPT);
    await assert.rejects(() => kl.putBundle(makeBundle(owner, { grantGeneration: 2 }), INTERACTIVE_OPT), {
      code: 'STALE_GRANT_GENERATION',
    });
    await assert.rejects(() => kl.putBundle(makeBundle(owner, { grantGeneration: 1 }), INTERACTIVE_OPT), {
      code: 'STALE_GRANT_GENERATION',
    });

    const [w1, w2] = await Promise.all([generatePeerKeyPair(), generatePeerKeyPair()]);
    const lease1 = await issueAndWake(kl, {
      ownerDid: owner,
      workerPk: w1.publicKeyBase64Url,
      sessionId: 'sess-gen-1',
    });
    assert.equal(kl.getActiveLease(owner)?.grantGeneration, 2);

    // Refresh enrollment to gen 3 while gen 2 worker is still running -> superseded renewal refused, fence kept.
    await kl.putBundle(makeBundle(owner, { grantGeneration: 3 }), INTERACTIVE_OPT);
    assert.equal(kl.getOwnerStatus({ ownerDid: owner }).nextGrantGeneration, 4);
    const supersededRenew = await kl.renewLease({
      ownerDid: owner,
      sessionId: 'sess-gen-1',
      leaseId: lease1.leaseId,
    });
    assert.equal(supersededRenew.ok, false);
    assert.equal(supersededRenew.reason, 'grant_superseded');
    assert.ok(kl.getActiveLease(owner));

    // 2. Opt-out retires bundle WITHOUT resetting generation tracking OR clearing the unexpired lease fence!
    await kl.setZeroStorageOptOut(owner, true);
    assert.equal(kl.getOwnerStatus({ ownerDid: owner }).enrolled, false);
    assert.equal(kl.getOwnerStatus({ ownerDid: owner }).nextGrantGeneration, 4);
    assert.ok(kl.getActiveLease(owner));

    await kl.setZeroStorageOptOut(owner, false);
    assert.equal(kl.getOwnerStatus({ ownerDid: owner }).nextGrantGeneration, 4);
    await assert.rejects(() => kl.putBundle(makeBundle(owner, { grantGeneration: 3 }), INTERACTIVE_OPT), {
      code: 'PURGED_GRANT_GENERATION',
    });
    await kl.putBundle(makeBundle(owner, { grantGeneration: 4 }), INTERACTIVE_OPT);
    await assert.rejects(
      () => issueAndWake(kl, { ownerDid: owner, workerPk: w2.publicKeyBase64Url, sessionId: 'sess-gen-2' }),
      { code: 'LEASE_ACTIVE_FENCING' },
    );

    // 3. Explicit purge also retains generation floor AND preserves unexpired lease fence until expiry/release.
    await kl.purgeOwner(owner, { shredNow: true });
    assert.equal(kl.getOwnerStatus({ ownerDid: owner }).nextGrantGeneration, 5);
    assert.ok(kl.getActiveLease(owner));
    await kl.putBundle(makeBundle(owner, { grantGeneration: 5 }), INTERACTIVE_OPT);
    await assert.rejects(
      () => issueAndWake(kl, { ownerDid: owner, workerPk: w2.publicKeyBase64Url, sessionId: 'sess-gen-3' }),
      { code: 'LEASE_ACTIVE_FENCING' },
    );
  });

  it('serializes concurrent refresh and cross-owner purge key rotation without WRAPPING_KEY_DESTROYED', async () => {
    const pair = await createHaPair();
    try {
      await pair.svcA.putBundle(makeBundle('did:dht:ha-rot-1', { grantGeneration: 1 }), INTERACTIVE_OPT);
      await pair.svcA.putBundle(makeBundle('did:dht:ha-rot-2', { grantGeneration: 1 }), INTERACTIVE_OPT);
      assert.equal(pair.svcA.getActiveKeyVersion(), 1);
      assert.equal(pair.svcB.getActiveKeyVersion(), 1);

      const renewGate = deferred();
      const renewStarted = deferred();
      pair.state.hangRenewA = renewGate.promise;
      pair.state.onHangRenewAStarted = () => renewStarted.resolve();

      const refreshPromise = pair.svcA.putBundle(
        makeBundle('did:dht:ha-rot-1', { grantGeneration: 2 }),
        INTERACTIVE_OPT,
      );
      const purgePromise = pair.svcA.purgeOwner('did:dht:ha-rot-2', { shredNow: true });
      await renewStarted.promise;

      pair.state.partitionAReferee = true;
      renewGate.resolve();
      pair.state.hangRenewA = undefined;
      pair.state.onHangRenewAStarted = undefined;
      await assert.rejects(() => refreshPromise, { code: 'REPLICATION_FENCE_FAILED' });
      await assert.rejects(() => purgePromise, { code: 'NOT_ACTIVE_LEADER' });

      pair.state.partitionAReferee = false;
      await pair.syncA.tick();

      const renewGate2 = deferred();
      const renewStarted2 = deferred();
      pair.state.hangRenewA = renewGate2.promise;
      pair.state.onHangRenewAStarted = () => renewStarted2.resolve();
      const refreshOk = pair.svcA.putBundle(makeBundle('did:dht:ha-rot-1', { grantGeneration: 2 }), INTERACTIVE_OPT);
      const purgeOk = pair.svcA.purgeOwner('did:dht:ha-rot-2', { shredNow: true });
      await renewStarted2.promise;
      renewGate2.resolve();
      pair.state.hangRenewA = undefined;
      pair.state.onHangRenewAStarted = undefined;
      assert.equal((await refreshOk).stored, true);
      assert.equal((await purgeOk).newKeyVersion, 2);
      assert.equal(pair.svcB.getActiveKeyVersion(), 2);

      // Failed refresh after key rotation v1->v2 must leave owner1 intact under v2 (zero WRAPPING_KEY_DESTROYED).
      pair.state.partitionAReferee = true;
      await assert.rejects(
        () => pair.svcA.putBundle(makeBundle('did:dht:ha-rot-1', { grantGeneration: 3 }), INTERACTIVE_OPT),
        { code: 'REPLICATION_FENCE_FAILED' },
      );
      pair.state.partitionAReferee = false;
      await pair.syncA.tick();
      await pair.syncB.tick();

      assert.equal(pair.svcA.getOwnerStatus({ ownerDid: 'did:dht:ha-rot-1' }).keyVersion, 2);
      assert.equal(pair.svcB.getOwnerStatus({ ownerDid: 'did:dht:ha-rot-1' }).keyVersion, 2);
      const w = await generatePeerKeyPair();
      const woke = await issueAndWake(pair.svcA, {
        ownerDid: 'did:dht:ha-rot-1',
        workerPk: w.publicKeyBase64Url,
        sessionId: 'sess-rot-1',
      });
      const opened = await unsealWakeBundleForWorker(woke.sealedBundle, w.privateKey, w.publicKeyBase64Url);
      assert.equal(opened.wake.keyLockerEpoch, 2);
      assert.equal((await pair.svcA.rotateWrappingKey()).newVersion, 3);
      assert.equal(pair.svcB.getActiveKeyVersion(), 3);
      assert.equal(pair.svcB.getOwnerStatus({ ownerDid: 'did:dht:ha-rot-1' }).keyVersion, 3);
    } finally {
      await pair.close();
    }
  });

  it('keeps both nodes clean on Referee drop before commit and fails over with zero re-enrollment', async () => {
    const pair = await createHaPair();
    try {
      await pair.svcA.putBundle(makeBundle('did:dht:pre-drop-existing'), INTERACTIVE_OPT);
      const committedRev = pair.hub.minSafeRevision;

      // Referee request dropped before commit -> neither node mutates RAM, leader steps down, post-heal sync aligns revs.
      pair.state.partitionAReferee = true;
      await assert.rejects(() => pair.svcA.putBundle(makeBundle('did:dht:pre-drop-uncommitted'), INTERACTIVE_OPT), {
        code: 'REPLICATION_FENCE_FAILED',
      });
      assert.equal(pair.svcA.hasBundle('did:dht:pre-drop-uncommitted'), false);
      assert.equal(pair.svcB.hasBundle('did:dht:pre-drop-uncommitted'), false);
      assert.equal(pair.svcA.isServingActive(), false);
      assert.equal(pair.hub.minSafeRevision, committedRev);

      pair.state.partitionAReferee = false;
      await pair.syncA.tick();
      assert.equal(pair.svcA.isServingActive(), true);
      await pair.syncB.tick();
      assert.equal(pair.svcB.getStateRevision(), pair.svcA.getStateRevision());

      // Referee HTTP 503 also steps leader down immediately so (epoch, R+1) is never reused.
      pair.state.throwHttp503OnNextARenew = true;
      await assert.rejects(() => pair.svcA.putBundle(makeBundle('did:dht:pre-drop-503'), INTERACTIVE_OPT), {
        code: 'REPLICATION_FENCE_FAILED',
      });
      assert.equal(pair.svcA.isServingActive(), false);
      await assert.rejects(() => pair.svcA.purgeOwner('did:dht:pre-drop-existing', { shredNow: true }), {
        code: 'NOT_ACTIVE_LEADER',
      });

      // Abrupt leader crash -> backup takes over in SAME epoch=1 with zero re-enrollment and zero unconfirmed enrollment.
      pair.state.partitionPeers = true;
      pair.advanceMono(21_000);
      await pair.syncB.tick();
      assert.equal(pair.svcB.isServingActive(), true);
      assert.equal(pair.svcB.getClusterEpoch(), 1);
      assert.equal(pair.svcB.hasBundle('did:dht:pre-drop-existing'), true);
      assert.equal(pair.svcB.hasBundle('did:dht:pre-drop-uncommitted'), false);
      assert.equal(pair.svcB.hasBundle('did:dht:pre-drop-503'), false);
    } finally {
      await pair.close();
    }
  });

  it('wipes stale backup safely to epoch+1 with wake fence on dropped Referee reply after commit or crash before sync', async () => {
    // Part A: Referee reply dropped AFTER commit -> leader steps down without mutating, backup sees stale_state, wipes cleanly.
    const pairA = await createHaPair();
    try {
      await pairA.svcA.putBundle(makeBundle('did:dht:lost-reply-base'), INTERACTIVE_OPT);
      pairA.state.dropNextARenewReplyAfterCommit = true;
      await assert.rejects(() => pairA.svcA.putBundle(makeBundle('did:dht:lost-reply-unconfirmed'), INTERACTIVE_OPT), {
        code: 'REPLICATION_FENCE_FAILED',
      });
      assert.equal(pairA.svcA.isServingActive(), false);
      assert.equal(pairA.svcA.hasBundle('did:dht:lost-reply-unconfirmed'), false);
      assert.equal(pairA.svcB.hasBundle('did:dht:lost-reply-unconfirmed'), false);
      assert.ok(pairA.hub.minSafeRevision > pairA.svcB.getStateRevision());

      pairA.state.partitionPeers = true;
      pairA.advanceMono(21_000);
      await pairA.syncB.tick();
      assert.equal(pairA.svcB.isServingActive(), false);
      await pairA.syncB.tick();
      assert.equal(pairA.svcB.isServingActive(), true);
      assert.equal(pairA.svcB.getClusterEpoch(), 2);
      assert.equal(pairA.svcB.hasBundle('did:dht:lost-reply-unconfirmed'), false);

      // Fresh-epoch wake fence blocks wakes until leaseDuration + grace elapses.
      await pairA.svcB.putBundle(makeBundle('did:dht:lost-reply-fence'), INTERACTIVE_OPT);
      const w = await generatePeerKeyPair();
      await assert.rejects(
        () =>
          issueAndWake(pairA.svcB, {
            ownerDid: 'did:dht:lost-reply-fence',
            workerPk: w.publicKeyBase64Url,
            sessionId: 'sess-fence',
          }),
        { code: 'LEASE_ACTIVE_FENCING' },
      );
      pairA.advanceClock(65_000);
      const woke = await issueAndWake(pairA.svcB, {
        ownerDid: 'did:dht:lost-reply-fence',
        workerPk: w.publicKeyBase64Url,
        sessionId: 'sess-fence-ok',
      });
      assert.ok(woke.leaseId.startsWith('lease-'));
    } finally {
      await pairA.close();
    }

    // Part B: Leader commits purge on Referee and crashes before post-commit sync -> zero ghost purge on failover.
    const pairB = await createHaPair();
    try {
      await pairB.svcA.putBundle(makeBundle('did:dht:ghost-purge-victim'), INTERACTIVE_OPT);
      pairB.state.dropNextSyncNotifyToB = true;
      await pairB.svcA.purgeOwner('did:dht:ghost-purge-victim', { shredNow: true });
      assert.equal(pairB.svcA.hasBundle('did:dht:ghost-purge-victim'), false);
      assert.equal(pairB.svcB.hasBundle('did:dht:ghost-purge-victim'), true);

      pairB.state.partitionPeers = true;
      pairB.advanceMono(21_000);
      await pairB.syncB.tick();
      assert.equal(pairB.svcB.isServingActive(), false);
      await pairB.syncB.tick();
      assert.equal(pairB.svcB.isServingActive(), true);
      assert.equal(pairB.svcB.getClusterEpoch(), 2);
      assert.equal(pairB.svcB.hasBundle('did:dht:ghost-purge-victim'), false);
    } finally {
      await pairB.close();
    }
  });

  it('recovers backup on successive writes after missed sync ACK and fails over safely on leader crash', async () => {
    // Part A: Missed sync on M1 -> M2 catches backup up cleanly; ACK drop on M3 + crash before M4 preserves M1..M3.
    const pairA = await createHaPair();
    try {
      pairA.state.dropNextSyncNotifyToB = true;
      await pairA.svcA.putBundle(makeBundle('did:dht:seq-m1'), INTERACTIVE_OPT);
      assert.equal(pairA.svcB.hasBundle('did:dht:seq-m1'), false);

      await pairA.svcA.putBundle(makeBundle('did:dht:seq-m2'), INTERACTIVE_OPT);
      assert.equal(pairA.svcB.hasBundle('did:dht:seq-m1'), true);
      assert.equal(pairA.svcB.hasBundle('did:dht:seq-m2'), true);
      assert.equal(pairA.svcB.getStateRevision(), pairA.svcA.getStateRevision());

      pairA.state.dropNextSyncAckFromB = true;
      await pairA.svcA.putBundle(makeBundle('did:dht:seq-m3'), INTERACTIVE_OPT);
      assert.equal(pairA.svcA.hasBundle('did:dht:seq-m3'), true);
      assert.equal(pairA.svcB.hasBundle('did:dht:seq-m3'), true);

      pairA.state.partitionAReferee = true;
      await assert.rejects(() => pairA.svcA.putBundle(makeBundle('did:dht:seq-m4-unconfirmed'), INTERACTIVE_OPT), {
        code: 'REPLICATION_FENCE_FAILED',
      });
      pairA.state.partitionPeers = true;
      pairA.advanceMono(21_000);
      await pairA.syncB.tick();
      assert.equal(pairA.svcB.isServingActive(), true);
      assert.equal(pairA.svcB.getClusterEpoch(), 1);
      assert.equal(pairA.svcB.hasBundle('did:dht:seq-m1'), true);
      assert.equal(pairA.svcB.hasBundle('did:dht:seq-m2'), true);
      assert.equal(pairA.svcB.hasBundle('did:dht:seq-m3'), true);
      assert.equal(pairA.svcB.hasBundle('did:dht:seq-m4-unconfirmed'), false);
    } finally {
      await pairA.close();
    }

    // Part B: Backup missed M1 before M2 fails on Referee + A crashes -> backup safely wipes (never serves M2).
    const pairB = await createHaPair();
    try {
      pairB.state.dropNextSyncNotifyToB = true;
      await pairB.svcA.putBundle(makeBundle('did:dht:seq-miss-m1'), INTERACTIVE_OPT);
      pairB.state.partitionAReferee = true;
      await assert.rejects(() => pairB.svcA.putBundle(makeBundle('did:dht:seq-miss-m2'), INTERACTIVE_OPT), {
        code: 'REPLICATION_FENCE_FAILED',
      });
      pairB.state.partitionPeers = true;
      pairB.advanceMono(21_000);
      await pairB.syncB.tick();
      assert.equal(pairB.svcB.isServingActive(), false);
      await pairB.syncB.tick();
      assert.equal(pairB.svcB.isServingActive(), true);
      assert.equal(pairB.svcB.getClusterEpoch(), 2);
      assert.equal(pairB.svcB.hasBundle('did:dht:seq-miss-m2'), false);
    } finally {
      await pairB.close();
    }
  });

  it('keeps backup sync outside withStateMutationLock so hung or unavailable backup never blocks unrelated owners', async () => {
    let failNextAfterCommitHook = false;
    const pair = await createHaPair({
      onAfterCommitA: async (rev, defaultSync) => {
        if (failNextAfterCommitHook) {
          failNextAfterCommitHook = false;
          throw new Error('Simulated post-commit backup sync exception');
        }
        await defaultSync(rev);
      },
    });
    try {
      await pair.svcA.putBundle(makeBundle('did:dht:nonblock-1', { grantGeneration: 1 }), INTERACTIVE_OPT);
      await pair.svcA.putBundle(makeBundle('did:dht:nonblock-2', { grantGeneration: 1 }), INTERACTIVE_OPT);
      const w = await generatePeerKeyPair();
      const wake2 = await issueAndWake(pair.svcA, {
        ownerDid: 'did:dht:nonblock-2',
        workerPk: w.publicKeyBase64Url,
        sessionId: 'sess-nb-2',
      });

      const hangStarted = deferred();
      const hangRelease = deferred();
      pair.state.hangNotifyToBForRevision = pair.svcA.getStateRevision() + 1;
      pair.state.onHangNotifyStarted = hangStarted.resolve;
      pair.state.hangNotifyPromise = hangRelease.promise;
      pair.state.return503OnPeerNotifyA = true;

      let owner1Settled = false;
      const owner1Refresh = pair.svcA
        .putBundle(makeBundle('did:dht:nonblock-1', { grantGeneration: 2 }), INTERACTIVE_OPT)
        .then(res => {
          owner1Settled = true;
          return res;
        });
      await hangStarted.promise;
      pair.state.onHangNotifyStarted = undefined;

      // Owner1 is committed to live RAM & Referee while its backup sync is still hung outside the lock.
      assert.equal(owner1Settled, false);
      assert.equal(pair.svcA.getOwnerStatus({ ownerDid: 'did:dht:nonblock-1' }).grantGeneration, 2);

      // Unrelated owner3 putBundle and owner2 renewLease complete immediately while owner1's backup sync hangs.
      assert.equal((await pair.svcA.putBundle(makeBundle('did:dht:nonblock-3'), INTERACTIVE_OPT)).stored, true);
      assert.equal(pair.svcA.hasBundle('did:dht:nonblock-3'), true);
      assert.equal(owner1Settled, false);

      assert.equal(
        (
          await pair.svcA.renewLease({
            ownerDid: 'did:dht:nonblock-2',
            sessionId: 'sess-nb-2',
            leaseId: wake2.leaseId,
          })
        ).ok,
        true,
      );
      assert.equal(owner1Settled, false);

      // Throwing onAfterCommit hook must never fail an already-committed write.
      failNextAfterCommitHook = true;
      assert.equal((await pair.svcA.putBundle(makeBundle('did:dht:nonblock-4'), INTERACTIVE_OPT)).stored, true);
      assert.equal(pair.svcA.hasBundle('did:dht:nonblock-4'), true);

      hangRelease.resolve();
      pair.state.hangNotifyPromise = undefined;
      pair.state.hangNotifyToBForRevision = undefined;
      pair.state.return503OnPeerNotifyA = false;
      assert.equal((await owner1Refresh).stored, true);
    } finally {
      await pair.close();
    }
  });

  it('prevents late RAM mutation from hanging Referee commits and hanging DWN checks across lease expiry and epoch reset', async () => {
    let dwnGate: ReturnType<typeof deferred> | undefined;
    let onDwnStarted: (() => void) | undefined;
    const pair = await createHaPair({
      revocationA: async () => {
        if (dwnGate) {
          onDwnStarted?.();
          await dwnGate.promise;
          return { revoked: true, reason: 'revoked' };
        }
        return { revoked: false };
      },
    });
    try {
      const w = await generatePeerKeyPair();
      await pair.svcA.putBundle(makeBundle('did:dht:hang-base'), INTERACTIVE_OPT);

      // Part A: Inline isServingActive() lease expiry immediately aborts hanging Referee commit via termAbortController.
      const inlineStarted = deferred();
      const inlineGate = deferred();
      pair.state.onHangRenewAStarted = inlineStarted.resolve;
      pair.state.hangRenewA = inlineGate.promise;
      const inlineErr = pair.svcA.putBundle(makeBundle('did:dht:hang-inline'), INTERACTIVE_OPT).then(
        () => null,
        err => err as KeyLockerError,
      );
      await inlineStarted.promise;
      pair.state.onHangRenewAStarted = undefined;

      pair.advanceMono(18_000);
      assert.equal(pair.svcA.isServingActive(), false);
      assert.equal((await inlineErr)?.code, 'NOT_ACTIVE_LEADER');
      assert.equal(pair.svcA.hasBundle('did:dht:hang-inline'), false);
      inlineGate.resolve();
      pair.state.hangRenewA = undefined;

      // Part B: Hanging Referee renew during renewLease outlives lease -> B takes over, A imports, B purges -> zero resurrection.
      pair.advanceMono(4_000);
      await pair.syncA.tick();
      await pair.svcA.putBundle(makeBundle('did:dht:hang-renew-owner'), INTERACTIVE_OPT);
      const wake1 = await issueAndWake(pair.svcA, {
        ownerDid: 'did:dht:hang-renew-owner',
        workerPk: w.publicKeyBase64Url,
        sessionId: 'sess-hang-renew',
      });

      const renewStarted = deferred();
      const renewGate = deferred();
      pair.state.onHangRenewAStarted = renewStarted.resolve;
      pair.state.hangRenewA = renewGate.promise;
      pair.state.partitionAReferee = true;
      const hungRenewErr = pair.svcA
        .renewLease({ ownerDid: 'did:dht:hang-renew-owner', sessionId: 'sess-hang-renew', leaseId: wake1.leaseId })
        .then(
          () => null,
          err => err as KeyLockerError,
        );
      await renewStarted.promise;
      pair.state.onHangRenewAStarted = undefined;

      pair.advanceMono(21_000);
      await pair.syncA.tick();
      await pair.syncB.tick();
      assert.equal(pair.svcB.isServingActive(), true);
      pair.state.partitionAReferee = false;
      renewGate.resolve();
      pair.state.hangRenewA = undefined;
      assert.equal((await hungRenewErr)?.code, 'NOT_ACTIVE_LEADER');
      await pair.syncA.tick();
      assert.equal(pair.svcA.getStateRevision(), pair.svcB.getStateRevision());

      await pair.svcB.purgeOwner('did:dht:hang-renew-owner', { shredNow: true });
      assert.equal(pair.svcA.hasBundle('did:dht:hang-renew-owner'), false);
      pair.state.partitionPeers = true;
      pair.state.partitionBReferee = true;
      pair.advanceMono(21_000);
      await pair.syncB.tick();
      await pair.syncA.tick();
      assert.equal(pair.svcA.isServingActive(), true);
      assert.equal(pair.svcA.hasBundle('did:dht:hang-renew-owner'), false);

      // Part C: Hanging DWN revocation check across lease expiry + failover AND cross-epoch reset (stateGeneration guard).
      pair.state.partitionPeers = false;
      pair.state.partitionBReferee = false;
      await pair.svcA.putBundle(makeBundle('did:dht:hang-dwn-owner', { grantGeneration: 1 }), INTERACTIVE_OPT);
      const wake2 = await issueAndWake(pair.svcA, {
        ownerDid: 'did:dht:hang-dwn-owner',
        workerPk: w.publicKeyBase64Url,
        sessionId: 'sess-hang-dwn',
      });

      const dwnStarted = deferred();
      dwnGate = deferred();
      onDwnStarted = dwnStarted.resolve;
      const hungDwnErr = pair.svcA
        .renewLease({ ownerDid: 'did:dht:hang-dwn-owner', sessionId: 'sess-hang-dwn', leaseId: wake2.leaseId })
        .then(
          () => null,
          err => err as KeyLockerError,
        );
      await dwnStarted.promise;
      onDwnStarted = undefined;

      pair.state.partitionAReferee = true;
      pair.advanceMono(21_000);
      await pair.syncA.tick();
      await pair.syncB.tick();
      assert.equal(pair.svcB.isServingActive(), true);
      pair.state.partitionAReferee = false;
      await pair.syncA.tick();
      const revAfterImport = pair.svcA.getStateRevision();
      dwnGate.resolve();
      dwnGate = undefined;
      assert.equal((await hungDwnErr)?.code, 'NOT_ACTIVE_LEADER');
      assert.equal(pair.svcA.getStateRevision(), revAfterImport);
      assert.equal(pair.svcA.hasBundle('did:dht:hang-dwn-owner'), true);

      // Cross-epoch stale DWN revocation during wakeUnwrap MUST NOT purge brand-new Epoch 2 gen=1 bundle.
      pair.state.partitionBReferee = true;
      pair.advanceMono(21_000);
      await pair.syncB.tick();
      await pair.syncA.tick();
      await pair.svcA.putBundle(makeBundle('did:dht:hang-xepoch', { grantGeneration: 1 }), INTERACTIVE_OPT);
      const xepochStarted = deferred();
      dwnGate = deferred();
      onDwnStarted = xepochStarted.resolve;
      const staleWakeErr = issueAndWake(pair.svcA, {
        ownerDid: 'did:dht:hang-xepoch',
        workerPk: w.publicKeyBase64Url,
        sessionId: 'sess-xepoch',
      }).then(
        () => null,
        err => err as KeyLockerError,
      );
      await xepochStarted.promise;
      onDwnStarted = undefined;

      pair.svcA.demoteToBackup();
      pair.svcA.resetStateForNewEpoch(2);
      pair.hub.clusterEpoch = 2;
      pair.hub.minSafeRevision = 0;
      pair.hub.leaderNodeId = null;
      pair.hub.expiresAtMs = 0;
      await pair.syncA.tick();
      assert.equal(pair.svcA.getClusterEpoch(), 2);
      await pair.svcA.putBundle(makeBundle('did:dht:hang-xepoch', { grantGeneration: 1 }), INTERACTIVE_OPT);

      dwnGate.resolve();
      dwnGate = undefined;
      assert.equal((await staleWakeErr)?.code, 'NOT_ACTIVE_LEADER');
      assert.equal(pair.svcA.hasBundle('did:dht:hang-xepoch'), true);
    } finally {
      await pair.close();
    }
  });

  it('enforces safe planned SIGTERM drain and sticky draining guard against demoteToBackup takeover', async () => {
    // Part A: Planned drain steps down BEFORE referee.release, syncs final rev, pokes takeover, AND sticky `draining`
    // prevents `demoteToBackup()` from reopening takeover while release is still in flight (before `stop()`).
    let activeDuringRelease: boolean | undefined;
    let serviceDrainingAfterDemote: boolean | undefined;
    let takeoverDuringRelease: boolean | undefined;
    const pair = await createHaPair({
      onReleaseA: async () => {
        activeDuringRelease = pair.svcA.isServingActive();
        serviceDrainingAfterDemote = pair.svcA.isDraining();
        takeoverDuringRelease = await pair.syncA.handlePeerNotify({ mode: 'takeover' });
      },
    });
    try {
      await pair.svcA.putBundle(makeBundle('did:dht:drain-owner'), INTERACTIVE_OPT);
      assert.deepEqual(await pair.syncA.drainAndReleaseLease(5_000), { synced: true, released: true });
      assert.equal(activeDuringRelease, false);
      assert.equal(serviceDrainingAfterDemote, false);
      assert.equal(takeoverDuringRelease, false);
      assert.equal(pair.svcA.isServingActive(), false);
      assert.equal(pair.svcB.isServingActive(), true);
      assert.equal(pair.svcB.hasBundle('did:dht:drain-owner'), true);
      await assert.rejects(() => pair.svcA.putBundle(makeBundle('did:dht:drain-after'), INTERACTIVE_OPT), {
        code: 'NOT_ACTIVE_LEADER',
      });
    } finally {
      await pair.close();
    }

    // Part B: Calling drainAndReleaseLease on a backup while acquire is hanging releases orphaned lease and never promotes.
    const pair2 = await createHaPair();
    try {
      await pair2.syncA.drainAndReleaseLease(5_000);
      pair2.svcB.demoteToBackup();
      await pair2.hub.clientFor('kl_b').release({ term: pair2.syncB.getCurrentTerm(), minSafeRevision: 0 });
      const acqStarted = deferred();
      const acqGate = deferred();
      pair2.state.onHangAcquireBStarted = acqStarted.resolve;
      pair2.state.hangAcquireB = acqGate.promise;
      const tickPromise = pair2.syncB.tick();
      await acqStarted.promise;
      pair2.state.onHangAcquireBStarted = undefined;

      const drainWhileAcquiring = pair2.syncB.drainAndReleaseLease(5_000);
      acqGate.resolve();
      pair2.state.hangAcquireB = undefined;
      assert.deepEqual(await drainWhileAcquiring, { synced: false, released: false });
      await tickPromise;
      assert.equal(pair2.svcB.isServingActive(), false);
      assert.equal(pair2.svcB.isAcceptingControlRequests(), false);
      assert.equal(pair2.hub.leaderNodeId, null);
    } finally {
      await pair2.close();
    }
  });

  it('fails closed on malformed Referee JSON, sends Connection: close on 503 NOT_ACTIVE_LEADER, isolates pendingBrowserAttestations by owner, and enforces beginDrain', async () => {
    // 1. validateRefereeBaseUrl rejects credentials, query strings, and fragments.
    for (const badUrl of [
      'https://user:pass@private-api.briand.app',
      'https://private-api.briand.app/?foo=bar',
      'https://private-api.briand.app/#frag',
    ]) {
      assert.throws(() => validateRefereeBaseUrl(badUrl), { code: 'INVALID_REFEREE_URL' });
    }

    // 2. HttpKeyLockerRefereeClient fails closed (INVALID_REFEREE_RESPONSE) on malformed 200/409, status 409, and leaseTtlMs <= 0.
    let leaseResponse: () => Response = () => new Response('{"ok":true,', { status: 200 });
    const badJsonRef = new HttpKeyLockerRefereeClient({
      baseUrl: 'https://private-api.briand.app',
      nodeId: 'kl_malformed_json',
      zone: 'us-central1-a',
      instanceId: '999',
      pkKL: 'A'.repeat(43),
      generateSelfBundle: async () => ({
        schemaVersion: 1,
        quote: 'AAAA',
        collateral: {} as never,
        guestTimeSeconds: NOW_SEC,
        gcpPzid: { zone: 'us-central1-a', instanceId: '999' },
        pkW: 'A'.repeat(43),
        sessionId: 'kl_malformed_json',
        role: 'key-locker',
        manifest: {} as never,
        source: 'configfs-tsm',
      }),
      fetchImpl: async url => {
        const p = new URL(String(url)).pathname;
        if (p.endsWith('/challenge')) return new Response(JSON.stringify({ challengeB: 'c', relayPkB: 'p' }));
        if (p.endsWith('/auth')) {
          return new Response(JSON.stringify({ refereeToken: 't', expiresAtMs: Date.now() + 60_000 }));
        }
        return leaseResponse();
      },
    });
    for (const makeRes of [
      () => new Response('{"ok":true,', { status: 200 }),
      () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      () =>
        new Response(
          JSON.stringify({
            ok: true,
            term: 1,
            clusterEpoch: 1,
            minSafeRevision: 0,
            leaseTtlMs: 0,
            expiresAtMs: NOW_MS,
          }),
          { status: 200 },
        ),
      () => new Response('<html>502/409 proxy error</html>', { status: 409 }),
      () => new Response(JSON.stringify({ ok: true }), { status: 409 }),
    ]) {
      leaseResponse = makeRes;
      await assert.rejects(() => badJsonRef.acquire({ clusterEpoch: 1, stateRevision: 1 }), {
        code: 'INVALID_REFEREE_RESPONSE',
      });
    }
    leaseResponse = () => new Response(JSON.stringify({ ok: false, reason: 'lease_held' }), { status: 409 });
    await assert.rejects(() => badJsonRef.status(), { code: 'INVALID_REFEREE_RESPONSE' });
    // `release` 409 `{ ok: false }` (without `reason`, matching private-api vm-allocator-do.ts) returns cleanly.
    leaseResponse = () => new Response(JSON.stringify({ ok: false }), { status: 409 });
    assert.deepEqual(await badJsonRef.release({ term: 1, minSafeRevision: 1 }), { ok: false });

    // 3. Control-plane 503 NOT_ACTIVE_LEADER sends `Connection: close` on /healthz and challenge endpoints.
    const backupCtrl = await startControlServer(makeService({ zone: 'us-central1-b', role: 'backup' }), {
      sessionId: 'backup-ctrl',
    });
    try {
      const healthRes = await fetch(`${backupCtrl.baseUrl}/healthz`);
      assert.equal(healthRes.status, 503);
      assert.equal(healthRes.headers.get('connection')?.toLowerCase(), 'close');
      const chalRes = await fetch(`${backupCtrl.baseUrl}/kl/v1/challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ purpose: 'wake' }),
      });
      assert.equal(chalRes.status, 503);
      assert.equal(chalRes.headers.get('connection')?.toLowerCase(), 'close');
    } finally {
      await backupCtrl.close();
    }

    // 4. pendingBrowserAttestations enforces owner isolation: Mallory cannot consume or DoS Alice's challenge.
    const activeSvc = makeService();
    const activeCtrl = await startControlServer(activeSvc, { sessionId: 'active-iso-ctrl' });
    try {
      const client = new KeyLockerClient({ baseUrl: activeCtrl.baseUrl, allowLoopback: true, nowMs: () => NOW_MS });
      const [wAlice, wMallory, bAlice] = await Promise.all([
        generateX25519RawKeyPair(),
        generateX25519RawKeyPair(),
        generateX25519RawKeyPair(),
      ]);
      const aliceDid = 'did:dht:alice-iso';
      const aliceToken = await client.ensureWorkerToken(aliceDid, async challengeB =>
        makeEvidence(wAlice.publicKeyBase64Url, 'w-alice', 'worker', { challengeB }),
      );
      const malloryToken = await client.ensureWorkerToken('did:dht:mallory-iso', async challengeB =>
        makeEvidence(wMallory.publicKeyBase64Url, 'w-mallory', 'worker', { challengeB }),
      );

      const envelope = await sealBrowserAction({
        client,
        browserKeys: bAlice,
        workerToken: aliceToken,
        action: {
          action: 'put_bundle',
          bundle: makeBundle(aliceDid),
          interactiveDelegateDid: 'did:jwk:alice-browser',
        },
      });

      // Mallory tries to consume Alice's challenge -> rejected 403 CHALLENGE_INVALID and does NOT delete Alice's slot.
      await assert.rejects(() => client.forwardBrowserAction({ ...envelope, workerToken: malloryToken }), {
        code: 'CHALLENGE_INVALID',
      });

      // Alice then completes her own sealed put_bundle with the unconsumed challengeB -> succeeds.
      assert.equal((await client.forwardBrowserAction({ ...envelope, workerToken: aliceToken })).stored, true);
      assert.equal(activeSvc.hasBundle(aliceDid), true);
    } finally {
      await activeCtrl.close();
    }

    // 5. peerSync.beginDrain() immediately blocks control writes + backup takeover (even after demoteToBackup),
    //    and leaseTtlMs <= safetyMarginMs fails closed without promoting.
    const shortTtlPair = await createHaPair({ leaseTtlMs: 2_000, bootstrap: false });
    try {
      await shortTtlPair.syncA.tick();
      assert.equal(shortTtlPair.svcA.isServingActive(), false);
    } finally {
      await shortTtlPair.close();
    }

    const drainPair = await createHaPair();
    try {
      drainPair.syncA.beginDrain();
      assert.equal(drainPair.svcA.isDraining(), true);
      assert.equal(drainPair.svcA.isAcceptingControlRequests(), false);
      await assert.rejects(() => drainPair.svcA.putBundle(makeBundle('did:dht:begin-drain'), INTERACTIVE_OPT), {
        code: 'NOT_ACTIVE_LEADER',
      });

      drainPair.syncB.beginDrain();
      drainPair.svcB.demoteToBackup();
      assert.equal(drainPair.svcB.isDraining(), false);
      assert.equal(await drainPair.syncB.handlePeerNotify({ mode: 'takeover' }), false);
    } finally {
      await drainPair.close();
    }
  });
});
