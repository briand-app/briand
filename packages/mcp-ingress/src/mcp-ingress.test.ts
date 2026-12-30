import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate, createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { request as httpsRequest, type Server as HttpsServer } from 'node:https';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BRIAND_AGENT_SKILL_MD } from '../../shared/src/briand-skill.js';
import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import { generateChallengeB, generateX25519RawKeyPair } from '../../shared/src/confidential-channel.js';
import {
  MAX_MCP_RPC_BODY_BYTES,
  MAX_MCP_TUNNEL_ENVELOPE_BYTES,
  computeWorkerOAuthApprovalChallenge,
  deriveMcpTunnelSessionKey,
  importMcpTunnelAesKey,
  openMcpTunnelFrame,
  sealMcpTunnelFrame,
  type McpTunnelEnvelope,
  type McpTunnelRequestPayload,
  type WorkerOAuthApprovalPayload,
} from '../../shared/src/confidential-mcp.js';
import { isPrivateOrReservedIp, OAUTH_ADVERTISED_SCOPES } from '../../shared/src/oauth-mcp.js';
import { REKOR_COOLING_OFF_SECONDS } from '../../shared/src/rekor-proof.js';
import { createEnclaveCryptoFixture } from '../../shared/src/test-helpers/enclave-crypto-fixture.js';
import { AcmeCertScheduler, buildDnsCsrDer, provisionAcmeDns01Certificate } from './acme-dns01.js';
import { loadMcpIngressInstanceMetadata, resolveStartupHaMode } from './mcp-ingress-main.js';
import { McpIngressOAuthStore } from './oauth-store.js';
import { McpIngressPeerSync } from './peer-sync.js';
import { HttpMcpIngressRefereeClient } from './referee-client.js';
import {
  createMcpIngressHealthHandler,
  createMcpIngressHealthServer,
  createMcpIngressHttpsServer,
  createMcpIngressPeerServer,
  createMcpIngressPublicHandler,
  listenServer,
} from './server.js';
import {
  McpIngressError,
  assertValidBindHost,
  type McpIngressAttestationVerifier,
  type McpIngressRefereeClient,
  type RefereeAcquireResult,
  type RefereeRenewResult,
  type RefereeStatusResult,
  type ResolveWorkerResult,
  type VolatileTlsCertRecord,
} from './types.js';
import { createMcpIngressAttestationVerifier } from './verifier.js';
import { WorkerTunnelClient } from './worker-tunnel.js';

const NOW_MS = 1_767_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const GCP_ZONE = 'us-central1-a';
const DOMAIN = 'private-mcp.briand.app';
const WORKSPACE_ID = 'ws_0123456789abcdef0123456789abcdef';
const ACCOUNT_ID = 'ac_0123456789abcdef0123456789abcdef';
const SPIFFE_ID = 'spiffe://enbox.id/owner/0123456789abcdef/connector/claude';

const closeServer = (srv: HttpServer | HttpsServer): Promise<void> =>
  new Promise(resolve => {
    srv.closeIdleConnections?.();
    srv.close(() => resolve());
  });

const pkcePair = (verifier = 'v'.repeat(48)) => ({
  verifier,
  challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
});

function signCsrWithEphemeralCa(domain: string, csrDer: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'briand-mi-ca-'));
  try {
    const caKeyPath = join(dir, 'ca.key');
    const caCertPath = join(dir, 'ca.crt');
    const csrPath = join(dir, 'req.der');
    const certPath = join(dir, 'leaf.pem');
    writeFileSync(csrPath, csrDer);
    execFileSync('openssl', ['req', '-inform', 'DER', '-in', csrPath, '-verify', '-noout'], { stdio: 'pipe' });
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        caKeyPath,
        '-out',
        caCertPath,
        '-days',
        '365',
        '-subj',
        `/CN=Test ACME CA ${domain.slice(0, 40)}`,
      ],
      { stdio: 'pipe' },
    );
    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-inform',
        'DER',
        '-in',
        csrPath,
        '-CA',
        caCertPath,
        '-CAkey',
        caKeyPath,
        '-CAcreateserial',
        '-out',
        certPath,
        '-days',
        '90',
      ],
      { stdio: 'pipe' },
    );
    return execFileSync('cat', [certPath], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function generateSelfSignedCert(domain: string): VolatileTlsCertRecord {
  const dir = mkdtempSync(join(tmpdir(), 'briand-mi-cert-'));
  try {
    const certPath = join(dir, 'cert.pem');
    const keyPath = join(dir, 'key.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '30',
        '-subj',
        `/CN=${domain}`,
      ],
      { stdio: 'pipe' },
    );
    const certPem = execFileSync('cat', [certPath], { encoding: 'utf8' });
    const keyPem = execFileSync('cat', [keyPath], { encoding: 'utf8' });
    return { certPem, keyPem, expiresAtMs: Date.parse(new X509Certificate(certPem).validTo) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function createCryptoFixture() {
  const fx = await createEnclaveCryptoFixture({ nowSec: NOW_SEC, gcpZone: GCP_ZONE });
  const makeVerifier = (localPkB: string): McpIngressAttestationVerifier =>
    createMcpIngressAttestationVerifier({
      localPkB,
      pinnedManifestKeys: fx.pinnedManifestKeys,
      pinnedRekorLogs: fx.pinnedRekorLogs,
      pinnedRekorLoggingKeys: fx.pinnedRekorLoggingKeys,
      expectedTrustRootsSha256: fx.trustRootsSha256,
      verifierBackend: fx.strictBackend,
    });
  return { buildEvidence: fx.buildEvidence, makeVerifier };
}

class InMemoryRefereeHub {
  leaderNodeId: string | null = null;
  term = 0;
  clusterEpoch = 0;
  minSafeRevision = 0;
  expiresAtMs = 0;
  renewCalls = 0;
  readonly leaseTtlMs = 20_000;

  constructor(private readonly getMono: () => number) {}

  clientFor(nodeId: string, resolveImpl?: McpIngressRefereeClient['resolveWorker']): McpIngressRefereeClient {
    return {
      nodeId,
      status: async (): Promise<RefereeStatusResult> => {
        const now = this.getMono();
        const active = this.leaderNodeId && now < this.expiresAtMs ? this.leaderNodeId : null;
        return {
          leaderNodeId: active,
          term: this.term,
          clusterEpoch: this.clusterEpoch,
          minSafeRevision: this.minSafeRevision,
          expiresAtMs: active ? this.expiresAtMs : 0,
          remainingMs: active ? Math.max(0, this.expiresAtMs - now) : 0,
        };
      },
      acquire: async ({ clusterEpoch, stateRevision, allowFreshEpoch }): Promise<RefereeAcquireResult> => {
        const now = this.getMono();
        if (this.leaderNodeId && this.leaderNodeId !== nodeId && now < this.expiresAtMs) {
          return {
            ok: false,
            reason: 'lease_held',
            leaderNodeId: this.leaderNodeId,
            term: this.term,
            clusterEpoch: this.clusterEpoch,
            minSafeRevision: this.minSafeRevision,
          };
        }
        const fresh =
          this.clusterEpoch === 0 || (clusterEpoch === this.clusterEpoch && stateRevision >= this.minSafeRevision);
        if (!fresh) {
          if (!allowFreshEpoch) {
            return {
              ok: false,
              reason: 'stale_state',
              term: this.term,
              clusterEpoch: this.clusterEpoch,
              minSafeRevision: this.minSafeRevision,
            };
          }
          this.clusterEpoch += 1;
          this.minSafeRevision = 0;
        } else if (this.clusterEpoch === 0) {
          this.clusterEpoch = 1;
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
      renew: async ({ term, minSafeRevision }): Promise<RefereeRenewResult> => {
        this.renewCalls += 1;
        const now = this.getMono();
        if (this.leaderNodeId !== nodeId || this.term !== term || now >= this.expiresAtMs) {
          return { ok: false, reason: 'lease_lost' };
        }
        this.minSafeRevision = Math.max(this.minSafeRevision, minSafeRevision);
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
      release: async ({ term, minSafeRevision }) => {
        if (this.leaderNodeId === nodeId && this.term === term) {
          this.minSafeRevision = Math.max(this.minSafeRevision, minSafeRevision);
          this.leaderNodeId = null;
          this.expiresAtMs = 0;
          return { ok: true };
        }
        return { ok: false };
      },
      resolveWorker:
        resolveImpl ??
        (async () => ({ ok: false, httpStatus: 503, code: 'WORKSPACE_OFFLINE', error: 'No worker configured.' })),
      putAcmeDns01: async () => ({ ok: true, recordId: 'rec_1', fqdn: `_acme-challenge.${DOMAIN}` }),
      deleteAcmeDns01: async () => ({ ok: true, deleted: true }),
    };
  }
}

async function buildSignedApproval(input: {
  fx: Awaited<ReturnType<typeof createCryptoFixture>>;
  txId: string;
  approvalChallenge: string;
  clientId: string;
  ingressPk: string;
  grantedScopes: string[];
  issuedAtMs?: number;
  entryId?: string;
}) {
  const workerKp = await generateX25519RawKeyPair();
  const approval: WorkerOAuthApprovalPayload = {
    v: 1,
    transactionId: input.txId,
    workspaceId: WORKSPACE_ID,
    accountId: ACCOUNT_ID,
    entryId: input.entryId ?? 'conn_1',
    clientId: input.clientId,
    grantGeneration: 1,
    grantedScopes: input.grantedScopes,
    spiffeId: SPIFFE_ID,
    issuedAtMs: input.issuedAtMs ?? NOW_MS,
  };
  const challengeB = await computeWorkerOAuthApprovalChallenge(input.approvalChallenge, approval);
  const evidence = await input.fx.buildEvidence({
    role: 'worker',
    sessionId: 'sess_worker_1',
    instanceId: '1000000000001',
    pkW: workerKp.publicKeyBase64Url,
    challengeB,
    pkB: input.ingressPk,
  });
  return { approval, evidence };
}

describe('MCP Front Door (@briand/mcp-ingress)', () => {
  it('enforces stateless AEAD OAuth 2.1 (dcr1_/ct1_/mc1_/at1/mr1_), CIMD SSRF, TDX approval, PKCE replay-before-verify, refresh rotation/narrowing/reuse, and RFC 7009 revoke', async () => {
    const fx = await createCryptoFixture();
    const ingressKp = await generateX25519RawKeyPair();
    const verifier = fx.makeVerifier(ingressKp.publicKeyBase64Url);
    let clockMs = NOW_MS;
    let commitCalls = 0;

    let cimdFetches = 0;
    const cimdFetch: typeof fetch = async url => {
      cimdFetches += 1;
      const u = String(url);
      if (u.includes('status-error')) {
        return new Response('x'.repeat(200_000), { status: 500 });
      }
      if (u.includes('evil-origin')) {
        return new Response(
          JSON.stringify({
            client_id: u,
            client_name: 'Bad Origin',
            redirect_uris: ['https://other.example/cb'],
            token_endpoint_auth_method: 'none',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          client_id: u,
          client_name: 'Claude Web',
          client_uri: 'https://claude.ai',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          token_endpoint_auth_method: 'none',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const store = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'active',
      verifier,
      maxFamilies: 3,
      nowMs: () => clockMs,
      fetchImpl: cimdFetch,
      lookupImpl: async host =>
        host.includes('private-dns')
          ? [{ address: '169.254.169.254', family: 4 }]
          : [{ address: '93.184.216.34', family: 4 }],
      onCommit: () => {
        commitCalls += 1;
      },
    });
    const nodeId = 'mi_0123456789abcdef01234567';
    const handler = createMcpIngressPublicHandler({
      store,
      workerTunnel: {
        sendMcpRpc: async () => ({ requestId: 'r', status: 200, body: { ok: true } }),
      },
      nodeId,
      pkIngress: ingressKp.publicKeyBase64Url,
      generateSelfBundle: input =>
        fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId: input.sessionId,
          instanceId: '2000000000001',
          pkW: ingressKp.publicKeyBase64Url,
          challengeB: input.challengeB,
          pkB: input.pkB,
        }),
      nowMs: () => clockMs,
    });
    const srv = createHttpServer((req, res) => void handler(req, res));
    const { port } = await listenServer(srv, { host: '127.0.0.1', port: 0, privateOnly: true });
    const base = `http://127.0.0.1:${port}`;

    try {
      // Discovery, JWKS, Server Card, and SKILL.md
      const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()) as {
        resource: string;
        authorization_servers: string[];
      };
      assert.equal(prm.resource, `https://${DOMAIN}/mcp`);
      assert.deepEqual(prm.authorization_servers, [`https://${DOMAIN}`]);
      const oidc = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as {
        issuer: string;
        authorization_response_iss_parameter_supported: boolean;
      };
      assert.equal(oidc.issuer, `https://${DOMAIN}`);
      assert.equal(oidc.authorization_response_iss_parameter_supported, true);
      const jwks = (await (await fetch(`${base}/oauth/jwks`)).json()) as { keys: Array<{ kid: string; x: string }> };
      assert.equal(jwks.keys.length, 1);
      const card = (await (await fetch(`${base}/.well-known/mcp/server-card.json`)).json()) as { name: string };
      assert.equal(card.name, 'app.briand/mcp');
      assert.equal(await (await fetch(`${base}/mcp/skill/SKILL.md`)).text(), BRIAND_AGENT_SKILL_MD);

      // SSRF IP guard sanity + CIMD status-before-body, private DNS block, origin check, & 1h local cache
      assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
      assert.equal(isPrivateOrReservedIp('::ffff:10.0.0.1'), true);
      assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
      await assert.rejects(
        () => store.registerCimdClient('https://private-dns.example/meta.json'),
        /private|reserved|SSRF|blocked/i,
      );
      await assert.rejects(
        () => store.registerCimdClient('https://status-error.example/meta.json'),
        /HTTP 500|status/i,
      );
      await assert.rejects(() => store.registerCimdClient('https://evil-origin.example/meta.json'), /share origin/i);
      const cimd1 = await store.registerCimdClient('https://claude.ai/oauth/client-metadata.json');
      const fetchesAfterFirst = cimdFetches;
      const cimd2 = await store.registerCimdClient('https://claude.ai/oauth/client-metadata.json');
      assert.equal(cimd2.clientId, cimd1.clientId);
      assert.equal(cimdFetches, fetchesAfterFirst); // served from local 1h LRU cache

      // Stateless DCR (`dcr1_...`) + >512 char metadata rejection
      const regRes = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Cursor',
          client_uri: 'https://cursor.sh',
          redirect_uris: ['cursor://cb', 'http://127.0.0.1:9999/cb'],
        }),
      });
      assert.equal(regRes.status, 201);
      const dcr = (await regRes.json()) as { client_id: string };
      assert.ok(dcr.client_id.startsWith('dcr1_'));
      assert.ok(dcr.client_id.length <= 512);

      // Oversize DCR metadata that would exceed 512-char clientId fails with 400 invalid_client_metadata
      const hugeDcrRes = await fetch(`${base}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Huge',
          redirect_uris: Array.from({ length: 6 }, (_, i) => `https://client${i}.example.com/${'a'.repeat(80)}`),
        }),
      });
      assert.equal(hugeDcrRes.status, 400);
      assert.equal(((await hugeDcrRes.json()) as { error: string }).error, 'invalid_client_metadata');

      // Omitted resource defaults to resourceUrl; lone scope=offline_access expands; wrong resource fails 400 invalid_target
      const pkce1 = pkcePair('a'.repeat(48));
      const wrongRes = await fetch(
        `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('cursor://cb')}&code_challenge=${pkce1.challenge}&code_challenge_method=S256&resource=https://attacker.example/mcp`,
        { redirect: 'manual' },
      );
      assert.equal(wrongRes.status, 400);
      assert.equal(((await wrongRes.json()) as { error: string }).error, 'invalid_target');

      const offlineAuthz = await fetch(
        `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('cursor://cb')}&code_challenge=${pkce1.challenge}&code_challenge_method=S256&scope=offline_access&state=st_decline`,
        { redirect: 'manual' },
      );
      assert.equal(offlineAuthz.status, 302);
      const offLoc = new URL(offlineAuthz.headers.get('location')!);
      const offTxId = offLoc.searchParams.get('oauth_tx')!;
      const offConsent = decodeURIComponent(offLoc.hash.replace(/^#consent=/, ''));
      assert.ok(offConsent.startsWith('ct1_'));

      // Strict consent CORS: evil Origin blocked 403; wrong Bearer token rejected 401
      const badCors = await fetch(`${base}/oauth/authorize/${encodeURIComponent(offTxId)}`, {
        headers: { Origin: 'https://evil.example', Authorization: `Bearer ${offConsent}` },
      });
      assert.equal(badCors.status, 403);
      const wrongTok = await fetch(`${base}/oauth/authorize/${encodeURIComponent(offTxId)}`, {
        headers: { Origin: 'https://private.briand.app', Authorization: `Bearer dcr1_${offConsent.slice(4)}` },
      });
      assert.equal(wrongTok.status, 401);

      // Valid GET /oauth/authorize/:txId confirms lone offline_access expanded + defaulted resource
      const offDetails = (await (
        await fetch(`${base}/oauth/authorize/${encodeURIComponent(offTxId)}`, {
          headers: { Origin: 'https://private.briand.app', Authorization: `Bearer ${offConsent}` },
        })
      ).json()) as { requestedScopes: string[]; resource: string; approvalChallenge: string };
      assert.equal(offDetails.resource, `https://${DOMAIN}/mcp`);
      assert.deepEqual(offDetails.requestedScopes, [...OAUTH_ADVERTISED_SCOPES, 'offline_access']);

      // Single-use /decline returns access_denied + state + iss, and replay fails 404
      const decRes = await fetch(`${base}/oauth/authorize/${encodeURIComponent(offTxId)}/decline`, {
        method: 'POST',
        headers: { Origin: 'https://private.briand.app', Authorization: `Bearer ${offConsent}` },
      });
      assert.equal(decRes.status, 200);
      const decUrl = new URL(((await decRes.json()) as { redirectUrl: string }).redirectUrl);
      assert.equal(decUrl.searchParams.get('error'), 'access_denied');
      assert.equal(decUrl.searchParams.get('state'), 'st_decline');
      assert.equal(decUrl.searchParams.get('iss'), `https://${DOMAIN}`);
      const decReplay = await fetch(`${base}/oauth/authorize/${encodeURIComponent(offTxId)}/decline`, {
        method: 'POST',
        headers: { Origin: 'https://private.briand.app', Authorization: `Bearer ${offConsent}` },
      });
      assert.equal(decReplay.status, 404);

      // Full authorize -> worker TDX approve -> mc1_ exchange -> at+jwt + mr1_ flow
      const authzRes = await fetch(
        `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:41234/cb')}&code_challenge=${pkce1.challenge}&code_challenge_method=S256&scope=${encodeURIComponent('memory:read memory:propose offline_access')}&state=st_ok`,
        { redirect: 'manual' },
      );
      assert.equal(authzRes.status, 302);
      const loc = new URL(authzRes.headers.get('location')!);
      const txId = loc.searchParams.get('oauth_tx')!;
      const consentTok = decodeURIComponent(loc.hash.replace(/^#consent=/, ''));
      const txInfo = await store.getAuthorizeTransaction(txId, consentTok, ingressKp.publicKeyBase64Url);

      // Reject stale issuedAtMs (>120s), scope escalation, and tampered approval
      const staleAppr = await buildSignedApproval({
        fx,
        txId,
        approvalChallenge: txInfo.approvalChallenge,
        clientId: dcr.client_id,
        ingressPk: ingressKp.publicKeyBase64Url,
        grantedScopes: ['memory:read'],
        issuedAtMs: NOW_MS - 130_000,
      });
      await assert.rejects(
        () => store.approveAuthorizeTransaction({ txId, consentToken: consentTok, ...staleAppr }),
        /freshness window/,
      );
      const escalatedAppr = await buildSignedApproval({
        fx,
        txId,
        approvalChallenge: txInfo.approvalChallenge,
        clientId: dcr.client_id,
        ingressPk: ingressKp.publicKeyBase64Url,
        grantedScopes: ['memory:read', 'apps:manage'],
      });
      await assert.rejects(
        () => store.approveAuthorizeTransaction({ txId, consentToken: consentTok, ...escalatedAppr }),
        /exceed requested/,
      );
      assert.equal((OAUTH_ADVERTISED_SCOPES as readonly string[]).includes('apps:publish'), false);
      const retiredScopeRes = await fetch(
        `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(dcr.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:41234/cb')}&code_challenge=${pkce1.challenge}&code_challenge_method=S256&scope=apps:publish`,
        { redirect: 'manual' },
      );
      assert.equal(retiredScopeRes.status, 400);
      assert.equal(((await retiredScopeRes.json()) as { error: string }).error, 'invalid_scope');

      // Valid worker-attested approval issues mc1_ code and marks txId single-use
      const goodAppr = await buildSignedApproval({
        fx,
        txId,
        approvalChallenge: txInfo.approvalChallenge,
        clientId: dcr.client_id,
        ingressPk: ingressKp.publicKeyBase64Url,
        grantedScopes: ['memory:read', 'memory:propose', 'offline_access'],
      });
      const approveRes = await fetch(`${base}/oauth/authorize/${encodeURIComponent(txId)}/approve`, {
        method: 'POST',
        headers: {
          Origin: 'https://private.briand.app',
          Authorization: `Bearer ${consentTok}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(goodAppr),
      });
      assert.equal(approveRes.status, 200);
      const cbUrl = new URL(((await approveRes.json()) as { redirectUrl: string }).redirectUrl);
      const code = cbUrl.searchParams.get('code')!;
      assert.ok(code.startsWith('mc1_'));
      assert.equal(cbUrl.searchParams.get('state'), 'st_ok');
      assert.equal(cbUrl.searchParams.get('iss'), `https://${DOMAIN}`);
      // Re-approving same consent tx fails 404
      const reApprove = await fetch(`${base}/oauth/authorize/${encodeURIComponent(txId)}/approve`, {
        method: 'POST',
        headers: {
          Origin: 'https://private.briand.app',
          Authorization: `Bearer ${consentTok}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(goodAppr),
      });
      assert.equal(reApprove.status, 404);

      // Token exchange: reject bad PKCE, then succeed
      await assert.rejects(
        () =>
          store.exchangeAuthorizationCode({
            code,
            clientId: dcr.client_id,
            redirectUri: 'http://127.0.0.1:41234/cb',
            codeVerifier: 'z'.repeat(48),
          }),
        /PKCE mismatch/,
      );
      const tokRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: dcr.client_id,
          redirect_uri: 'http://127.0.0.1:41234/cb',
          code_verifier: pkce1.verifier,
        }),
      });
      assert.equal(tokRes.status, 200);
      const tok1 = (await tokRes.json()) as { access_token: string; refresh_token: string; scope: string };
      assert.ok(tok1.refresh_token.startsWith('mr1_'));

      // Inspect JWT payload: ZERO internal IDs in plaintext; only opaque sealed `g`
      const jwtClaims = JSON.parse(
        Buffer.from(tok1.access_token.split('.')[1]!, 'base64url').toString('utf8'),
      ) as Record<string, unknown>;
      assert.equal(typeof jwtClaims.g, 'string');
      assert.equal(jwtClaims.workspaceId, undefined);
      assert.equal(jwtClaims.accountId, undefined);
      assert.equal(jwtClaims.entryId, undefined);
      assert.equal(jwtClaims.spiffeId, undefined);
      assert.equal(jwtClaims.grant_family_id, undefined);
      assert.equal(JSON.stringify(jwtClaims).includes(WORKSPACE_ID), false);
      assert.equal(JSON.stringify(jwtClaims).includes(ACCOUNT_ID), false);
      const verified1 = store.verifyAccessToken(tok1.access_token);
      assert.equal(verified1.workspaceId, WORKSPACE_ID);
      assert.equal(verified1.entryId, 'conn_1');
      assert.notEqual(
        store.derivePairwiseSub(WORKSPACE_ID, dcr.client_id),
        store.derivePairwiseSub(WORKSPACE_ID, cimd1.clientId),
      );

      // Refresh token scope narrowing (memory:read preserves offline_access; rejects escalation)
      const escRefresh = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: dcr.client_id,
          scope: 'memory:read apps:manage',
        }),
      });
      assert.equal(escRefresh.status, 400);
      const rotRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: dcr.client_id,
          scope: 'memory:read',
        }),
      });
      assert.equal(rotRes.status, 200);
      const tok2 = (await rotRes.json()) as { access_token: string; refresh_token: string; scope: string };
      assert.equal(tok2.scope, 'memory:read offline_access');
      assert.notEqual(tok2.refresh_token, tok1.refresh_token);

      // Replay of old mr1_ (seq 0 < expected 1) revokes ENTIRE grant family!
      await assert.rejects(
        () => store.rotateRefreshToken({ refreshToken: tok1.refresh_token, clientId: dcr.client_id }),
        /replay detected/i,
      );
      await assert.rejects(
        () => store.rotateRefreshToken({ refreshToken: tok2.refresh_token, clientId: dcr.client_id }),
        /revoked/i,
      );
      assert.throws(() => store.verifyAccessToken(tok2.access_token), /revoked/i);

      // Auth code replay check BEFORE PKCE: replaying a used mc1_ with a malformed verifier revokes the new family!
      const pkce2 = pkcePair('b'.repeat(48));
      const tx2 = await store.createAuthorizeTransaction({
        responseType: 'code',
        clientId: dcr.client_id,
        redirectUri: 'cursor://cb',
        codeChallenge: pkce2.challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read',
      });
      const tx2Info = await store.getAuthorizeTransaction(
        tx2.transactionId,
        tx2.consentToken,
        ingressKp.publicKeyBase64Url,
      );
      const appr2 = await buildSignedApproval({
        fx,
        txId: tx2.transactionId,
        approvalChallenge: tx2Info.approvalChallenge,
        clientId: dcr.client_id,
        ingressPk: ingressKp.publicKeyBase64Url,
        grantedScopes: ['memory:read'],
      });
      const code2 = new URL(
        (await store.approveAuthorizeTransaction({ txId: tx2.transactionId, consentToken: tx2.consentToken, ...appr2 }))
          .redirectUrl,
      ).searchParams.get('code')!;
      const tokA = await store.exchangeAuthorizationCode({
        code: code2,
        clientId: dcr.client_id,
        redirectUri: 'cursor://cb',
        codeVerifier: pkce2.verifier,
      });
      assert.equal(store.verifyAccessToken(tokA.access_token).workspaceId, WORKSPACE_ID);
      await assert.rejects(
        () =>
          store.exchangeAuthorizationCode({
            code: code2,
            clientId: dcr.client_id,
            redirectUri: 'cursor://cb',
            codeVerifier: 'short', // malformed PKCE verifier — replay check MUST run first!
          }),
        /replay detected/i,
      );
      assert.throws(() => store.verifyAccessToken(tokA.access_token), /revoked/i);

      // RFC 7009 /oauth/revoke on access JWT revokes both access JWT and sibling refresh token
      const pkce3 = pkcePair('c'.repeat(48));
      const tx3 = await store.createAuthorizeTransaction({
        responseType: 'code',
        clientId: cimd1.clientId,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeChallenge: pkce3.challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read',
      });
      const tx3Info = await store.getAuthorizeTransaction(
        tx3.transactionId,
        tx3.consentToken,
        ingressKp.publicKeyBase64Url,
      );
      const appr3 = await buildSignedApproval({
        fx,
        txId: tx3.transactionId,
        approvalChallenge: tx3Info.approvalChallenge,
        clientId: cimd1.clientId,
        ingressPk: ingressKp.publicKeyBase64Url,
        grantedScopes: ['memory:read'],
      });
      const code3 = new URL(
        (await store.approveAuthorizeTransaction({ txId: tx3.transactionId, consentToken: tx3.consentToken, ...appr3 }))
          .redirectUrl,
      ).searchParams.get('code')!;
      const tokB = await store.exchangeAuthorizationCode({
        code: code3,
        clientId: cimd1.clientId,
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeVerifier: pkce3.verifier,
      });
      const revRes = await fetch(`${base}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tokB.access_token }),
      });
      assert.equal(revRes.status, 200);
      assert.throws(() => store.verifyAccessToken(tokB.access_token), /revoked/i);
      await assert.rejects(
        () => store.rotateRefreshToken({ refreshToken: tokB.refresh_token, clientId: cimd1.clientId }),
        /revoked/i,
      );

      // ZERO Referee commits happened across ALL OAuth operations (only local RAM rev bumps)!
      assert.equal(commitCalls, 0);
      assert.equal(store.getStateRevision(), 11);

      // Bounded maxFamilies cap (3) evicts non-revoked entries before revoked (-1) families
      const exportedFamilies = Object.entries(store.exportPeerState().familySeq);
      assert.ok(exportedFamilies.length <= 3);
      assert.ok(exportedFamilies.every(([, entry]) => entry.seq === -1));
    } finally {
      await closeServer(srv);
    }
  });

  it('syncs cluster keys/cert/familySeq over :9444 with 48h Rekor cooling-off, zero Referee commits on OAuth/refresh, crash failover, and planned drain', async () => {
    const fx = await createCryptoFixture();
    const kp1 = await generateX25519RawKeyPair();
    const kp2 = await generateX25519RawKeyPair();
    let monoMs = 10_000;
    const hub = new InMemoryRefereeHub(() => monoMs);
    const cert = generateSelfSignedCert(DOMAIN);

    let sync1!: McpIngressPeerSync;
    let sync2!: McpIngressPeerSync;
    const store1 = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      nowMs: () => NOW_MS,
      onCommit: rev => sync1.commitMutation(rev),
      onAfterCommit: rev => sync1.syncBackupToRevision(rev).then(() => {}),
    });
    const store2 = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
      nowMs: () => NOW_MS,
      onCommit: rev => sync2.commitMutation(rev),
      onAfterCommit: rev => sync2.syncBackupToRevision(rev).then(() => {}),
    });

    const coolingOffAge = REKOR_COOLING_OFF_SECONDS + 600;
    let peer2RekorAge = 60; // Too fresh (<48h) initially!
    const gen1 = (input: { challengeB: string; pkB: string; sessionId: string }) =>
      fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: input.sessionId,
        instanceId: '3000000000001',
        pkW: kp1.publicKeyBase64Url,
        challengeB: input.challengeB,
        pkB: input.pkB,
        rekorAgeSeconds: coolingOffAge,
      });
    const gen2 = (input: { challengeB: string; pkB: string; sessionId: string }) =>
      fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: input.sessionId,
        instanceId: '3000000000002',
        pkW: kp2.publicKeyBase64Url,
        challengeB: input.challengeB,
        pkB: input.pkB,
        rekorAgeSeconds: peer2RekorAge,
      });

    const peerSrv1 = createMcpIngressPeerServer({
      store: store1,
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      localPrivateKey: kp1.privateKey,
      localPublicKeyBase64Url: kp1.publicKeyBase64Url,
      sessionId: 'mi_node_1',
      generateSelfBundle: gen1,
      onPeerNotify: opts => sync1.handlePeerNotify(opts),
      nowMs: () => NOW_MS,
    });
    const peerSrv2 = createMcpIngressPeerServer({
      store: store2,
      verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
      localPrivateKey: kp2.privateKey,
      localPublicKeyBase64Url: kp2.publicKeyBase64Url,
      sessionId: 'mi_node_2',
      generateSelfBundle: gen2,
      onPeerNotify: opts => sync2.handlePeerNotify(opts),
      nowMs: () => NOW_MS,
    });
    const p1 = await listenServer(peerSrv1, { host: '127.0.0.1', port: 0, privateOnly: true });
    const p2 = await listenServer(peerSrv2, { host: '127.0.0.1', port: 0, privateOnly: true });

    try {
      sync1 = new McpIngressPeerSync({
        peerUrl: `http://127.0.0.1:${p2.port}`,
        referee: hub.clientFor('mi_aaaaaaaaaaaaaaaaaaaaaaaa'),
        store: store1,
        localPrivateKey: kp1.privateKey,
        localPublicKeyBase64Url: kp1.publicKeyBase64Url,
        peerVerifier: fx.makeVerifier(kp1.publicKeyBase64Url),
        generateSelfBundle: gen1,
        sessionId: 'mi_node_1',
        allowLoopback: true,
        nowMs: () => NOW_MS,
        monotonicNowMs: () => monoMs,
      });
      sync2 = new McpIngressPeerSync({
        peerUrl: `http://127.0.0.1:${p1.port}`,
        referee: hub.clientFor('mi_bbbbbbbbbbbbbbbbbbbbbbbb'),
        store: store2,
        localPrivateKey: kp2.privateKey,
        localPublicKeyBase64Url: kp2.publicKeyBase64Url,
        peerVerifier: fx.makeVerifier(kp2.publicKeyBase64Url),
        generateSelfBundle: gen2,
        sessionId: 'mi_node_2',
        allowLoopback: true,
        nowMs: () => NOW_MS,
        monotonicNowMs: () => monoMs,
      });

      // VM 1 becomes active and commits TLS cert (only mutation that calls Referee!)
      await sync1.tick();
      assert.equal(store1.getRole(), 'active');
      await store1.commitTlsCertificate(cert);
      assert.equal(store1.getStateRevision(), 1);

      // VM 2 with <48h Rekor proof MUST be rejected on :9444 peer handoff!
      await sync2.tick();
      assert.equal(store2.tlsStore.hasValidCert(), false);

      // Once VM 2 has >=48h Rekor proof, :9444 handoff syncs stateSecret, issuerKey, and tlsCert
      peer2RekorAge = coolingOffAge;
      await sync2.tick();
      assert.equal(store2.tlsStore.hasValidCert(), true);
      assert.equal(store2.getStateRevision(), 1);
      assert.equal(store2.getJwks().keys[0]!.kid, store1.getJwks().keys[0]!.kid);

      // Perform full OAuth DCR + authorize + approve + code exchange + refresh on VM 1: ZERO Referee commits!
      const renewsBefore = hub.renewCalls;
      const dcr = await store1.registerDcrClient({
        client_name: 'HA Client',
        redirect_uris: ['https://ha.example/cb'],
      });
      const pkce = pkcePair('h'.repeat(48));
      const tx = await store1.createAuthorizeTransaction({
        responseType: 'code',
        clientId: dcr.clientId,
        redirectUri: 'https://ha.example/cb',
        codeChallenge: pkce.challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read offline_access',
      });
      const txInfo = await store1.getAuthorizeTransaction(tx.transactionId, tx.consentToken, kp1.publicKeyBase64Url);
      const appr = await buildSignedApproval({
        fx,
        txId: tx.transactionId,
        approvalChallenge: txInfo.approvalChallenge,
        clientId: dcr.clientId,
        ingressPk: kp1.publicKeyBase64Url,
        grantedScopes: ['memory:read', 'offline_access'],
      });
      const code = new URL(
        (await store1.approveAuthorizeTransaction({ txId: tx.transactionId, consentToken: tx.consentToken, ...appr }))
          .redirectUrl,
      ).searchParams.get('code')!;
      const tok0 = await store1.exchangeAuthorizationCode({
        code,
        clientId: dcr.clientId,
        redirectUri: 'https://ha.example/cb',
        codeVerifier: pkce.verifier,
      });
      const tok1 = await store1.rotateRefreshToken({ refreshToken: tok0.refresh_token, clientId: dcr.clientId });
      assert.equal(hub.renewCalls, renewsBefore);
      assert.equal(store1.getStateRevision(), 4);

      // Also create a second family and revoke it on VM 1 before planned drain
      const txRev = await store1.createAuthorizeTransaction({
        responseType: 'code',
        clientId: dcr.clientId,
        redirectUri: 'https://ha.example/cb',
        codeChallenge: pkce.challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read',
      });
      const txRevInfo = await store1.getAuthorizeTransaction(
        txRev.transactionId,
        txRev.consentToken,
        kp1.publicKeyBase64Url,
      );
      const apprRev = await buildSignedApproval({
        fx,
        txId: txRev.transactionId,
        approvalChallenge: txRevInfo.approvalChallenge,
        clientId: dcr.clientId,
        ingressPk: kp1.publicKeyBase64Url,
        grantedScopes: ['memory:read'],
        entryId: 'conn_revoked',
      });
      const codeRev = new URL(
        (
          await store1.approveAuthorizeTransaction({
            txId: txRev.transactionId,
            consentToken: txRev.consentToken,
            ...apprRev,
          })
        ).redirectUrl,
      ).searchParams.get('code')!;
      const tokRev = await store1.exchangeAuthorizationCode({
        code: codeRev,
        clientId: dcr.clientId,
        redirectUri: 'https://ha.example/cb',
        codeVerifier: pkce.verifier,
      });
      await store1.revokeToken(tokRev.refresh_token);

      // Planned drain: VM 1 syncs latest familySeq to VM 2, releases lease, and VM 2 takes over!
      const drainRes = await sync1.drainAndReleaseLease(5_000);
      assert.equal(drainRes.synced, true);
      assert.equal(drainRes.released, true);
      assert.equal(store2.getRole(), 'active');

      // On VM 2: access JWT & latest refresh token work seamlessly, DCR dcr1_ works,
      // revoked family stays revoked, AND replaying old tok0 (seq 0 < 1) revokes the family!
      assert.equal(store2.verifyAccessToken(tok1.access_token).workspaceId, WORKSPACE_ID);
      assert.throws(() => store2.verifyAccessToken(tokRev.access_token), /revoked/i);
      const tok2 = await store2.rotateRefreshToken({ refreshToken: tok1.refresh_token, clientId: dcr.clientId });
      assert.equal(store2.verifyAccessToken(tok2.access_token).entryId, 'conn_1');
      await assert.rejects(
        () => store2.rotateRefreshToken({ refreshToken: tok0.refresh_token, clientId: dcr.clientId }),
        /replay detected/i,
      );
      // Crash-failover equivalence: even a fresh store with ONLY stateSecret+issuerKey+tlsCert (empty familySeq)
      // seamlessly verifies & refreshes stateless tokens minted on VM 1!
      const crashBackup = new McpIngressOAuthStore({
        zone: GCP_ZONE,
        mcpDomain: DOMAIN,
        role: 'backup',
        verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
        nowMs: () => NOW_MS,
      });
      const exported = store2.exportPeerState();
      assert.equal(crashBackup.importPeerState({ ...exported, familySeq: {} }), true);
      crashBackup.promoteToActive();
      const postCrashTok = await crashBackup.rotateRefreshToken({
        refreshToken: tok2.refresh_token,
        clientId: dcr.clientId,
      });
      assert.equal(crashBackup.verifyAccessToken(postCrashTok.access_token).workspaceId, WORKSPACE_ID);

      // Drain-during-onCommit regression: TLS cert finishes applying & triggers onAfterCommit even if beginDrain races
      let releaseCommit!: () => void;
      let markEntered!: () => void;
      const onCommitEntered = new Promise<void>(resolve => {
        markEntered = resolve;
      });
      const afterRevs: number[] = [];
      const raceStore = new McpIngressOAuthStore({
        zone: GCP_ZONE,
        mcpDomain: DOMAIN,
        role: 'active',
        verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
        nowMs: () => NOW_MS,
        onCommit: () => {
          markEntered();
          return new Promise<void>(resolve => {
            releaseCommit = resolve;
          });
        },
        onAfterCommit: rev => {
          afterRevs.push(rev);
        },
      });
      const commitPromise = raceStore.commitTlsCertificate(cert);
      await onCommitEntered;
      raceStore.beginDrain();
      releaseCommit();
      await commitPromise;
      assert.equal(raceStore.tlsStore.hasValidCert(), true);
      assert.deepEqual(afterRevs, [1]);
    } finally {
      sync1?.stop();
      sync2?.stop();
      await Promise.all([closeServer(peerSrv1), closeServer(peerSrv2)]);
    }
  });

  it('runs mutually-attested :9443 worker tunnel with reqId+tsMs framing, cold-wake retry, non-retry active RPC, and /mcp connectorRevoked auto-revocation', async () => {
    const fx = await createCryptoFixture();
    const ingressKp = await generateX25519RawKeyPair();
    const workerKp = await generateX25519RawKeyPair();
    const nodeId = 'mi_0123456789abcdef01234567';
    const workerSessionId = 'sess_worker_mcp_1';
    const workerInstanceId = '4000000000001';

    let workerKey!: Uint8Array;
    let activeTunnelId = '';
    let challengeCount = 0;
    let rpcCalls = 0;
    let mode: 'ok' | 'waking' | 'transport_drop' | 'tamper_res' | 'revoke' = 'waking';
    const seenReqIds = new Set<string>();

    const workerSrv = createHttpServer(async (req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

      if (path === '/internal/mcp/challenge') {
        challengeCount += 1;
        if (mode === 'waking' && challengeCount === 1) {
          res.writeHead(503).end();
          return;
        }
        const challengeW = generateChallengeB();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            challengeW,
            workerPkW: workerKp.publicKeyBase64Url,
            expiresAtMs: NOW_MS + 60_000,
          }),
        );
        return;
      }
      if (path === '/internal/mcp/handshake') {
        activeTunnelId = `tun_${randomBytes(8).toString('hex')}`;
        workerKey = await deriveMcpTunnelSessionKey({
          localPrivateKey: workerKp.privateKey,
          peerPublicKey: body.pkIngress,
          ingressChallenge: body.ingressChallenge,
          challengeW: body.challengeW,
          tunnelId: activeTunnelId,
          workerSessionId,
          ingressNodeId: body.ingressNodeId,
        });
        const workerEvidence = await fx.buildEvidence({
          role: 'worker',
          sessionId: workerSessionId,
          instanceId: workerInstanceId,
          pkW: workerKp.publicKeyBase64Url,
          challengeB: body.ingressChallenge,
          pkB: body.pkIngress,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ tunnelId: activeTunnelId, expiresAtMs: NOW_MS + 600_000, workerEvidence }));
        return;
      }
      if (path === '/internal/mcp/rpc') {
        rpcCalls += 1;
        if (mode === 'transport_drop') {
          req.socket.destroy();
          return;
        }
        const env = body as McpTunnelEnvelope;
        assert.equal(typeof env.reqId, 'string');
        assert.equal(typeof env.tsMs, 'number');
        assert.equal((env as unknown as Record<string, unknown>).seq, undefined);
        assert.equal(seenReqIds.has(env.reqId), false);
        seenReqIds.add(env.reqId);
        const opened = await openMcpTunnelFrame<McpTunnelRequestPayload>(workerKey, env, {
          tunnelId: activeTunnelId,
          reqId: env.reqId,
          tsMs: env.tsMs,
          direction: 'req',
        });
        const resEnv = await sealMcpTunnelFrame(workerKey, {
          tunnelId: activeTunnelId,
          reqId: env.reqId,
          tsMs: mode === 'tamper_res' ? env.tsMs + 1 : env.tsMs,
          direction: 'res',
          payload:
            mode === 'revoke'
              ? { requestId: opened.requestId, status: 401, connectorRevoked: true }
              : {
                  requestId: opened.requestId,
                  status: 200,
                  headers: { 'MCP-Protocol-Version': '2025-11-25' },
                  body: { jsonrpc: '2.0', id: 1, result: { ok: true, entryId: opened.entryId } },
                },
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(resEnv));
        return;
      }
      res.writeHead(404).end();
    });
    const { port: workerPort } = await listenServer(workerSrv, { host: '127.0.0.1', port: 0, privateOnly: true });

    let resolveCalls = 0;
    let resolveMode: 'cold_wake' | 'public_ip' = 'cold_wake';
    const tunnelClient = new WorkerTunnelClient({
      ingressNodeId: nodeId,
      localPrivateKey: ingressKp.privateKey,
      localPublicKeyBase64Url: ingressKp.publicKeyBase64Url,
      workerPort,
      allowLoopback: true,
      nowMs: () => NOW_MS,
      backoffScheduleMs: [5, 10],
      maxWakeWaitMs: 5_000,
      verifier: fx.makeVerifier(ingressKp.publicKeyBase64Url),
      generateSelfBundle: input =>
        fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId: input.sessionId,
          instanceId: '2000000000001',
          pkW: ingressKp.publicKeyBase64Url,
          challengeB: input.challengeB,
          pkB: input.pkB,
        }),
      referee: {
        resolveWorker: async (): Promise<ResolveWorkerResult> => {
          resolveCalls += 1;
          if (resolveMode === 'public_ip') {
            return {
              ok: true,
              status: 'active',
              sessionId: workerSessionId,
              internalIp: '8.8.8.8',
              instanceId: workerInstanceId,
              zone: GCP_ZONE,
              leaseExpiresAtMs: NOW_MS + 60_000,
            };
          }
          if (resolveCalls === 1) {
            return { ok: false, httpStatus: 503, code: 'WORKER_IP_UNAVAILABLE', error: 'Starting' };
          }
          return {
            ok: true,
            status: 'active',
            sessionId: workerSessionId,
            internalIp: '127.0.0.1',
            instanceId: workerInstanceId,
            zone: GCP_ZONE,
            leaseExpiresAtMs: NOW_MS + 60_000,
          };
        },
      },
    });

    const store = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'active',
      verifier: fx.makeVerifier(ingressKp.publicKeyBase64Url),
      nowMs: () => NOW_MS,
    });
    const handler = createMcpIngressPublicHandler({
      store,
      workerTunnel: tunnelClient,
      nodeId,
      pkIngress: ingressKp.publicKeyBase64Url,
      generateSelfBundle: input =>
        fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId: input.sessionId,
          instanceId: '2000000000001',
          pkW: ingressKp.publicKeyBase64Url,
          challengeB: input.challengeB,
          pkB: input.pkB,
        }),
      nowMs: () => NOW_MS,
    });
    const pubSrv = createHttpServer((req, res) => void handler(req, res));
    const { port: pubPort } = await listenServer(pubSrv, { host: '127.0.0.1', port: 0, privateOnly: true });
    const base = `http://127.0.0.1:${pubPort}`;

    try {
      // Mint valid OAuth token pair
      const dcr = await store.registerDcrClient({ redirect_uris: ['https://cli.example/cb'] });
      const pkce = pkcePair('w'.repeat(48));
      const tx = await store.createAuthorizeTransaction({
        responseType: 'code',
        clientId: dcr.clientId,
        redirectUri: 'https://cli.example/cb',
        codeChallenge: pkce.challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read',
      });
      const txInfo = await store.getAuthorizeTransaction(
        tx.transactionId,
        tx.consentToken,
        ingressKp.publicKeyBase64Url,
      );
      const appr = await buildSignedApproval({
        fx,
        txId: tx.transactionId,
        approvalChallenge: txInfo.approvalChallenge,
        clientId: dcr.clientId,
        ingressPk: ingressKp.publicKeyBase64Url,
        grantedScopes: ['memory:read'],
      });
      const code = new URL(
        (await store.approveAuthorizeTransaction({ txId: tx.transactionId, consentToken: tx.consentToken, ...appr }))
          .redirectUrl,
      ).searchParams.get('code')!;
      const tok = await store.exchangeAuthorizationCode({
        code,
        clientId: dcr.clientId,
        redirectUri: 'https://cli.example/cb',
        codeVerifier: pkce.verifier,
      });

      // Cold-wake retries (WORKER_IP_UNAVAILABLE + 503 challenge) succeed and cache tunnel
      const r1 = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('mcp-protocol-version'), '2025-11-25');
      assert.equal(challengeCount, 2);

      // Second RPC reuses cached tunnel (no extra handshake!)
      mode = 'ok';
      const r2 = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      assert.equal(r2.status, 200);
      assert.equal(challengeCount, 2);

      // Tampered response tsMs fails AEAD authentication with 502
      mode = 'tamper_res';
      const rTamper = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      });
      assert.equal(rTamper.status, 502);

      // Active worker RPC transport drop MUST NOT retry (exactly 1 RPC call!)
      mode = 'transport_drop';
      const rpcBeforeDrop = rpcCalls;
      const rDrop = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
      });
      assert.equal(rDrop.status, 502);
      assert.equal(rpcCalls, rpcBeforeDrop + 1);

      // Public worker internalIp rejected immediately with 502 INVALID_WORKER_IP
      resolveMode = 'public_ip';
      const rPubIp = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
      });
      assert.equal(rPubIp.status, 502);
      assert.equal(((await rPubIp.json()) as { code: string }).code, 'INVALID_WORKER_IP');

      // Malformed worker challenge key fails closed with 502 INVALID_WORKER_RESPONSE
      const badKeyClient = new WorkerTunnelClient({
        ingressNodeId: nodeId,
        localPrivateKey: ingressKp.privateKey,
        localPublicKeyBase64Url: ingressKp.publicKeyBase64Url,
        allowLoopback: true,
        nowMs: () => NOW_MS,
        verifier: fx.makeVerifier(ingressKp.publicKeyBase64Url),
        generateSelfBundle: () => {
          throw new Error('should not be reached');
        },
        referee: {
          resolveWorker: async () => ({
            ok: true,
            status: 'active',
            sessionId: 'sess_bad',
            internalIp: '127.0.0.1',
            instanceId: '1',
            zone: GCP_ZONE,
            leaseExpiresAtMs: NOW_MS + 60_000,
          }),
        },
        fetchImpl: async () =>
          new Response(JSON.stringify({ challengeW: 'not-32-bytes', workerPkW: 'bad', expiresAtMs: NOW_MS + 60_000 }), {
            status: 200,
          }),
      });
      await assert.rejects(
        () =>
          badKeyClient.sendMcpRpc({
            workspaceId: WORKSPACE_ID,
            accountId: ACCOUNT_ID,
            payload: {
              requestId: 'r_bad',
              entryId: 'conn_1',
              grantGeneration: 1,
              clientId: dcr.clientId,
              scope: 'memory:read',
              sub: 'sub_1',
              method: 'POST',
            },
          }),
        (err: unknown) =>
          err instanceof McpIngressError && err.status === 502 && err.code === 'INVALID_WORKER_RESPONSE',
      );

      // Worker connectorRevoked=true returns 401 AND immediately revokes the grant family
      resolveMode = 'cold_wake';
      mode = 'revoke';
      const rRev = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
      });
      assert.equal(rRev.status, 401);
      assert.throws(() => store.verifyAccessToken(tok.access_token), /revoked/i);
      await assert.rejects(
        () => store.rotateRefreshToken({ refreshToken: tok.refresh_token, clientId: dcr.clientId }),
        /revoked/i,
      );
    } finally {
      tunnelClient.zeroize();
      await Promise.all([closeServer(workerSrv), closeServer(pubSrv)]);
    }
  });

  it('provisions RAM-only TLS cert via ACME DNS-01 (CN>64 omission, redirect/https guards, badNonce, TXT cleanup), hot-swaps TLS 1.3 SNI, binds /attestation, and validates standalone/referee startup', async () => {
    const fx = await createCryptoFixture();
    const ingressKp = await generateX25519RawKeyPair();
    const verifier = fx.makeVerifier(ingressKp.publicKeyBase64Url);

    // RFC 5280 CSR check: long domain (>64 chars) omits CN while preserving SAN DNS and passes OpenSSL verify
    const longDomain = `${'a'.repeat(40)}.${'b'.repeat(30)}.briand.app`;
    assert.ok(longDomain.length > 64);
    const longLeaf = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const longCsr = buildDnsCsrDer(longDomain, longLeaf.privateKey, longLeaf.publicKey);
    signCsrWithEphemeralCa(longDomain, longCsr);

    // Mock RFC 8555 ACME server with badNonce retry + error detail check
    let nonceCounter = 0;
    let forceBadNonceOnce = true;
    let authzValid = false;
    let issuedCertPem = '';
    const dnsOps: Array<{ op: 'put' | 'delete'; value?: string }> = [];
    let acmeBase = '';
    const acmeSrv = createHttpServer(async (req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      res.setHeader('Replay-Nonce', `nonce-${++nonceCounter}`);
      if (path === '/directory') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            newNonce: `${acmeBase}/new-nonce`,
            newAccount: `${acmeBase}/new-account`,
            newOrder: `${acmeBase}/new-order`,
          }),
        );
        return;
      }
      if (path === '/new-nonce') return res.writeHead(204).end();
      if (forceBadNonceOnce) {
        forceBadNonceOnce = false;
        res.writeHead(400, { 'content-type': 'application/problem+json' });
        res.end(JSON.stringify({ type: 'urn:ietf:params:acme:error:badNonce' }));
        return;
      }
      const jws = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { payload: string };
      const payload = jws.payload ? JSON.parse(Buffer.from(jws.payload, 'base64url').toString('utf8')) : null;
      if (path === '/new-account') {
        res.writeHead(201, { 'content-type': 'application/json', Location: `${acmeBase}/acct/1` });
        return res.end(JSON.stringify({ status: 'valid' }));
      }
      if (path === '/new-order') {
        res.writeHead(201, { 'content-type': 'application/json', Location: `${acmeBase}/order/1` });
        return res.end(
          JSON.stringify({
            status: 'pending',
            authorizations: [`${acmeBase}/authz/1`],
            finalize: `${acmeBase}/order/1/finalize`,
          }),
        );
      }
      if (path === '/authz/1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            status: authzValid ? 'valid' : 'pending',
            challenges: [
              {
                type: 'dns-01',
                url: `${acmeBase}/chal/1`,
                token: 'acme_tok_123',
                status: authzValid ? 'valid' : 'pending',
              },
            ],
          }),
        );
      }
      if (path === '/chal/1') {
        authzValid = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ status: 'valid' }));
      }
      if (path === '/order/1/finalize') {
        issuedCertPem = signCsrWithEphemeralCa(DOMAIN, Buffer.from(payload.csr, 'base64url'));
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ status: 'valid', certificate: `${acmeBase}/cert/1` }));
      }
      if (path === '/cert/1') {
        res.writeHead(200, { 'content-type': 'application/pem-certificate-chain' });
        return res.end(issuedCertPem);
      }
      res.writeHead(404).end();
    });
    const { port: acmePort } = await listenServer(acmeSrv, { host: '127.0.0.1', port: 0, privateOnly: true });
    acmeBase = `http://127.0.0.1:${acmePort}`;

    const store = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier,
      nowMs: () => NOW_MS,
    });
    const hub = new InMemoryRefereeHub(() => 1_000);
    const standaloneReferee = hub.clientFor('mi_11223344556677889900aabb');
    const standaloneSync = new McpIngressPeerSync({
      referee: standaloneReferee,
      store,
      localPrivateKey: ingressKp.privateKey,
      localPublicKeyBase64Url: ingressKp.publicKeyBase64Url,
      peerVerifier: verifier,
      generateSelfBundle: () => {
        throw new Error('standalone never calls peer handoff');
      },
      sessionId: 'mi_standalone',
      nowMs: () => NOW_MS,
      monotonicNowMs: () => 1_000,
    });

    const nodeId = 'mi_11223344556677889900aabb';
    const httpsSrv = createMcpIngressHttpsServer({
      store,
      workerTunnel: { sendMcpRpc: async () => ({ requestId: 'r', status: 200 }) },
      nodeId,
      pkIngress: ingressKp.publicKeyBase64Url,
      generateSelfBundle: input =>
        fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId: input.sessionId,
          instanceId: '5000000000001',
          pkW: ingressKp.publicKeyBase64Url,
          challengeB: input.challengeB,
          pkB: input.pkB,
        }),
      nowMs: () => NOW_MS,
    });
    const healthHandler = createMcpIngressHealthHandler(store);
    const healthSrv1 = createMcpIngressHealthServer(store, healthHandler);
    const healthSrv2 = createMcpIngressHealthServer(store, healthHandler);

    try {
      const { port: httpsPort } = await listenServer(httpsSrv, { host: '127.0.0.1', port: 0, privateOnly: true });
      const { port: h1 } = await listenServer(healthSrv1, { host: '127.0.0.1', port: 0, privateOnly: true });
      const { port: h2 } = await listenServer(healthSrv2, { host: '127.0.0.1', port: 0, privateOnly: true });

      // Standalone mode acquires Referee leader lease and stays 503 until TLS cert is committed
      await standaloneSync.tick();
      assert.equal(store.getRole(), 'active');
      assert.equal((await fetch(`http://127.0.0.1:${h1}/healthz`)).status, 503);

      // Provision cert via ACME DNS-01 + verify TXT put & cleanup + commit into VolatileTlsStore
      const certRec = await provisionAcmeDns01Certificate({
        domain: DOMAIN,
        directoryUrl: `${acmeBase}/directory`,
        allowLoopbackHttp: true,
        propagationDelayMs: 0,
        pollIntervalMs: 5,
        referee: {
          putAcmeDns01: async value => {
            dnsOps.push({ op: 'put', value });
            return { ok: true, recordId: 'dns_1', fqdn: `_acme-challenge.${DOMAIN}` };
          },
          deleteAcmeDns01: async ({ value }) => {
            dnsOps.push({ op: 'delete', value });
            return { ok: true, deleted: true };
          },
        },
      });
      assert.equal(dnsOps.length, 2);
      assert.equal(dnsOps[0]!.op, 'put');
      assert.equal(dnsOps[1]!.op, 'delete');
      const committed = await store.commitTlsCertificate(certRec);

      // Both health listeners (internalIp + forwardedIp) now return 200 OK
      assert.equal((await fetch(`http://127.0.0.1:${h1}/healthz`)).status, 200);
      assert.equal((await fetch(`http://127.0.0.1:${h2}/healthz`)).status, 200);

      // TLS 1.3 HTTPS request hits live SNICallback and /attestation binds tlsCertSha256!
      const challenge = generateChallengeB();
      const attestBody = await new Promise<string>((resolve, reject) => {
        const req = httpsRequest(
          {
            host: '127.0.0.1',
            port: httpsPort,
            servername: DOMAIN,
            path: `/attestation?challenge=${encodeURIComponent(challenge)}`,
            rejectUnauthorized: false,
          },
          res => {
            const buf: Buffer[] = [];
            res.on('data', d => buf.push(Buffer.from(d)));
            res.on('end', () => resolve(Buffer.concat(buf).toString('utf8')));
          },
        );
        req.on('error', reject);
        req.end();
      });
      const parsedAttest = JSON.parse(attestBody) as {
        tlsCertSha256: string;
        effectiveChallenge: string;
        evidence: AttestationEvidenceBundle;
      };
      assert.equal(parsedAttest.tlsCertSha256, committed.certSha256);
      const expectedEff = createHash('sha256')
        .update(`briand-mcp-ingress-attestation-v1\0${challenge}\0${committed.certSha256}`, 'utf8')
        .digest('base64url');
      assert.equal(parsedAttest.effectiveChallenge, expectedEff);
      const vCheck = await verifier.verify({
        bundle: parsedAttest.evidence,
        expectedRole: 'mcp-ingress',
        expectedChallengeB: expectedEff,
        referenceTimeSeconds: NOW_SEC,
        requireRekorCoolingOff: false,
      });
      assert.equal(vCheck.ok, true);

      // ACME hardening: reject HTTP 3xx redirect, reject non-https non-loopback directory, & surface challenge error detail
      await assert.rejects(
        () =>
          provisionAcmeDns01Certificate({
            domain: DOMAIN,
            directoryUrl: 'http://acme.example/directory',
            referee: standaloneReferee,
          }),
        /https:/i,
      );
      await assert.rejects(
        () =>
          provisionAcmeDns01Certificate({
            domain: DOMAIN,
            directoryUrl: 'https://acme.example/directory',
            referee: standaloneReferee,
            fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }),
          }),
        /redirect/i,
      );
      // ACME challenge error detail surfaces type + detail and still cleans up TXT record
      let deletedOnErr = false;
      await assert.rejects(
        () =>
          provisionAcmeDns01Certificate({
            domain: DOMAIN,
            directoryUrl: 'https://acme-err.example/directory',
            propagationDelayMs: 0,
            pollIntervalMs: 5,
            referee: {
              putAcmeDns01: async () => ({ ok: true, recordId: 'r_err', fqdn: `_acme-challenge.${DOMAIN}` }),
              deleteAcmeDns01: async () => {
                deletedOnErr = true;
                return { ok: true, deleted: true };
              },
            },
            fetchImpl: async url => {
              const p = new URL(String(url)).pathname;
              const h = { 'Replay-Nonce': 'n1', 'content-type': 'application/json' };
              if (p === '/directory') {
                return new Response(
                  JSON.stringify({
                    newNonce: 'https://acme-err.example/n',
                    newAccount: 'https://acme-err.example/a',
                    newOrder: 'https://acme-err.example/o',
                  }),
                  { status: 200, headers: h },
                );
              }
              if (p === '/n') return new Response(null, { status: 204, headers: h });
              if (p === '/a')
                return new Response('{}', { status: 201, headers: { ...h, Location: 'https://acme-err.example/a/1' } });
              if (p === '/o') {
                return new Response(
                  JSON.stringify({
                    status: 'pending',
                    authorizations: ['https://acme-err.example/z'],
                    finalize: 'https://acme-err.example/f',
                  }),
                  { status: 201, headers: { ...h, Location: 'https://acme-err.example/o/1' } },
                );
              }
              if (p === '/z') {
                return new Response(
                  JSON.stringify({
                    status: 'invalid',
                    challenges: [
                      {
                        type: 'dns-01',
                        url: 'https://acme-err.example/c',
                        token: 't1',
                        status: 'invalid',
                        error: { type: 'urn:ietf:params:acme:error:dns', detail: 'TXT record not found' },
                      },
                    ],
                  }),
                  { status: 200, headers: h },
                );
              }
              return new Response('{}', { status: 200, headers: h });
            },
          }),
        /urn:ietf:params:acme:error:dns.*TXT record not found/,
      );
      assert.equal(deletedOnErr, true);
      let seenAcctKey: string | undefined;
      let attempts = 0;
      const scheduler = new AcmeCertScheduler({
        isActiveLeader: () => true,
        needsRenewal: () => attempts < 2,
        provision: async acct => {
          attempts += 1;
          if (!seenAcctKey) seenAcctKey = acct.jwk.x;
          assert.equal(acct.jwk.x, seenAcctKey); // persistent ACME account reuse across retries
          if (attempts === 1) throw new Error('transient');
          return certRec;
        },
        commitCert: async c => store.commitTlsCertificate(c),
        baseBackoffMs: 25,
        maxBackoffMs: 100,
      });
      assert.equal(await scheduler.runOnce(), false);
      assert.equal(scheduler.getCurrentBackoffMs(), 50);
      assert.equal(await scheduler.runOnce(), true);
      assert.equal(scheduler.getCurrentBackoffMs(), 25);
      scheduler.stop();

      // Startup config, bind host validation, and HttpMcpIngressRefereeClient wire format
      assert.equal(
        resolveStartupHaMode({ haMode: 'standalone', refereeUrl: 'https://private-api.briand.app' }).mode,
        'standalone',
      );
      assert.throws(
        () => resolveStartupHaMode({ haMode: 'ha', refereeUrl: 'https://private-api.briand.app' }),
        /peerUrl/,
      );
      assert.throws(() => assertValidBindHost('0.0.0.0'), /Invalid bind host/i);
      assert.equal(assertValidBindHost('34.120.0.10'), '34.120.0.10');
      const tmpMetaDir = mkdtempSync(join(tmpdir(), 'briand-mi-meta-'));
      try {
        const metaPath = join(tmpMetaDir, 'instance.json');
        writeFileSync(
          metaPath,
          JSON.stringify({
            sessionId: 'mi_meta_1',
            instanceId: '999',
            zone: GCP_ZONE,
            role: 'mcp-ingress',
            internalIp: '10.42.0.10',
            forwardedIp: '34.120.0.10',
            mcpDomain: DOMAIN,
          }),
        );
        const loaded = loadMcpIngressInstanceMetadata(metaPath);
        assert.equal(loaded.forwardedIp, '34.120.0.10');
      } finally {
        rmSync(tmpMetaDir, { recursive: true, force: true });
      }

      const refPaths: string[] = [];
      const httpRef = new HttpMcpIngressRefereeClient({
        baseUrl: 'https://private-api.briand.app',
        nodeId,
        zone: GCP_ZONE,
        instanceId: '5000000000001',
        pkIngress: ingressKp.publicKeyBase64Url,
        generateSelfBundle: input =>
          fx.buildEvidence({
            role: 'mcp-ingress',
            sessionId: input.sessionId,
            instanceId: '5000000000001',
            pkW: ingressKp.publicKeyBase64Url,
            challengeB: input.challengeB,
            pkB: input.pkB,
          }),
        fetchImpl: async url => {
          const p = new URL(String(url)).pathname;
          refPaths.push(p);
          if (p.endsWith('/challenge')) {
            return new Response(
              JSON.stringify({ challengeB: generateChallengeB(), relayPkB: ingressKp.publicKeyBase64Url }),
              { status: 200 },
            );
          }
          if (p.endsWith('/auth')) {
            return new Response(JSON.stringify({ refereeToken: 'ref_tok_1', expiresAtMs: Date.now() + 60_000 }), {
              status: 200,
            });
          }
          if (p.endsWith('/acme-dns01')) {
            return new Response(JSON.stringify({ ok: true, recordId: 'r1', fqdn: `_acme-challenge.${DOMAIN}` }), {
              status: 200,
            });
          }
          return new Response(
            JSON.stringify({
              ok: true,
              status: 'active',
              sessionId: 's1',
              internalIp: '10.42.0.20',
              instanceId: 'i1',
              zone: GCP_ZONE,
              leaseExpiresAtMs: NOW_MS + 60_000,
            }),
            { status: 200 },
          );
        },
      });
      assert.equal((await httpRef.putAcmeDns01('txt_val')).recordId, 'r1');
      assert.equal((await httpRef.resolveWorker({ workspaceId: WORKSPACE_ID, accountId: ACCOUNT_ID })).ok, true);
      assert.ok(refPaths.some(p => p.includes('/acme-dns01')));
      assert.ok(refPaths.some(p => p.includes('/resolve-worker')));
    } finally {
      standaloneSync.stop();
      await Promise.all([
        closeServer(acmeSrv),
        closeServer(httpsSrv),
        closeServer(healthSrv1),
        closeServer(healthSrv2),
      ]);
    }
  });

  it('enforces server hardenings: malformed URL 400, /attestation semaphore + global rate limit, HTTPS timeouts + upfront Content-Length 413, and pre-auth POST /mcp rate limit', async () => {
    const fx = await createCryptoFixture();
    const ingressKp = await generateX25519RawKeyPair();
    const store = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'active',
      verifier: fx.makeVerifier(ingressKp.publicKeyBase64Url),
      nowMs: () => NOW_MS,
    });

    const attestReleases: Array<() => void> = [];
    const pubOpts = {
      store,
      workerTunnel: { sendMcpRpc: async () => ({ requestId: 'r', status: 200 }) },
      nodeId: 'mi_0123456789abcdef01234567',
      pkIngress: ingressKp.publicKeyBase64Url,
      nowMs: () => NOW_MS,
      rateLimits: {
        perIpAttestationPerMin: 10,
        globalAttestationPerMin: 3,
        maxConcurrentAttestations: 2,
        perIpMcpPerMin: 3,
      },
      serverTimeouts: {
        headersTimeoutMs: 7_500,
        requestTimeoutMs: 22_000,
        keepAliveTimeoutMs: 3_500,
        maxConnections: 64,
      },
      generateSelfBundle: async (input: { challengeB: string; pkB: string; sessionId: string }) => {
        await new Promise<void>(resolve => attestReleases.push(resolve));
        return fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId: input.sessionId,
          instanceId: '6000000000001',
          pkW: ingressKp.publicKeyBase64Url,
          challengeB: input.challengeB,
          pkB: input.pkB,
        });
      },
    };

    // HTTPS server configures explicit slowloris timeouts & connection caps
    const httpsCheck = createMcpIngressHttpsServer(pubOpts);
    assert.equal(httpsCheck.headersTimeout, 7_500);
    assert.equal(httpsCheck.requestTimeout, 22_000);
    assert.equal(httpsCheck.keepAliveTimeout, 3_500);
    assert.equal(httpsCheck.maxConnections, 64);

    const handler = createMcpIngressPublicHandler(pubOpts);
    const httpSrv = createHttpServer((req, res) => void handler(req, res));
    const { port } = await listenServer(httpSrv, { host: '127.0.0.1', port: 0, privateOnly: true });
    const base = `http://127.0.0.1:${port}`;

    try {
      // Raw TCP malformed URL returns 400 invalid_request without crashing
      const rawRes = await new Promise<string>((resolve, reject) => {
        const sock = createConnection({ host: '127.0.0.1', port }, () => {
          sock.write('GET http://[invalid HTTP/1.1\r\nHost: private-mcp.briand.app\r\nConnection: close\r\n\r\n');
        });
        const chunks: Buffer[] = [];
        sock.on('data', d => chunks.push(d));
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('error', reject);
      });
      assert.ok(rawRes.startsWith('HTTP/1.1 400'));
      assert.ok(rawRes.includes('invalid_request'));

      // Upfront Content-Length > 64 KiB on /oauth/register returns 413 immediately + Connection: close
      const oversizedRes = await new Promise<string>((resolve, reject) => {
        const sock = createConnection({ host: '127.0.0.1', port }, () => {
          sock.write(
            'POST /oauth/register HTTP/1.1\r\nHost: private-mcp.briand.app\r\nContent-Type: application/json\r\nContent-Length: 9999999\r\n\r\n',
          );
        });
        const chunks: Buffer[] = [];
        sock.on('data', d => chunks.push(d));
        sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        sock.on('error', reject);
      });
      assert.ok(oversizedRes.startsWith('HTTP/1.1 413'));
      assert.ok(oversizedRes.toLowerCase().includes('connection: close'));

      // /attestation concurrency semaphore (max 2) + global rate limit (3/min)
      const a1 = fetch(`${base}/attestation`);
      const a2 = fetch(`${base}/attestation`);
      for (let i = 0; i < 500 && attestReleases.length < 2; i += 1) {
        await new Promise(r => setTimeout(r, 10));
      }
      assert.equal(attestReleases.length, 2, 'expected 2 concurrent /attestation requests in flight');
      const a3 = await fetch(`${base}/attestation`);
      assert.equal(a3.status, 503);
      assert.equal(a3.headers.get('retry-after'), '2');
      assert.equal(((await a3.json()) as { code: string }).code, 'ATTESTATION_BUSY');
      attestReleases.shift()!();
      attestReleases.shift()!();
      assert.equal((await a1).status, 200);
      assert.equal((await a2).status, 200);
      // 3rd request consumed global slot too, so 4th hits 429 global attestation rate limit
      const a4 = await fetch(`${base}/attestation`);
      assert.equal(a4.status, 429);

      // Pre-auth per-IP rate limit on POST /mcp triggers 429 before JWT verification or worker dispatch
      for (let i = 0; i < 3; i += 1) {
        const r = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
        assert.equal(r.status, 401);
      }
      const rLimited = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
      assert.equal(rLimited.status, 429);
    } finally {
      await closeServer(httpSrv);
    }
  });

  it('prevents mc1_ HA failover replay bypass, fails closed on nonce capacity without evicting active nonces, replicates usedConsentNonces, enforces CIMD/consent caps, and prunes expired familySeq', async () => {
    const fx = await createCryptoFixture();
    const kp1 = await generateX25519RawKeyPair();
    const kp2 = await generateX25519RawKeyPair();
    let clockMs = NOW_MS;
    const coolingOffAge = REKOR_COOLING_OFF_SECONDS + 600;
    const cert = generateSelfSignedCert(DOMAIN);
    const hub = new InMemoryRefereeHub(() => 10_000);

    const mintAuthCode = async (
      s: McpIngressOAuthStore,
      ingressPk: string,
      clientId: string,
      redirectUri: string,
      verifierStr: string,
    ) => {
      const p = pkcePair(verifierStr);
      const tx = await s.createAuthorizeTransaction({
        responseType: 'code',
        clientId,
        redirectUri,
        codeChallenge: p.challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read offline_access',
      });
      const info = await s.getAuthorizeTransaction(tx.transactionId, tx.consentToken, ingressPk);
      const appr = await buildSignedApproval({
        fx,
        txId: tx.transactionId,
        approvalChallenge: info.approvalChallenge,
        clientId,
        ingressPk,
        grantedScopes: ['memory:read', 'offline_access'],
        issuedAtMs: clockMs,
      });
      const res = await s.approveAuthorizeTransaction({
        txId: tx.transactionId,
        consentToken: tx.consentToken,
        ...appr,
      });
      return {
        txId: tx.transactionId,
        consentToken: tx.consentToken,
        code: new URL(res.redirectUrl).searchParams.get('code')!,
        verifier: p.verifier,
      };
    };

    // --- 1. HA failover mc1_ replay (familySeq[fid] = 3 -> revokes -1 instead of resetting to 0) + ct1_ consent replay blocked across failover ---
    let sync1!: McpIngressPeerSync;
    let sync2!: McpIngressPeerSync;
    const store1 = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      nowMs: () => clockMs,
      onCommit: rev => sync1.commitMutation(rev),
      onAfterCommit: rev => sync1.syncBackupToRevision(rev).then(() => {}),
    });
    const store2 = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
      nowMs: () => clockMs,
      onCommit: rev => sync2.commitMutation(rev),
      onAfterCommit: rev => sync2.syncBackupToRevision(rev).then(() => {}),
    });
    const gen1 = (input: { challengeB: string; pkB: string; sessionId: string }) =>
      fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: input.sessionId,
        instanceId: '7000000000001',
        pkW: kp1.publicKeyBase64Url,
        challengeB: input.challengeB,
        pkB: input.pkB,
        rekorAgeSeconds: coolingOffAge,
      });
    const gen2 = (input: { challengeB: string; pkB: string; sessionId: string }) =>
      fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: input.sessionId,
        instanceId: '7000000000002',
        pkW: kp2.publicKeyBase64Url,
        challengeB: input.challengeB,
        pkB: input.pkB,
        rekorAgeSeconds: coolingOffAge,
      });
    const peerSrv1 = createMcpIngressPeerServer({
      store: store1,
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      localPrivateKey: kp1.privateKey,
      localPublicKeyBase64Url: kp1.publicKeyBase64Url,
      sessionId: 'mi_p1_node_1',
      generateSelfBundle: gen1,
      onPeerNotify: opts => sync1.handlePeerNotify(opts),
      nowMs: () => clockMs,
    });
    const peerSrv2 = createMcpIngressPeerServer({
      store: store2,
      verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
      localPrivateKey: kp2.privateKey,
      localPublicKeyBase64Url: kp2.publicKeyBase64Url,
      sessionId: 'mi_p1_node_2',
      generateSelfBundle: gen2,
      onPeerNotify: opts => sync2.handlePeerNotify(opts),
      nowMs: () => clockMs,
    });
    const p1 = await listenServer(peerSrv1, { host: '127.0.0.1', port: 0, privateOnly: true });
    const p2 = await listenServer(peerSrv2, { host: '127.0.0.1', port: 0, privateOnly: true });

    try {
      sync1 = new McpIngressPeerSync({
        peerUrl: `http://127.0.0.1:${p2.port}`,
        referee: hub.clientFor('mi_cccccccccccccccccccccccc'),
        store: store1,
        localPrivateKey: kp1.privateKey,
        localPublicKeyBase64Url: kp1.publicKeyBase64Url,
        peerVerifier: fx.makeVerifier(kp1.publicKeyBase64Url),
        generateSelfBundle: gen1,
        sessionId: 'mi_p1_node_1',
        allowLoopback: true,
        nowMs: () => clockMs,
        monotonicNowMs: () => 10_000,
      });
      sync2 = new McpIngressPeerSync({
        peerUrl: `http://127.0.0.1:${p1.port}`,
        referee: hub.clientFor('mi_dddddddddddddddddddddddd'),
        store: store2,
        localPrivateKey: kp2.privateKey,
        localPublicKeyBase64Url: kp2.publicKeyBase64Url,
        peerVerifier: fx.makeVerifier(kp2.publicKeyBase64Url),
        generateSelfBundle: gen2,
        sessionId: 'mi_p1_node_2',
        allowLoopback: true,
        nowMs: () => clockMs,
        monotonicNowMs: () => 10_000,
      });

      await sync1.tick();
      await store1.commitTlsCertificate(cert);
      await sync2.tick();

      const dcr = await store1.registerDcrClient({ redirect_uris: ['https://p1.example/cb'] });
      const issued = await mintAuthCode(
        store1,
        kp1.publicKeyBase64Url,
        dcr.clientId,
        'https://p1.example/cb',
        'p'.repeat(48),
      );
      const t0 = await store1.exchangeAuthorizationCode({
        code: issued.code,
        clientId: dcr.clientId,
        redirectUri: 'https://p1.example/cb',
        codeVerifier: issued.verifier,
      });
      const t1 = await store1.rotateRefreshToken({ refreshToken: t0.refresh_token, clientId: dcr.clientId });
      const t2 = await store1.rotateRefreshToken({ refreshToken: t1.refresh_token, clientId: dcr.clientId });
      const t3 = await store1.rotateRefreshToken({ refreshToken: t2.refresh_token, clientId: dcr.clientId });
      const fid = store1.verifyAccessToken(t3.access_token).grantFamilyId;
      assert.equal(store1.exportPeerState().familySeq[fid]?.seq, 3);

      // Also decline a consent token on VM 1 so usedConsentNonces has both approved (issued.txId) and declined entries
      const decTx = await store1.createAuthorizeTransaction({
        responseType: 'code',
        clientId: dcr.clientId,
        redirectUri: 'https://p1.example/cb',
        codeChallenge: pkcePair('d'.repeat(48)).challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read',
      });
      await store1.declineAuthorizeTransaction({ txId: decTx.transactionId, consentToken: decTx.consentToken });

      // Planned drain transfers familySeq (seq=3) and usedConsentNonces to VM 2 (without usedCodeNonces)
      const drain = await sync1.drainAndReleaseLease(5_000);
      assert.equal(drain.synced, true);
      assert.equal(drain.released, true);
      assert.equal(store2.getRole(), 'active');
      assert.equal(store2.exportPeerState().familySeq[fid]?.seq, 3);

      // Declined AND approved ct1_ tokens MUST stay rejected (404) after HA failover!
      await assert.rejects(
        () => store2.declineAuthorizeTransaction({ txId: decTx.transactionId, consentToken: decTx.consentToken }),
        (err: unknown) => err instanceof McpIngressError && err.status === 404,
      );
      await assert.rejects(
        () => store2.getAuthorizeTransaction(issued.txId, issued.consentToken, kp2.publicKeyBase64Url),
        (err: unknown) => err instanceof McpIngressError && err.status === 404,
      );

      // Replaying mc1_ on VM 2 (even with valid PKCE!) MUST detect familySeq.has(fid), revoke fid (-1), and reject!
      await assert.rejects(
        () =>
          store2.exchangeAuthorizationCode({
            code: issued.code,
            clientId: dcr.clientId,
            redirectUri: 'https://p1.example/cb',
            codeVerifier: issued.verifier,
          }),
        (err: unknown) => err instanceof McpIngressError && err.status === 400 && err.oauthError === 'invalid_grant',
      );
      assert.equal(store2.exportPeerState().familySeq[fid]?.seq, -1);
      assert.throws(() => store2.verifyAccessToken(t3.access_token), /revoked/i);
      await assert.rejects(
        () => store2.rotateRefreshToken({ refreshToken: t3.refresh_token, clientId: dcr.clientId }),
        /revoked/i,
      );
    } finally {
      sync1?.stop();
      sync2?.stop();
      await Promise.all([closeServer(peerSrv1), closeServer(peerSrv2)]);
    }

    // --- 2. Split nonce caps: filling usedConsentNonces fails closed 503 without evicting active code/consent nonces ---
    let cimdFetchCount = 0;
    const boundedStore = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'active',
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      maxNonces: 2,
      maxFamilies: 2,
      nowMs: () => clockMs,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async url => {
        cimdFetchCount += 1;
        const u = String(url);
        return new Response(
          JSON.stringify({
            client_id: u,
            client_name: '\\'.repeat(120),
            client_uri: `https://oversized.example/${'u'.repeat(2020)}`,
            redirect_uris: [`https://oversized.example/${'r'.repeat(2020)}`],
            token_endpoint_auth_method: 'none',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const bDcr = await boundedStore.registerDcrClient({ redirect_uris: ['https://cap.example/cb'] });
    const issuedCap = await mintAuthCode(
      boundedStore,
      kp1.publicKeyBase64Url,
      bDcr.clientId,
      'https://cap.example/cb',
      'n'.repeat(48),
    );
    // Redeem mc1_ -> populates usedCodeNonces (1/2) while usedConsentNonces has 1/2 from approve
    const capTok = await boundedStore.exchangeAuthorizationCode({
      code: issuedCap.code,
      clientId: bDcr.clientId,
      redirectUri: 'https://cap.example/cb',
      codeVerifier: issuedCap.verifier,
    });
    // Fill remaining slot in usedConsentNonces (2/2)
    const txFill = await boundedStore.createAuthorizeTransaction({
      responseType: 'code',
      clientId: bDcr.clientId,
      redirectUri: 'https://cap.example/cb',
      codeChallenge: pkcePair('f'.repeat(48)).challenge,
      codeChallengeMethod: 'S256',
      scope: 'memory:read',
    });
    await boundedStore.declineAuthorizeTransaction({ txId: txFill.transactionId, consentToken: txFill.consentToken });

    // 3rd unexpired consent transaction MUST fail closed 503 NONCE_CAPACITY_REACHED without evicting prior nonces!
    const txOverflow = await boundedStore.createAuthorizeTransaction({
      responseType: 'code',
      clientId: bDcr.clientId,
      redirectUri: 'https://cap.example/cb',
      codeChallenge: pkcePair('o'.repeat(48)).challenge,
      codeChallengeMethod: 'S256',
      scope: 'memory:read',
    });
    await assert.rejects(
      () =>
        boundedStore.declineAuthorizeTransaction({
          txId: txOverflow.transactionId,
          consentToken: txOverflow.consentToken,
        }),
      (err: unknown) =>
        err instanceof McpIngressError &&
        err.status === 503 &&
        err.code === 'NONCE_CAPACITY_REACHED' &&
        err.oauthError === 'temporarily_unavailable',
    );
    // Prior consent nonce was NOT evicted (still 404)
    await assert.rejects(
      () => boundedStore.declineAuthorizeTransaction({ txId: txFill.transactionId, consentToken: txFill.consentToken }),
      (err: unknown) => err instanceof McpIngressError && err.status === 404,
    );
    // Active code nonce was NOT evicted (replaying mc1_ still triggers replay revocation!)
    await assert.rejects(
      () =>
        boundedStore.exchangeAuthorizationCode({
          code: issuedCap.code,
          clientId: bDcr.clientId,
          redirectUri: 'https://cap.example/cb',
          codeVerifier: issuedCap.verifier,
        }),
      (err: unknown) => err instanceof McpIngressError && err.status === 400 && err.oauthError === 'invalid_grant',
    );
    assert.throws(() => boundedStore.verifyAccessToken(capTok.access_token), /revoked/i);

    // --- 3. P2-1: CIMD clientId > 512 fails 400 invalid_client_metadata before network; consentToken > 8_196 fails 400 invalid_request ---
    const fetchesBeforeLong = cimdFetchCount;
    const tooLongCimd = `https://oversized.example/${'a'.repeat(500)}`;
    assert.ok(tooLongCimd.length > 512);
    await assert.rejects(
      () => boundedStore.registerCimdClient(tooLongCimd),
      (err: unknown) =>
        err instanceof McpIngressError && err.status === 400 && err.oauthError === 'invalid_client_metadata',
    );
    assert.equal(cimdFetchCount, fetchesBeforeLong);

    // Valid 512-char CIMD with max-length client_uri + redirect_uri + JSON-escaped state pushes ct1_ > 8_196 chars
    const exact512Cimd = `https://oversized.example/${'a'.repeat(512 - 'https://oversized.example/'.length)}`;
    assert.equal(exact512Cimd.length, 512);
    const bigCimd = await boundedStore.registerCimdClient(exact512Cimd);
    await assert.rejects(
      () =>
        boundedStore.createAuthorizeTransaction({
          responseType: 'code',
          clientId: bigCimd.clientId,
          redirectUri: bigCimd.redirectUris[0]!,
          codeChallenge: pkcePair('x'.repeat(48)).challenge,
          codeChallengeMethod: 'S256',
          scope: OAUTH_ADVERTISED_SCOPES.join(' '),
          state: '\\'.repeat(512),
        }),
      (err: unknown) => err instanceof McpIngressError && err.status === 400 && err.oauthError === 'invalid_request',
    );

    // --- 4. P2-2: Expired familySeq entries are pruned before active/revoked entries when at maxFamilies ---
    const familyStore = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'active',
      // Use a time-invariant verifier so we can jump clockMs across 91 days to test refresh family expiry pruning.
      verifier: { verify: async () => ({ ok: true, quoteHash: '0'.repeat(64) }) },
      maxFamilies: 2,
      nowMs: () => clockMs,
    });
    const fDcr = await familyStore.registerDcrClient({ redirect_uris: ['https://fam.example/cb'] });
    const c1 = await mintAuthCode(
      familyStore,
      kp1.publicKeyBase64Url,
      fDcr.clientId,
      'https://fam.example/cb',
      '1'.repeat(48),
    );
    const ft1 = await familyStore.exchangeAuthorizationCode({
      code: c1.code,
      clientId: fDcr.clientId,
      redirectUri: 'https://fam.example/cb',
      codeVerifier: c1.verifier,
    });
    const fid1 = familyStore.verifyAccessToken(ft1.access_token).grantFamilyId;
    await familyStore.revokeToken(ft1.refresh_token); // fid1 is revoked (-1) with exp = t0 + 90d

    // Advance 10 days and create active fid2 (seq=0, exp = t0 + 100d)
    clockMs += 10 * 86_400_000;
    const c2 = await mintAuthCode(
      familyStore,
      kp1.publicKeyBase64Url,
      fDcr.clientId,
      'https://fam.example/cb',
      '2'.repeat(48),
    );
    const ft2 = await familyStore.exchangeAuthorizationCode({
      code: c2.code,
      clientId: fDcr.clientId,
      redirectUri: 'https://fam.example/cb',
      codeVerifier: c2.verifier,
    });
    const fid2 = familyStore.verifyAccessToken(ft2.access_token).grantFamilyId;

    // Advance to t0 + 91d: fid1 is EXPIRED (even though -1), while active fid2 is STILL valid (9d left)
    clockMs += 81 * 86_400_000;
    const c3 = await mintAuthCode(
      familyStore,
      kp1.publicKeyBase64Url,
      fDcr.clientId,
      'https://fam.example/cb',
      '3'.repeat(48),
    );
    const ft3 = await familyStore.exchangeAuthorizationCode({
      code: c3.code,
      clientId: fDcr.clientId,
      redirectUri: 'https://fam.example/cb',
      codeVerifier: c3.verifier,
    });
    const fid3 = familyStore.verifyAccessToken(ft3.access_token).grantFamilyId;

    // Expired fid1 was pruned first, preserving unexpired active fid2 alongside fid3!
    const famExport = familyStore.exportPeerState().familySeq;
    assert.equal(famExport[fid1], undefined);
    assert.equal(famExport[fid2]?.seq, 0);
    assert.equal(famExport[fid3]?.seq, 0);

    // startLeaderTerm safe-integer guard throws instead of silently overflowing stateRevision
    assert.throws(
      () => familyStore.startLeaderTerm(2 ** 24),
      (err: unknown) => err instanceof McpIngressError && err.code === 'INTERNAL_ERROR' && err.status === 500,
    );
  });

  it('prevents beginDrain vs commitTlsCertificate revision collision, syncs post-beginDrain revocations via finalizeDrainRevision, and pushes steady-state revocations best-effort without Referee onCommit', async () => {
    const fx = await createCryptoFixture();
    const kp1 = await generateX25519RawKeyPair();
    const kp2 = await generateX25519RawKeyPair();
    let monoMs = 20_000;
    const hub = new InMemoryRefereeHub(() => monoMs);
    const oldCert = generateSelfSignedCert(DOMAIN);
    const newCert = generateSelfSignedCert(DOMAIN);
    const coolingOffAge = REKOR_COOLING_OFF_SECONDS + 600;

    let gateCommit = false;
    let releaseCommitGate: (() => void) | undefined;
    let notifyCommitEntered: (() => void) | undefined;
    let blockAfterCommitOn1 = false;
    let sync1!: McpIngressPeerSync;
    let sync2!: McpIngressPeerSync;

    const store1 = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      nowMs: () => NOW_MS,
      onCommit: async rev => {
        if (gateCommit) {
          notifyCommitEntered?.();
          await new Promise<void>(resolve => {
            releaseCommitGate = resolve;
          });
        }
        await sync1.commitMutation(rev);
      },
      onAfterCommit: rev => (blockAfterCommitOn1 ? Promise.resolve() : sync1.syncBackupToRevision(rev).then(() => {})),
    });
    const store2 = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
      nowMs: () => NOW_MS,
      onCommit: rev => sync2.commitMutation(rev),
      onAfterCommit: rev => sync2.syncBackupToRevision(rev).then(() => {}),
    });

    const gen1 = (input: { challengeB: string; pkB: string; sessionId: string }) =>
      fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: input.sessionId,
        instanceId: '8000000000001',
        pkW: kp1.publicKeyBase64Url,
        challengeB: input.challengeB,
        pkB: input.pkB,
        rekorAgeSeconds: coolingOffAge,
      });
    const gen2 = (input: { challengeB: string; pkB: string; sessionId: string }) =>
      fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: input.sessionId,
        instanceId: '8000000000002',
        pkW: kp2.publicKeyBase64Url,
        challengeB: input.challengeB,
        pkB: input.pkB,
        rekorAgeSeconds: coolingOffAge,
      });
    const peerSrv1 = createMcpIngressPeerServer({
      store: store1,
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      localPrivateKey: kp1.privateKey,
      localPublicKeyBase64Url: kp1.publicKeyBase64Url,
      sessionId: 'mi_p2_node_1',
      generateSelfBundle: gen1,
      onPeerNotify: opts => sync1.handlePeerNotify(opts),
      nowMs: () => NOW_MS,
    });
    const peerSrv2 = createMcpIngressPeerServer({
      store: store2,
      verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
      localPrivateKey: kp2.privateKey,
      localPublicKeyBase64Url: kp2.publicKeyBase64Url,
      sessionId: 'mi_p2_node_2',
      generateSelfBundle: gen2,
      onPeerNotify: opts => sync2.handlePeerNotify(opts),
      nowMs: () => NOW_MS,
    });
    const p1 = await listenServer(peerSrv1, { host: '127.0.0.1', port: 0, privateOnly: true });
    const p2 = await listenServer(peerSrv2, { host: '127.0.0.1', port: 0, privateOnly: true });

    try {
      sync1 = new McpIngressPeerSync({
        peerUrl: `http://127.0.0.1:${p2.port}`,
        referee: hub.clientFor('mi_eeeeeeeeeeeeeeeeeeeeeeee'),
        store: store1,
        localPrivateKey: kp1.privateKey,
        localPublicKeyBase64Url: kp1.publicKeyBase64Url,
        peerVerifier: fx.makeVerifier(kp1.publicKeyBase64Url),
        generateSelfBundle: gen1,
        sessionId: 'mi_p2_node_1',
        allowLoopback: true,
        nowMs: () => NOW_MS,
        monotonicNowMs: () => monoMs,
      });
      sync2 = new McpIngressPeerSync({
        peerUrl: `http://127.0.0.1:${p1.port}`,
        referee: hub.clientFor('mi_ffffffffffffffffffffffff'),
        store: store2,
        localPrivateKey: kp2.privateKey,
        localPublicKeyBase64Url: kp2.publicKeyBase64Url,
        peerVerifier: fx.makeVerifier(kp2.publicKeyBase64Url),
        generateSelfBundle: gen2,
        sessionId: 'mi_p2_node_2',
        allowLoopback: true,
        nowMs: () => NOW_MS,
        monotonicNowMs: () => monoMs,
      });

      // Boot VM 1 with OLD_CERT (rev=1) and sync VM 2 to rev=1
      await sync1.tick();
      const oldInfo = await store1.commitTlsCertificate(oldCert);
      await sync2.tick();
      assert.equal(store2.tlsStore.getCertSha256(), oldInfo.certSha256);
      assert.equal(store2.getStateRevision(), 1);

      // Issue two grants on VM 1
      const dcr = await store1.registerDcrClient({ redirect_uris: ['https://p2.example/cb'] });
      const issueGrant = async (tag: string) => {
        const pk = pkcePair(tag.repeat(48));
        const tx = await store1.createAuthorizeTransaction({
          responseType: 'code',
          clientId: dcr.clientId,
          redirectUri: 'https://p2.example/cb',
          codeChallenge: pk.challenge,
          codeChallengeMethod: 'S256',
          scope: 'memory:read offline_access',
        });
        const info = await store1.getAuthorizeTransaction(tx.transactionId, tx.consentToken, kp1.publicKeyBase64Url);
        const appr = await buildSignedApproval({
          fx,
          txId: tx.transactionId,
          approvalChallenge: info.approvalChallenge,
          clientId: dcr.clientId,
          ingressPk: kp1.publicKeyBase64Url,
          grantedScopes: ['memory:read', 'offline_access'],
        });
        const code = new URL(
          (await store1.approveAuthorizeTransaction({ txId: tx.transactionId, consentToken: tx.consentToken, ...appr }))
            .redirectUrl,
        ).searchParams.get('code')!;
        return store1.exchangeAuthorizationCode({
          code,
          clientId: dcr.clientId,
          redirectUri: 'https://p2.example/cb',
          codeVerifier: pk.verifier,
        });
      };

      const steadyTok = await issueGrant('s');
      const drainTok = await issueGrant('d');
      const steadyFid = store1.verifyAccessToken(steadyTok.access_token).grantFamilyId;
      const drainGrant = store1.verifyAccessToken(drainTok.access_token);

      // 1. Steady-state /oauth/revoke pushes best-effort to VM 2 WITHOUT calling Referee onCommit!
      const renewsBeforeRevoke = hub.renewCalls;
      await store1.revokeToken(steadyTok.refresh_token);
      assert.equal(hub.renewCalls, renewsBeforeRevoke);
      // Wait for fire-and-forget onAfterCommit push to complete on online backup VM 2
      for (let i = 0; i < 200 && store2.exportPeerState().familySeq[steadyFid]?.seq !== -1; i += 1) {
        await new Promise(r => setTimeout(r, 15));
      }
      assert.equal(store2.exportPeerState().familySeq[steadyFid]?.seq, -1);
      assert.equal(store2.getStateRevision(), store1.getStateRevision());

      // 2. Race: rotate drainTok bumps local stateRevision (zero Referee commits), then
      // commitTlsCertificate(NEW_CERT) suspends on onCommit(rev+1) while beginDrain() arrives!
      const revBeforeRotate = store1.getStateRevision();
      const renewsBeforeRotate = hub.renewCalls;
      const drainTok1 = await store1.rotateRefreshToken({
        refreshToken: drainTok.refresh_token,
        clientId: dcr.clientId,
      });
      assert.equal(hub.renewCalls, renewsBeforeRotate);
      assert.equal(store1.getStateRevision(), revBeforeRotate + 1);
      const revBeforeCertCommit = store1.getStateRevision();

      gateCommit = true;
      const enteredCommit = new Promise<void>(resolve => {
        notifyCommitEntered = resolve;
      });
      const commitPromise = store1.commitTlsCertificate(newCert);
      await enteredCommit;

      // Call beginDrain() WHILE commitTlsCertificate(NEW_CERT) is suspended on onCommit(revBeforeCertCommit + 1)
      sync1.beginDrain();
      // Revision MUST NOT have bumped unlocked to revBeforeCertCommit + 1 while OLD_CERT is still installed!
      assert.equal(store1.getStateRevision(), revBeforeCertCommit);
      assert.equal(store1.tlsStore.getCertSha256(), oldInfo.certSha256);
      // Backup probing/pulling right now pulls revBeforeCertCommit (OLD_CERT), NOT revBeforeCertCommit + 1
      await sync2.pullIfStale();
      assert.equal(store2.getStateRevision(), revBeforeCertCommit);
      assert.equal(store2.tlsStore.getCertSha256(), oldInfo.certSha256);

      // Release onCommit(revBeforeCertCommit + 1) -> NEW_CERT installs cleanly (zero revision collision!)
      releaseCommitGate?.();
      const newInfo = await commitPromise;
      assert.equal(store1.getStateRevision(), revBeforeCertCommit + 1);
      assert.equal(store1.tlsStore.getCertSha256(), newInfo.certSha256);

      // 3. In-flight /mcp revocation arriving AFTER beginDrain() (even with onAfterCommit disabled!)
      // IS included in finalizeDrainRevision() and synced to VM 2 before lease release!
      blockAfterCommitOn1 = true;
      await store1.revokeGrantFamily(drainGrant.grantFamilyId, drainGrant.jti, drainGrant.exp);
      const drainRes = await sync1.drainAndReleaseLease(5_000);
      assert.equal(drainRes.synced, true);
      assert.equal(drainRes.released, true);
      assert.equal(store2.getRole(), 'active');

      // VM 2 MUST have BOTH NEW_CERT AND the post-beginDrain revocation!
      assert.equal(store2.tlsStore.getCertSha256(), newInfo.certSha256);
      assert.throws(() => store2.verifyAccessToken(drainTok1.access_token), /revoked/i);
      await assert.rejects(
        () => store2.rotateRefreshToken({ refreshToken: drainTok1.refresh_token, clientId: dcr.clientId }),
        /revoked/i,
      );
      assert.equal(store2.exportPeerState().familySeq[drainGrant.grantFamilyId]?.seq, -1);

      // 4. Offline backup during steady-state /oauth/revoke on VM 2 NEVER fails or demotes VM 2!
      const offlineGrantTx = await store2.createAuthorizeTransaction({
        responseType: 'code',
        clientId: dcr.clientId,
        redirectUri: 'https://p2.example/cb',
        codeChallenge: pkcePair('z'.repeat(48)).challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read',
      });
      const offInfo = await store2.getAuthorizeTransaction(
        offlineGrantTx.transactionId,
        offlineGrantTx.consentToken,
        kp2.publicKeyBase64Url,
      );
      const offAppr = await buildSignedApproval({
        fx,
        txId: offlineGrantTx.transactionId,
        approvalChallenge: offInfo.approvalChallenge,
        clientId: dcr.clientId,
        ingressPk: kp2.publicKeyBase64Url,
        grantedScopes: ['memory:read'],
      });
      const offCode = new URL(
        (
          await store2.approveAuthorizeTransaction({
            txId: offlineGrantTx.transactionId,
            consentToken: offlineGrantTx.consentToken,
            ...offAppr,
          })
        ).redirectUrl,
      ).searchParams.get('code')!;
      const offTok = await store2.exchangeAuthorizationCode({
        code: offCode,
        clientId: dcr.clientId,
        redirectUri: 'https://p2.example/cb',
        codeVerifier: 'z'.repeat(48),
      });
      await closeServer(peerSrv1); // Backup VM 1 is now completely offline!
      const renewsBeforeOffline = hub.renewCalls;
      await store2.revokeToken(offTok.refresh_token);
      assert.equal(hub.renewCalls, renewsBeforeOffline);
      assert.equal(store2.getRole(), 'active');
      assert.throws(() => store2.verifyAccessToken(offTok.access_token), /revoked/i);
    } finally {
      sync1?.stop();
      sync2?.stop();
      await Promise.all([closeServer(peerSrv1), closeServer(peerSrv2)]);
    }
  });

  it('locks onto a waking worker IP without re-calling resolveWorker on failed wakes, maps worker 413 without evicting tunnel, and keeps MAX_MCP_RPC_BODY_BYTES under MAX_MCP_TUNNEL_ENVELOPE_BYTES', async () => {
    const fx = await createCryptoFixture();
    const ingressKp = await generateX25519RawKeyPair();
    const workerKp = await generateX25519RawKeyPair();
    const ingressNodeId = 'mi_0123456789abcdef01234567';
    const wsId = 'ws_11112222333344445555666677778888';
    const acId = 'ac_11112222333344445555666677778888';
    let clockMs = NOW_MS;

    // 1. Failed wake: worker stays unreachable on :9443 until maxWakeWaitMs expires -> resolveWorker called ONCE.
    let resolveCalls = 0;
    let challengeAttempts = 0;
    const wakingClient = new WorkerTunnelClient({
      ingressNodeId,
      localPrivateKey: ingressKp.privateKey,
      localPublicKeyBase64Url: ingressKp.publicKeyBase64Url,
      allowLoopback: true,
      workerPort: 9443,
      nowMs: () => clockMs,
      backoffScheduleMs: [0],
      maxWakeWaitMs: 30,
      verifier: fx.makeVerifier(ingressKp.publicKeyBase64Url),
      generateSelfBundle: ({ challengeB, pkB, sessionId }) =>
        fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId,
          instanceId: '8101',
          pkW: ingressKp.publicKeyBase64Url,
          pkB,
          challengeB,
        }),
      referee: {
        resolveWorker: async () => {
          resolveCalls += 1;
          return {
            ok: true,
            status: 'waking',
            sessionId: `sess-waking-${resolveCalls}`,
            internalIp: '127.0.0.1',
            instanceId: String(8200 + resolveCalls),
            zone: GCP_ZONE,
            leaseExpiresAtMs: NOW_MS + 60_000,
          };
        },
      },
      fetchImpl: async () => {
        challengeAttempts += 1;
        clockMs += 10;
        throw new Error('ECONNREFUSED');
      },
    });
    await assert.rejects(
      () =>
        wakingClient.sendMcpRpc({
          workspaceId: wsId,
          accountId: acId,
          payload: {
            requestId: 'req-wake-1',
            entryId: 'ent-1',
            grantGeneration: 1,
            clientId: 'dcr1_test',
            scope: 'memory:read',
            sub: 'sub_test',
            method: 'POST',
            body: { jsonrpc: '2.0', id: 1, method: 'ping' },
          },
        }),
      (err: unknown) => err instanceof McpIngressError && err.code === 'WORKER_WAKING_TIMEOUT' && err.status === 503,
    );
    assert.equal(resolveCalls, 1, 'failed wake must not re-call resolveWorker and spawn extra VMs');
    assert.ok(challengeAttempts >= 3, 'must still retry the locked waking worker until maxWakeWaitMs');

    // 2. Active worker shutting down (503) triggers at most ONE replacement wake lookup, then locks onto it.
    clockMs = NOW_MS;
    let activeThenWakeResolves = 0;
    const replacementClient = new WorkerTunnelClient({
      ingressNodeId,
      localPrivateKey: ingressKp.privateKey,
      localPublicKeyBase64Url: ingressKp.publicKeyBase64Url,
      allowLoopback: true,
      workerPort: 9443,
      nowMs: () => clockMs,
      backoffScheduleMs: [0],
      maxWakeWaitMs: 40,
      verifier: fx.makeVerifier(ingressKp.publicKeyBase64Url),
      generateSelfBundle: ({ challengeB, pkB, sessionId }) =>
        fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId,
          instanceId: '8101',
          pkW: ingressKp.publicKeyBase64Url,
          pkB,
          challengeB,
        }),
      referee: {
        resolveWorker: async () => {
          activeThenWakeResolves += 1;
          return {
            ok: true,
            status: activeThenWakeResolves === 1 ? 'active' : 'waking',
            sessionId: `sess-rep-${activeThenWakeResolves}`,
            internalIp: '127.0.0.1',
            instanceId: String(8300 + activeThenWakeResolves),
            zone: GCP_ZONE,
            leaseExpiresAtMs: NOW_MS + 60_000,
          };
        },
      },
      fetchImpl: async () => {
        clockMs += 10;
        return new Response('draining', { status: 503 });
      },
    });
    await assert.rejects(
      () =>
        replacementClient.sendMcpRpc({
          workspaceId: wsId,
          accountId: acId,
          payload: {
            requestId: 'req-wake-2',
            entryId: 'ent-1',
            grantGeneration: 1,
            clientId: 'dcr1_test',
            scope: 'memory:read',
            sub: 'sub_test',
            method: 'POST',
            body: { jsonrpc: '2.0', id: 2, method: 'ping' },
          },
        }),
      (err: unknown) => err instanceof McpIngressError && err.code === 'WORKER_WAKING_TIMEOUT' && err.status === 503,
    );
    assert.equal(activeThenWakeResolves, 2, 'active worker drain may wake once, then must lock onto replacement');

    // 3. Worker 413 maps to 413 PAYLOAD_TOO_LARGE without evicting the established tunnel.
    let handshakes = 0;
    let return413 = true;
    let tunnelKey: CryptoKey | undefined;
    const workerSessionId = 'sess-413-check';
    const tunnelId = 'tun_413_check';
    const challengeW = randomBytes(32).toString('base64url');
    const sizeClient = new WorkerTunnelClient({
      ingressNodeId,
      localPrivateKey: ingressKp.privateKey,
      localPublicKeyBase64Url: ingressKp.publicKeyBase64Url,
      allowLoopback: true,
      workerPort: 9443,
      nowMs: () => NOW_MS,
      verifier: fx.makeVerifier(ingressKp.publicKeyBase64Url),
      generateSelfBundle: ({ challengeB, pkB, sessionId }) =>
        fx.buildEvidence({
          role: 'mcp-ingress',
          sessionId,
          instanceId: '8101',
          pkW: ingressKp.publicKeyBase64Url,
          pkB,
          challengeB,
        }),
      referee: {
        resolveWorker: async () => ({
          ok: true,
          status: 'active',
          sessionId: workerSessionId,
          internalIp: '127.0.0.1',
          instanceId: '8400',
          zone: GCP_ZONE,
          leaseExpiresAtMs: NOW_MS + 60_000,
        }),
      },
      fetchImpl: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname === '/internal/mcp/challenge') {
          return Response.json({
            challengeW,
            workerPkW: workerKp.publicKeyBase64Url,
            expiresAtMs: NOW_MS + 30_000,
          });
        }
        if (u.pathname === '/internal/mcp/handshake') {
          handshakes += 1;
          const body = JSON.parse(String(init?.body)) as { ingressChallenge: string; pkIngress: string };
          const rawKey = await deriveMcpTunnelSessionKey({
            localPrivateKey: workerKp.privateKey,
            peerPublicKey: body.pkIngress,
            ingressChallenge: body.ingressChallenge,
            challengeW,
            tunnelId,
            workerSessionId,
            ingressNodeId,
          });
          tunnelKey = await importMcpTunnelAesKey(rawKey);
          const workerEvidence = await fx.buildEvidence({
            role: 'worker',
            sessionId: workerSessionId,
            instanceId: '8400',
            pkW: workerKp.publicKeyBase64Url,
            pkB: body.pkIngress,
            challengeB: body.ingressChallenge,
          });
          return Response.json({ tunnelId, expiresAtMs: NOW_MS + 600_000, workerEvidence });
        }
        if (u.pathname === '/internal/mcp/rpc') {
          if (return413) return Response.json({ error: 'too large' }, { status: 413 });
          const reqEnv = JSON.parse(String(init?.body)) as McpTunnelEnvelope;
          const opened = await openMcpTunnelFrame<{ requestId: string }>(tunnelKey!, reqEnv, {
            tunnelId,
            reqId: reqEnv.reqId,
            tsMs: reqEnv.tsMs,
            direction: 'req',
          });
          const resEnv = await sealMcpTunnelFrame(tunnelKey!, {
            tunnelId,
            reqId: reqEnv.reqId,
            tsMs: reqEnv.tsMs,
            direction: 'res',
            payload: { requestId: opened.requestId, status: 200, body: { ok: true } },
          });
          return Response.json(resEnv);
        }
        return new Response('not found', { status: 404 });
      },
    });
    await assert.rejects(
      () =>
        sizeClient.sendMcpRpc({
          workspaceId: wsId,
          accountId: acId,
          payload: {
            requestId: 'req-413',
            entryId: 'ent-1',
            grantGeneration: 1,
            clientId: 'dcr1_test',
            scope: 'memory:read',
            sub: 'sub_test',
            method: 'POST',
            body: { jsonrpc: '2.0', id: 3, method: 'ping' },
          },
        }),
      (err: unknown) => err instanceof McpIngressError && err.code === 'PAYLOAD_TOO_LARGE' && err.status === 413,
    );
    return413 = false;
    const okAfter413 = await sizeClient.sendMcpRpc({
      workspaceId: wsId,
      accountId: acId,
      payload: {
        requestId: 'req-after-413',
        entryId: 'ent-1',
        grantGeneration: 1,
        clientId: 'dcr1_test',
        scope: 'memory:read',
        sub: 'sub_test',
        method: 'POST',
        body: { jsonrpc: '2.0', id: 4, method: 'ping' },
      },
    });
    assert.equal(okAfter413.status, 200);
    assert.equal(handshakes, 1, '413 must preserve the healthy tunnel without re-handshaking');

    // 4. Max plaintext JSON body (MAX_MCP_RPC_BODY_BYTES) seals well under MAX_MCP_TUNNEL_ENVELOPE_BYTES.
    const maxBody = {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { pad: 'a'.repeat(MAX_MCP_RPC_BODY_BYTES - 128) },
    };
    assert.ok(Buffer.byteLength(JSON.stringify(maxBody), 'utf8') <= MAX_MCP_RPC_BODY_BYTES);
    const sealed = await sealMcpTunnelFrame(tunnelKey!, {
      tunnelId,
      reqId: 'req_max_size_budget',
      tsMs: NOW_MS,
      direction: 'req',
      payload: {
        requestId: 'req-max',
        entryId: 'ent-1',
        grantGeneration: 1,
        clientId: 'dcr1_test',
        scope: 'memory:read',
        sub: 'sub_test',
        method: 'POST',
        body: maxBody,
      },
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(sealed), 'utf8') < MAX_MCP_TUNNEL_ENVELOPE_BYTES,
      'framed max RPC body must stay below worker MAX_MCP_TUNNEL_ENVELOPE_BYTES',
    );
  });

  it('replicates usedConsentNonces and familySeq on normal backup poll ticks so ungraceful active crash preserves replay protection with zero Referee commits', async () => {
    const fx = await createCryptoFixture();
    const kp1 = await generateX25519RawKeyPair();
    const kp2 = await generateX25519RawKeyPair();
    let monoMs = 30_000;
    const hub = new InMemoryRefereeHub(() => monoMs);
    const cert = generateSelfSignedCert(DOMAIN);
    const coolingOffAge = REKOR_COOLING_OFF_SECONDS + 600;

    let sync1!: McpIngressPeerSync;
    let sync2!: McpIngressPeerSync;
    let onCommitCalls1 = 0;

    const store1 = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      nowMs: () => NOW_MS,
      onCommit: async rev => {
        onCommitCalls1 += 1;
        await sync1.commitMutation(rev);
      },
      onAfterCommit: rev => sync1.syncBackupToRevision(rev).then(() => {}),
    });
    const store2 = new McpIngressOAuthStore({
      zone: GCP_ZONE,
      mcpDomain: DOMAIN,
      role: 'backup',
      verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
      nowMs: () => NOW_MS,
      onCommit: rev => sync2.commitMutation(rev),
      onAfterCommit: rev => sync2.syncBackupToRevision(rev).then(() => {}),
    });

    const gen1 = (input: { challengeB: string; pkB: string; sessionId: string }) =>
      fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: input.sessionId,
        instanceId: '9000000000001',
        pkW: kp1.publicKeyBase64Url,
        challengeB: input.challengeB,
        pkB: input.pkB,
        rekorAgeSeconds: coolingOffAge,
      });
    const gen2 = (input: { challengeB: string; pkB: string; sessionId: string }) =>
      fx.buildEvidence({
        role: 'mcp-ingress',
        sessionId: input.sessionId,
        instanceId: '9000000000002',
        pkW: kp2.publicKeyBase64Url,
        challengeB: input.challengeB,
        pkB: input.pkB,
        rekorAgeSeconds: coolingOffAge,
      });

    const peerSrv1 = createMcpIngressPeerServer({
      store: store1,
      verifier: fx.makeVerifier(kp1.publicKeyBase64Url),
      localPrivateKey: kp1.privateKey,
      localPublicKeyBase64Url: kp1.publicKeyBase64Url,
      sessionId: 'mi_crash_node_1',
      generateSelfBundle: gen1,
      onPeerNotify: opts => sync1.handlePeerNotify(opts),
      nowMs: () => NOW_MS,
    });
    const peerSrv2 = createMcpIngressPeerServer({
      store: store2,
      verifier: fx.makeVerifier(kp2.publicKeyBase64Url),
      localPrivateKey: kp2.privateKey,
      localPublicKeyBase64Url: kp2.publicKeyBase64Url,
      sessionId: 'mi_crash_node_2',
      generateSelfBundle: gen2,
      onPeerNotify: opts => sync2.handlePeerNotify(opts),
      nowMs: () => NOW_MS,
    });
    const p1 = await listenServer(peerSrv1, { host: '127.0.0.1', port: 0, privateOnly: true });
    const p2 = await listenServer(peerSrv2, { host: '127.0.0.1', port: 0, privateOnly: true });

    try {
      sync1 = new McpIngressPeerSync({
        peerUrl: `http://127.0.0.1:${p2.port}`,
        referee: hub.clientFor('mi_111111111111111111111111'),
        store: store1,
        localPrivateKey: kp1.privateKey,
        localPublicKeyBase64Url: kp1.publicKeyBase64Url,
        peerVerifier: fx.makeVerifier(kp1.publicKeyBase64Url),
        generateSelfBundle: gen1,
        sessionId: 'mi_crash_node_1',
        allowLoopback: true,
        nowMs: () => NOW_MS,
        monotonicNowMs: () => monoMs,
      });
      sync2 = new McpIngressPeerSync({
        peerUrl: `http://127.0.0.1:${p1.port}`,
        referee: hub.clientFor('mi_222222222222222222222222'),
        store: store2,
        localPrivateKey: kp2.privateKey,
        localPublicKeyBase64Url: kp2.publicKeyBase64Url,
        peerVerifier: fx.makeVerifier(kp2.publicKeyBase64Url),
        generateSelfBundle: gen2,
        sessionId: 'mi_crash_node_2',
        allowLoopback: true,
        nowMs: () => NOW_MS,
        monotonicNowMs: () => monoMs,
      });

      // Boot active VM 1 with TLS cert and perform initial backup sync on VM 2.
      await sync1.tick();
      assert.equal(store1.getRole(), 'active');
      await store1.commitTlsCertificate(cert);
      await sync2.tick();
      assert.equal(store1.getStateRevision(), 1);
      assert.equal(store2.getStateRevision(), 1);
      assert.equal(onCommitCalls1, 1);

      // Perform OAuth consent approve (ct1_), code exchange (mc1_), and refresh rotation (mr1_)
      // on VM 1 WITHOUT any TLS cert commit or graceful drain.
      const renewsBefore = hub.renewCalls;
      const dcr = await store1.registerDcrClient({ redirect_uris: ['https://crash.example/cb'] });

      // Grant A: approve ct1_ -> exchange mc1_ -> rotate mr1_ (seq 0 -> 1)
      const pkA = pkcePair('a'.repeat(48));
      const txA = await store1.createAuthorizeTransaction({
        responseType: 'code',
        clientId: dcr.clientId,
        redirectUri: 'https://crash.example/cb',
        codeChallenge: pkA.challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read offline_access',
      });
      const infoA = await store1.getAuthorizeTransaction(txA.transactionId, txA.consentToken, kp1.publicKeyBase64Url);
      const apprA = await buildSignedApproval({
        fx,
        txId: txA.transactionId,
        approvalChallenge: infoA.approvalChallenge,
        clientId: dcr.clientId,
        ingressPk: kp1.publicKeyBase64Url,
        grantedScopes: ['memory:read', 'offline_access'],
        entryId: 'conn_crash_a',
      });
      const codeA = new URL(
        (
          await store1.approveAuthorizeTransaction({
            txId: txA.transactionId,
            consentToken: txA.consentToken,
            ...apprA,
          })
        ).redirectUrl,
      ).searchParams.get('code')!;
      const tokA0 = await store1.exchangeAuthorizationCode({
        code: codeA,
        clientId: dcr.clientId,
        redirectUri: 'https://crash.example/cb',
        codeVerifier: pkA.verifier,
      });
      const tokA1 = await store1.rotateRefreshToken({ refreshToken: tokA0.refresh_token, clientId: dcr.clientId });

      // Grant B: approve ct1_ -> exchange mc1_ (kept active to verify mc1_ replay revokes its family independently)
      const pkB = pkcePair('b'.repeat(48));
      const txB = await store1.createAuthorizeTransaction({
        responseType: 'code',
        clientId: dcr.clientId,
        redirectUri: 'https://crash.example/cb',
        codeChallenge: pkB.challenge,
        codeChallengeMethod: 'S256',
        scope: 'memory:read offline_access',
      });
      const infoB = await store1.getAuthorizeTransaction(txB.transactionId, txB.consentToken, kp1.publicKeyBase64Url);
      const apprB = await buildSignedApproval({
        fx,
        txId: txB.transactionId,
        approvalChallenge: infoB.approvalChallenge,
        clientId: dcr.clientId,
        ingressPk: kp1.publicKeyBase64Url,
        grantedScopes: ['memory:read', 'offline_access'],
        entryId: 'conn_crash_b',
      });
      const codeB = new URL(
        (
          await store1.approveAuthorizeTransaction({
            txId: txB.transactionId,
            consentToken: txB.consentToken,
            ...apprB,
          })
        ).redirectUrl,
      ).searchParams.get('code')!;
      const tokB0 = await store1.exchangeAuthorizationCode({
        code: codeB,
        clientId: dcr.clientId,
        redirectUri: 'https://crash.example/cb',
        codeVerifier: pkB.verifier,
      });

      // ZERO Referee onCommit / renew calls happened; RAM stateRevision bumped for every replicated mutation.
      assert.equal(onCommitCalls1, 1);
      assert.equal(hub.renewCalls, renewsBefore);
      assert.ok(store1.getStateRevision() > store2.getStateRevision());

      // Backup VM 2 runs a normal 5s poll tick -> pulls updated stateRevision automatically (still ZERO Referee commits!).
      await sync2.tick();
      assert.equal(store2.getStateRevision(), store1.getStateRevision());
      assert.equal(onCommitCalls1, 1);
      assert.equal(hub.renewCalls, renewsBefore);

      // Active VM 1 crashes UNGRACEFULLY (close peer server + stop sync; NO drainAndReleaseLease!).
      await closeServer(peerSrv1);
      sync1.stop();

      // Lease expires -> backup VM 2 promotes to active!
      monoMs += 60_000;
      await sync2.tick();
      assert.equal(store2.getRole(), 'active');

      // Active tokens minted before the crash remain valid immediately after failover.
      assert.equal(store2.verifyAccessToken(tokA1.access_token).entryId, 'conn_crash_a');
      assert.equal(store2.verifyAccessToken(tokB0.access_token).entryId, 'conn_crash_b');

      // 1. Replaying the used ct1_ consent fails (404)!
      await assert.rejects(
        () =>
          store2.approveAuthorizeTransaction({
            txId: txA.transactionId,
            consentToken: txA.consentToken,
            ...apprA,
          }),
        (err: unknown) => err instanceof McpIngressError && err.status === 404,
      );
      await assert.rejects(
        () => store2.declineAuthorizeTransaction({ txId: txA.transactionId, consentToken: txA.consentToken }),
        (err: unknown) => err instanceof McpIngressError && err.status === 404,
      );

      // 2. Replaying the used mc1_ auth code fails AND revokes Grant B's family!
      await assert.rejects(
        () =>
          store2.exchangeAuthorizationCode({
            code: codeB,
            clientId: dcr.clientId,
            redirectUri: 'https://crash.example/cb',
            codeVerifier: pkB.verifier,
          }),
        /replay detected/i,
      );
      assert.throws(() => store2.verifyAccessToken(tokB0.access_token), /revoked/i);
      await assert.rejects(
        () => store2.rotateRefreshToken({ refreshToken: tokB0.refresh_token, clientId: dcr.clientId }),
        /revoked/i,
      );

      // 3. Replaying the previously rotated mr1_ refresh token triggers reuse detection & revokes Grant A's family!
      await assert.rejects(
        () => store2.rotateRefreshToken({ refreshToken: tokA0.refresh_token, clientId: dcr.clientId }),
        /replay detected/i,
      );
      assert.throws(() => store2.verifyAccessToken(tokA1.access_token), /revoked/i);
      await assert.rejects(
        () => store2.rotateRefreshToken({ refreshToken: tokA1.refresh_token, clientId: dcr.clientId }),
        /revoked/i,
      );
    } finally {
      sync1?.stop();
      sync2?.stop();
      await Promise.all([closeServer(peerSrv1), closeServer(peerSrv2)]);
    }
  });
});
