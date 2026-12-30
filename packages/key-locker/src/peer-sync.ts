import { createHash, randomBytes } from 'node:crypto';
import {
  EnclaveHaCoordinator,
  type EnclavePeerNotifyMode,
  type EnclavePeerNotifyRequest,
  type ObservedEnclavePeerHealth,
} from '../../shared/src/enclave-ha.js';
import { postEnclavePeerJson } from '../../shared/src/enclave-ha-http.js';
import { validateKeyLockerBaseUrl } from './client.js';
import type { EncryptedPeerHandoffPacket } from './peer-handoff.js';
import type { KeyLockerService } from './service.js';
import {
  KeyLockerError,
  assertReleaseGovernanceResult,
  type AttestationEvidence,
  type AttestationVerifier,
  type KeyLockerRefereeClient,
} from './types.js';

export type { EnclavePeerNotifyMode as PeerNotifyMode, EnclavePeerNotifyRequest as PeerNotifyRequest };

export interface KeyLockerPeerSyncOptions {
  peerUrl: string;
  referee: KeyLockerRefereeClient;
  allowLoopback?: boolean;
  service: KeyLockerService;
  localPrivateKey: CryptoKey;
  localPublicKeyBase64Url: string;
  peerVerifier: AttestationVerifier;
  generateSelfPeerEvidence: (input: { challengeB: string; pkB: string }) => Promise<AttestationEvidence>;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  monotonicNowMs?: () => number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  syncTimeoutMs?: number;
  safetyMarginMs?: number;
  staleEpochConfirmTicks?: number;
  maxYieldTicks?: number;
  log?: (msg: string) => void;
}

/**
 * Referee-backed 2-VM Active/Backup HA coordinator for Intel TDX Key Locker,
 * delegating leadership/commit/failover state machine to shared `EnclaveHaCoordinator`.
 */
export class KeyLockerPeerSync extends EnclaveHaCoordinator {
  declare readonly peerUrl: string;

  constructor(options: KeyLockerPeerSyncOptions) {
    const peerUrl = validateKeyLockerBaseUrl(options.peerUrl, { allowLoopback: options.allowLoopback });
    const fetchImpl = options.fetchImpl ?? fetch;
    const nowMs = options.nowMs ?? (() => Date.now());
    const timeoutMs = Math.max(1_000, options.timeoutMs ?? 25_000);
    const log = options.log ?? (() => {});

    const postPeer = <T>(path: string, body: unknown): Promise<T | undefined> =>
      postEnclavePeerJson<T>(fetchImpl, peerUrl, path, body, timeoutMs);

    super({
      peerUrl,
      notifyPath: '/kl/v1/peer/notify',
      healthPkField: 'pkKL',
      referee: options.referee,
      host: options.service,
      fetchImpl,
      monotonicNowMs: options.monotonicNowMs,
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs,
      syncTimeoutMs: options.syncTimeoutMs,
      safetyMarginMs: options.safetyMarginMs,
      staleEpochConfirmTicks: options.staleEpochConfirmTicks,
      maxYieldTicks: options.maxYieldTicks,
      fenceWakesOnFreshEpoch: true,
      logPrefix: '[key-locker-peer]',
      log,
      createError: (msg, code, status) => new KeyLockerError(msg, code, status),
      pullStateFromPeer: async (peer: ObservedEnclavePeerHealth, isStopped) => {
        if (!peer.peerPk) return false;
        const chalBody = await postPeer<{ challengeB: string }>('/kl/v1/peer/challenge', { purpose: 'handoff' });
        if (!chalBody) return false;
        const { challengeB } = chalBody;
        const replacementEvidence = await options.generateSelfPeerEvidence({ challengeB, pkB: peer.peerPk });
        const senderChallengeB = randomBytes(32).toString('base64url');
        const handoffBody = await postPeer<{
          packet: EncryptedPeerHandoffPacket;
          senderEvidence: AttestationEvidence;
        }>('/kl/v1/peer/handoff', { challengeB, replacementEvidence, senderChallengeB });
        if (!handoffBody) return false;
        const { packet, senderEvidence } = handoffBody;
        if (!senderEvidence || senderEvidence.challengeB !== senderChallengeB || senderEvidence.pkW !== peer.peerPk) {
          throw new KeyLockerError('Active peer handoff attestation mismatch.', 'PEER_ATTESTATION_FAILED', 403);
        }
        const refSec = Math.floor(nowMs() / 1000);
        const senderCheck = await options.peerVerifier.verify({
          evidence: senderEvidence,
          expectedRole: 'key-locker',
          expectedChallengeB: senderChallengeB,
          referenceTimeSeconds: refSec,
        });
        if (!senderCheck.ok || !senderCheck.quoteHash) {
          throw new KeyLockerError(
            senderCheck.reason ?? 'Active Key Locker peer attestation failed during peer handoff.',
            senderCheck.code ?? 'PEER_ATTESTATION_FAILED',
            403,
          );
        }
        assertReleaseGovernanceResult(senderCheck, 'key-locker', refSec);
        if (isStopped() || options.service.getRole() !== 'backup') return false;
        const expectedQuoteHash = createHash('sha256')
          .update(Buffer.from(replacementEvidence.quote, 'base64url'))
          .digest('hex');
        const imported = await options.service.acceptPeerHandoff({
          packet,
          recipientPrivateKey: options.localPrivateKey,
          recipientPublicKeyBase64Url: options.localPublicKeyBase64Url,
          expectedChallengeB: challengeB,
          expectedQuoteHash,
          expectedSenderPk: peer.peerPk,
          expectedSenderQuoteHash: senderCheck.quoteHash,
          expectedSenderChallengeB: senderChallengeB,
        });
        if (imported) {
          log(
            `[key-locker-peer] synced RAM state from active peer (epoch=${options.service.getClusterEpoch()}, rev=${options.service.getStateRevision()})`,
          );
        }
        return imported;
      },
    });
  }
}
