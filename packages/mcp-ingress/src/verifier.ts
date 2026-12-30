import type {
  PinnedManifestPublicKey,
  ReleaseManifestPayload,
  TdxVerifierBackend,
} from '../../shared/src/confidential-attestation.js';
import { createEnclaveAttestationVerifier } from '../../shared/src/enclave-verifier.js';
import type { PinnedRekorLogKey, PinnedRekorLoggingKey } from '../../shared/src/rekor-proof.js';
import { createMcpIngressError, type McpIngressAttestationVerifier } from './types.js';

export interface McpIngressAttestationVerifierConfig {
  localPkB: string;
  pinnedManifestKeys: readonly PinnedManifestPublicKey[];
  pinnedRekorLogs: readonly PinnedRekorLogKey[];
  pinnedRekorLoggingKeys: readonly PinnedRekorLoggingKey[];
  expectedTrustRootsSha256: string;
  verifierBackend: TdxVerifierBackend;
  expectedChannel?: ReleaseManifestPayload['channel'];
  requireCcel?: boolean;
}

/**
 * Production Intel TDX attestation verifier for MCP Front Door backed by shared `createEnclaveAttestationVerifier`.
 */
export function createMcpIngressAttestationVerifier(
  config: McpIngressAttestationVerifierConfig,
): McpIngressAttestationVerifier {
  return createEnclaveAttestationVerifier<'worker' | 'mcp-ingress'>({
    ...config,
    localRole: 'mcp-ingress',
    createError: createMcpIngressError,
  });
}
