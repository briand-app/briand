import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import {
  cosignReleaseManifest,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type ReleaseManifestRole,
  type SignedReleaseManifest,
} from '@briand/shared/confidential-attestation';
import {
  BUILD_MANIFEST_DOMAIN,
  canonicalJson,
  extractHtmlAssetRefs,
  readPinnedTrustRootsFromGuestSetup,
  sha256Hex,
  validateSecurityHeaders,
  verifyBuildManifestSignature,
  verifyLiveProduction,
} from './verify-live.js';

const ORIGIN = 'https://private.briand.app';
const TRUST_ROOTS_HEX = '1e133afd1a2ece1474f7676566035752a10d597868731ba13c7f4c9bb6406dc6';
const NOW_SEC = 1_800_000_000;

function makeEd25519Pair(keyId: string): {
  keyId: string;
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
  webCryptoPrivate: Promise<CryptoKey>;
  pinned: PinnedManifestPublicKey;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubJwk = publicKey.export({ format: 'jwk' }) as { kty: 'OKP'; crv: 'Ed25519'; x: string };
  const privJwk = privateKey.export({ format: 'jwk' });
  const webCryptoPrivate = crypto.subtle.importKey('jwk', privJwk, { name: 'Ed25519' }, false, ['sign']);
  return {
    keyId,
    privateKey,
    webCryptoPrivate,
    pinned: { keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: pubJwk.x } },
  };
}

function makeGoodHeaders(overrides?: Record<string, string>): Headers {
  const h = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy':
      "default-src 'self'; img-src 'self' data: blob: https://wallet.enbox.id; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https: wss:; font-src 'self'; frame-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  });
  for (const [k, v] of Object.entries(overrides ?? {})) {
    h.set(k, v);
  }
  return h;
}

async function makeSignedRelease(
  role: ReleaseManifestRole,
  signer1: ReturnType<typeof makeEd25519Pair>,
  signer2: ReturnType<typeof makeEd25519Pair>,
): Promise<SignedReleaseManifest> {
  const payload: ReleaseManifestPayload = {
    schemaVersion: 1,
    releaseId: `briand-tdx-${role}-a93b362`,
    channel: 'private-experimental',
    role,
    imageBuildTimeSeconds: NOW_SEC - 3600,
    expiresAtSeconds: NOW_SEC + 86_400,
    secureBootMode: 'custom-uefi',
    trustRootsSha256: TRUST_ROOTS_HEX,
    buildFingerprint: 'a93b362',
    tdAttributesPolicy: {
      requireDebugOff: true,
      requirePerfmonOff: true,
      requireSeptVeDisable: true,
    },
    measurements: {
      mrTd: 'a1'.repeat(48),
      rtMr0: 'b2'.repeat(48),
      rtMr1: 'c3'.repeat(48),
      rtMr2: 'd4'.repeat(48),
      rtMr3: '00'.repeat(48),
      expectedDmVerityRootHash: 'e5'.repeat(32),
      expectedCmdline: `/vmlinuz root=/dev/mapper/verityroot roothash=${'e5'.repeat(32)} briand.role=${role}`,
      allowedGcpProjects: ['123456789012'],
      allowedGcpZones: ['us-central1-a'],
      allowedMrOwners: ['f6'.repeat(48)],
    },
  };
  return cosignReleaseManifest(payload, [
    { keyId: signer1.keyId, privateKey: await signer1.webCryptoPrivate },
    { keyId: signer2.keyId, privateKey: await signer2.webCryptoPrivate },
  ]);
}

test('reads pinned trustRootsSha256 from infra/tdx-image/setup-guest.sh', () => {
  const pin = readPinnedTrustRootsFromGuestSetup();
  assert.match(pin, /^[a-f0-9]{64}$/);
});

test('validateSecurityHeaders enforces strict CSP, no-transform, HSTS, Referrer-Policy, and X-Frame-Options', () => {
  const ok = validateSecurityHeaders(makeGoodHeaders());
  assert.equal(ok.xFrameOptions, 'DENY');
  assert.equal(ok.referrerPolicy, 'no-referrer');

  assert.throws(
    () =>
      validateSecurityHeaders(
        makeGoodHeaders({
          'content-security-policy':
            "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
        }),
      ),
    /script-src/,
  );

  // Appended script sources or unsafe-inline must not slip past directive verification
  assert.throws(
    () =>
      validateSecurityHeaders(
        makeGoodHeaders({
          'content-security-policy':
            "script-src 'self' 'wasm-unsafe-eval' https://evil.example; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
        }),
      ),
    /script-src/,
  );

  // Duplicate CSP directives must fail closed
  assert.throws(
    () =>
      validateSecurityHeaders(
        makeGoodHeaders({
          'content-security-policy':
            "script-src 'self' 'wasm-unsafe-eval'; script-src 'unsafe-inline'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
        }),
      ),
    /duplicate "script-src"/,
  );

  assert.throws(
    () =>
      validateSecurityHeaders(
        makeGoodHeaders({
          'content-security-policy':
            "script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
        }),
      ),
    /frame-src/,
  );

  assert.throws(
    () => validateSecurityHeaders(makeGoodHeaders({ 'cache-control': 'public, max-age=60' })),
    /no-transform/,
  );

  // Disabled or malformed HSTS (RFC 6797 §8.1 max-age=0) must fail closed
  assert.throws(
    () => validateSecurityHeaders(makeGoodHeaders({ 'strict-transport-security': 'max-age=0; includeSubDomains' })),
    /positive max-age/,
  );
  assert.throws(
    () => validateSecurityHeaders(makeGoodHeaders({ 'strict-transport-security': 'max-age=123abc' })),
    /invalid max-age/,
  );
  assert.throws(
    () => validateSecurityHeaders(makeGoodHeaders({ 'strict-transport-security': 'max-age=3600; max-age=0' })),
    /duplicate max-age/,
  );
});

test('extractHtmlAssetRefs resolves relative, root-relative, absolute, entity-encoded, and <base href> URLs', () => {
  const html = [
    '<!doctype html><head>',
    '<link rel="canonical" href="https://private.briand.app/">',
    '<link rel="stylesheet" href="https://private.briand.app/assets/app.css?v=1">',
    '<script src="./theme.js"></script>',
    '<script src="./app.js?v=2&amp;lang=en"></script>',
    '<script type="module" src="/assets/main-abc.js?h=9&#38;k=1"></script>',
    '<script src="https://evil.example/x.js"></script>',
    '<!-- <script src="/commented-out.js"></script> -->',
    '</head>',
  ].join('');
  assert.deepEqual(extractHtmlAssetRefs(html, `${ORIGIN}/`), [
    { assetPath: '/app.js', fetchUrl: `${ORIGIN}/app.js?v=2&lang=en` },
    { assetPath: '/assets/app.css', fetchUrl: `${ORIGIN}/assets/app.css?v=1` },
    { assetPath: '/assets/main-abc.js', fetchUrl: `${ORIGIN}/assets/main-abc.js?h=9&k=1` },
    { assetPath: '/theme.js', fetchUrl: `${ORIGIN}/theme.js` },
  ]);

  const htmlWithBase = [
    '<!doctype html><head>',
    '<base href="/assets/">',
    '<base href="/ignored-second-base/">',
    '<link rel="stylesheet" href="./style.css">',
    '<script src="entry.js?v=1&amp;mode=strict"></script>',
    '</head>',
  ].join('');
  assert.deepEqual(extractHtmlAssetRefs(htmlWithBase, `${ORIGIN}/`), [
    { assetPath: '/assets/entry.js', fetchUrl: `${ORIGIN}/assets/entry.js?v=1&mode=strict` },
    { assetPath: '/assets/style.css', fetchUrl: `${ORIGIN}/assets/style.css` },
  ]);
});

test('verifyBuildManifestSignature accepts valid signature and rejects tampered payload or untrusted key', () => {
  const signer = makeEd25519Pair('briand-release-2026-12');
  const payload = {
    version: 1 as const,
    origin: ORIGIN,
    buildSha: 'a93b362',
    builtAt: '2026-12-31T03:50:46.017Z',
    manifestKeyId: signer.keyId,
    assets: { '/index.html': 'ab'.repeat(32) },
  };
  const signature = sign(
    null,
    Buffer.from(`${BUILD_MANIFEST_DOMAIN}\0${canonicalJson(payload)}`, 'utf8'),
    signer.privateKey,
  ).toString('base64url');

  const verified = verifyBuildManifestSignature({ ...payload, signature }, ORIGIN, [signer.pinned]);
  assert.equal(verified.buildSha, 'a93b362');

  assert.throws(
    () => verifyBuildManifestSignature({ ...payload, buildSha: 'deadbeef', signature }, ORIGIN, [signer.pinned]),
    /signature verification failed/,
  );

  assert.throws(
    () =>
      verifyBuildManifestSignature({ ...payload, signature: Buffer.alloc(32, 1).toString('base64url') }, ORIGIN, [
        signer.pinned,
      ]),
    /must be 64 bytes/,
  );

  assert.throws(() => verifyBuildManifestSignature({ ...payload, signature }, ORIGIN, []), /untrusted keyId/);
});

test('verifyLiveProduction fails closed on tampered HTML, tampered JS asset, or missing Rekor proof on release manifests', async () => {
  const s1 = makeEd25519Pair('briand-release-2026-12');
  const s2 = makeEd25519Pair('briand-release-cosign-2');
  const htmlBytes = Buffer.from(
    '<!doctype html><script src="./theme.js?v=2"></script><script type="module" src="https://private.briand.app/assets/main.js"></script>',
    'utf8',
  );
  const themeBytes = Buffer.from('console.log("theme");', 'utf8');
  const mainBytes = Buffer.from('console.log("main");', 'utf8');

  const workerManifestBytes = Buffer.from(JSON.stringify(await makeSignedRelease('worker', s1, s2)), 'utf8');
  const klManifestBytes = Buffer.from(JSON.stringify(await makeSignedRelease('key-locker', s1, s2)), 'utf8');
  const mcpManifestBytes = Buffer.from(JSON.stringify(await makeSignedRelease('mcp-ingress', s1, s2)), 'utf8');

  const buildPayload = {
    version: 1 as const,
    origin: ORIGIN,
    buildSha: 'a93b362',
    builtAt: '2026-12-31T03:50:46.017Z',
    manifestKeyId: s1.keyId,
    releaseManifestSha256: sha256Hex(workerManifestBytes),
    assets: {
      '/index.html': sha256Hex(htmlBytes),
      '/theme.js': sha256Hex(themeBytes),
      '/assets/main.js': sha256Hex(mainBytes),
      '/.well-known/briand-release-manifest.json': sha256Hex(workerManifestBytes),
      '/.well-known/briand-key-locker-release-manifest.json': sha256Hex(klManifestBytes),
      '/.well-known/briand-mcp-ingress-release-manifest.json': sha256Hex(mcpManifestBytes),
    },
  };
  const buildSignature = sign(
    null,
    Buffer.from(`${BUILD_MANIFEST_DOMAIN}\0${canonicalJson(buildPayload)}`, 'utf8'),
    s1.privateKey,
  ).toString('base64url');
  const buildManifestBytes = Buffer.from(JSON.stringify({ ...buildPayload, signature: buildSignature }), 'utf8');

  const requestedUrls: string[] = [];
  const makeMockFetch = (overrides?: Partial<Record<string, Buffer>>): typeof fetch => {
    const routes: Record<string, { bytes: Buffer; headers?: Headers }> = {
      [`${ORIGIN}/`]: { bytes: overrides?.['/'] ?? htmlBytes, headers: makeGoodHeaders() },
      [`${ORIGIN}/theme.js?v=2`]: { bytes: overrides?.['/theme.js?v=2'] ?? themeBytes },
      [`${ORIGIN}/assets/main.js`]: { bytes: overrides?.['/assets/main.js'] ?? mainBytes },
      [`${ORIGIN}/.well-known/briand-build-manifest.json`]: {
        bytes: overrides?.['/.well-known/briand-build-manifest.json'] ?? buildManifestBytes,
      },
      [`${ORIGIN}/.well-known/briand-release-manifest.json`]: { bytes: workerManifestBytes },
      [`${ORIGIN}/.well-known/briand-key-locker-release-manifest.json`]: { bytes: klManifestBytes },
      [`${ORIGIN}/.well-known/briand-mcp-ingress-release-manifest.json`]: { bytes: mcpManifestBytes },
    };
    return async input => {
      const url = String(input);
      requestedUrls.push(url);
      const entry = routes[url];
      if (!entry) return new Response('Not found', { status: 404 });
      return new Response(new Uint8Array(entry.bytes), { status: 200, headers: entry.headers });
    };
  };

  // Tampered HTML fails build manifest digest check
  await assert.rejects(
    verifyLiveProduction({
      origin: ORIGIN,
      expectedTrustRootsSha256: TRUST_ROOTS_HEX,
      pinnedManifestKeys: [s1.pinned, s2.pinned],
      fetchImpl: makeMockFetch({ '/': Buffer.from('<!doctype html><script>alert(1)</script>') }),
      nowSeconds: NOW_SEC,
    }),
    /Live \/index\.html SHA-256 mismatch/,
  );

  // Tampered JS asset fails build manifest digest check
  await assert.rejects(
    verifyLiveProduction({
      origin: ORIGIN,
      expectedTrustRootsSha256: TRUST_ROOTS_HEX,
      pinnedManifestKeys: [s1.pinned, s2.pinned],
      fetchImpl: makeMockFetch({ '/assets/main.js': Buffer.from('console.log("tampered");') }),
      nowSeconds: NOW_SEC,
    }),
    /Live asset \/assets\/main\.js SHA-256 mismatch/,
  );

  // HTML referencing an asset omitted from the signed build manifest fails closed in BOTH default and --all-assets modes
  const unsignedHtml = Buffer.from('<!doctype html><script src="./unsigned.js"></script>', 'utf8');
  const unsignedBuildPayload = {
    ...buildPayload,
    assets: { ...buildPayload.assets, '/index.html': sha256Hex(unsignedHtml) },
  };
  const unsignedBuildSig = sign(
    null,
    Buffer.from(`${BUILD_MANIFEST_DOMAIN}\0${canonicalJson(unsignedBuildPayload)}`, 'utf8'),
    s1.privateKey,
  ).toString('base64url');
  const unsignedOverrides = {
    '/': unsignedHtml,
    '/.well-known/briand-build-manifest.json': Buffer.from(
      JSON.stringify({ ...unsignedBuildPayload, signature: unsignedBuildSig }),
      'utf8',
    ),
  };
  for (const allAssets of [false, true]) {
    await assert.rejects(
      verifyLiveProduction({
        origin: ORIGIN,
        allAssets,
        expectedTrustRootsSha256: TRUST_ROOTS_HEX,
        pinnedManifestKeys: [s1.pinned, s2.pinned],
        fetchImpl: makeMockFetch(unsignedOverrides),
        nowSeconds: NOW_SEC,
      }),
      /Referenced asset "\/unsigned\.js" is missing from signed build manifest/,
    );
  }

  // Production release manifest without Rekor transparency proof fails closed, and asset fetches preserve query strings
  requestedUrls.length = 0;
  await assert.rejects(
    verifyLiveProduction({
      origin: ORIGIN,
      expectedTrustRootsSha256: TRUST_ROOTS_HEX,
      pinnedManifestKeys: [s1.pinned, s2.pinned],
      fetchImpl: makeMockFetch(),
      nowSeconds: NOW_SEC,
    }),
    /TRANSPARENCY_PROOF_MISSING/,
  );
  assert.ok(requestedUrls.includes(`${ORIGIN}/theme.js?v=2`), 'Expected relative asset fetch to preserve query string');

  // Sanity: sha256Hex matches Node createHash
  assert.equal(sha256Hex(themeBytes), createHash('sha256').update(themeBytes).digest('hex'));
});
