import { createHash, randomBytes } from 'node:crypto';
import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import {
  EnclaveHaCoordinator,
  sealEncryptedPeerPacket,
  unsealEncryptedPeerPacket,
  type EncryptedEnclavePeerPacket,
  type ObservedEnclavePeerHealth,
  type PeerHandoffSenderAuth,
} from '../../shared/src/enclave-ha.js';
import { postEnclavePeerJson } from '../../shared/src/enclave-ha-http.js';
import type { McpIngressOAuthStore } from './oauth-store.js';
import {
  McpIngressError,
  createMcpIngressError,
  validatePrivatePeerUrl,
  type McpIngressAttestationVerifier,
  type McpIngressPeerState,
  type McpIngressRefereeClient,
} from './types.js';

const MI_AAD_PREFIX = 'briand-mcp-ingress-peer-handoff-v1';
const MI_HKDF_INFO = 'briand-mi-peer-handoff-v1';

/**
 * Seals RAM-only `McpIngressPeerState` (`stateSecret`, `issuerKey`, `tlsCert`, `familySeq`)
 * to a replacement `'mcp-ingress'` TDX VM after enforcing 2-of-3 cosigning AND mandatory 48h Rekor cooling-off.
 */
export async function sealPeerStateForReplica(input: {
  state: McpIngressPeerState;
  recipientEvidence: AttestationEvidenceBundle;
  expectedChallengeB: string;
  verifier: McpIngressAttestationVerifier;
  referenceTimeSeconds: number;
  prepareSenderAuth: () => Promise<PeerHandoffSenderAuth>;
}): Promise<EncryptedEnclavePeerPacket> {
  const check = await input.verifier.verify({
    bundle: input.recipientEvidence,
    expectedRole: 'mcp-ingress',
    expectedChallengeB: input.expectedChallengeB,
    referenceTimeSeconds: input.referenceTimeSeconds,
    requireRekorCoolingOff: true,
  });
  if (!check.ok || !check.quoteHash) {
    throw new McpIngressError(
      check.reason ?? 'Replacement MCP Front Door peer attestation failed.',
      check.code ?? 'PEER_ATTESTATION_FAILED',
      403,
    );
  }
  const senderAuth = await input.prepareSenderAuth();
  return sealEncryptedPeerPacket({
    state: input.state,
    recipientPk: input.recipientEvidence.pkW,
    recipientQuoteHash: check.quoteHash,
    expectedChallengeB: input.expectedChallengeB,
    aadPrefix: MI_AAD_PREFIX,
    hkdfInfo: MI_HKDF_INFO,
    senderAuth,
    createError: createMcpIngressError,
  });
}

export interface McpIngressPeerSyncOptions {
  /** Peer VPC URL in 2-VM HA mode; omit in standalone mode to run the Referee leader-lease loop without peer HTTP. */
  peerUrl?: string;
  referee: McpIngressRefereeClient;
  store: McpIngressOAuthStore;
  localPrivateKey: CryptoKey;
  localPublicKeyBase64Url: string;
  peerVerifier: McpIngressAttestationVerifier;
  generateSelfBundle: (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }) => Promise<AttestationEvidenceBundle>;
  sessionId: string;
  allowLoopback?: boolean;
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
 * Referee-backed HA & standalone leadership coordinator for MCP Front Door,
 * backed by shared `EnclaveHaCoordinator`.
 */
export class McpIngressPeerSync extends EnclaveHaCoordinator {
  constructor(options: McpIngressPeerSyncOptions) {
    const peerUrl = options.peerUrl
      ? validatePrivatePeerUrl(options.peerUrl, { allowLoopback: options.allowLoopback })
      : undefined;
    const fetchImpl = options.fetchImpl ?? fetch;
    const nowMs = options.nowMs ?? (() => Date.now());
    const timeoutMs = Math.max(1_000, options.timeoutMs ?? 25_000);
    const log = options.log ?? (() => {});

    const postPeer = <T>(path: string, body: unknown): Promise<T | undefined> =>
      peerUrl ? postEnclavePeerJson<T>(fetchImpl, peerUrl, path, body, timeoutMs) : Promise.resolve(undefined);

    super({
      peerUrl,
      notifyPath: '/mi/v1/peer/notify',
      healthPkField: 'pkIngress',
      referee: options.referee,
      host: options.store,
      fetchImpl,
      monotonicNowMs: options.monotonicNowMs,
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs,
      syncTimeoutMs: options.syncTimeoutMs,
      safetyMarginMs: options.safetyMarginMs,
      staleEpochConfirmTicks: options.staleEpochConfirmTicks,
      maxYieldTicks: options.maxYieldTicks,
      logPrefix: '[mcp-ingress-peer]',
      log,
      createError: createMcpIngressError,
      pullStateFromPeer: peerUrl
        ? async (peer: ObservedEnclavePeerHealth, isStopped) => {
            if (!peer.peerPk) return false;
            const chal = await postPeer<{ challengeB: string }>('/mi/v1/peer/challenge', {});
            if (!chal?.challengeB) return false;
            const replacementEvidence = await options.generateSelfBundle({
              challengeB: chal.challengeB,
              pkB: peer.peerPk,
              sessionId: options.sessionId,
            });
            const senderChallengeB = randomBytes(32).toString('base64url');
            const handoff = await postPeer<{
              packet: EncryptedEnclavePeerPacket;
              senderEvidence: AttestationEvidenceBundle;
            }>('/mi/v1/peer/handoff', { challengeB: chal.challengeB, replacementEvidence, senderChallengeB });
            if (!handoff?.packet || !handoff.senderEvidence || handoff.senderEvidence.pkW !== peer.peerPk) {
              throw new McpIngressError('Active peer handoff attestation mismatch.', 'PEER_ATTESTATION_FAILED', 403);
            }
            const senderCheck = await options.peerVerifier.verify({
              bundle: handoff.senderEvidence,
              expectedRole: 'mcp-ingress',
              expectedChallengeB: senderChallengeB,
              referenceTimeSeconds: Math.floor(nowMs() / 1000),
              requireRekorCoolingOff: true,
            });
            if (!senderCheck.ok || !senderCheck.quoteHash) {
              throw new McpIngressError(
                senderCheck.reason ?? 'Active peer attestation failed.',
                senderCheck.code ?? 'PEER_ATTESTATION_FAILED',
                403,
              );
            }
            if (isStopped() || options.store.getRole() !== 'backup') return false;
            const expectedQuoteHash = createHash('sha256')
              .update(Buffer.from(replacementEvidence.quote, 'base64url'))
              .digest('hex');
            const state = await unsealEncryptedPeerPacket<McpIngressPeerState>({
              packet: handoff.packet,
              recipientPrivateKey: options.localPrivateKey,
              recipientPublicKeyBase64Url: options.localPublicKeyBase64Url,
              aadPrefix: MI_AAD_PREFIX,
              hkdfInfo: MI_HKDF_INFO,
              expectedChallengeB: chal.challengeB,
              expectedQuoteHash,
              expectedSenderPk: peer.peerPk,
              expectedSenderQuoteHash: senderCheck.quoteHash,
              expectedSenderChallengeB: senderChallengeB,
              createError: createMcpIngressError,
            });
            const imported = options.store.importPeerState(state);
            if (imported) {
              log(
                `[mcp-ingress-peer] synced RAM state from active peer (epoch=${options.store.getClusterEpoch()}, rev=${options.store.getStateRevision()})`,
              );
            }
            return imported;
          }
        : undefined,
    });
  }
}
