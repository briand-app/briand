import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { renderOAuthAuthorizeHtml, renderOAuthUpgradeConfirmHtml } from './mcp/consent/pages.js';
import { READ_ONLY_CONSENT_OAUTH_SCOPES } from './mcp/consent/scopes.js';

const BASE_AUTHORIZE = {
  transactionId: 'wtx_test123',
  displayName: 'Claude',
  verifiedOrigin: 'https://claude.ai',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  walletUri: 'https://wallet.enbox.id/connect?req=abc',
  requestedScopes: ['memory:read', 'memory:propose', 'module:read', 'module:prepare', 'offline_access'],
  cspNonce: 'nonce-abc-123',
};

test('renderOAuthAuthorizeHtml renders calm single-focus open stage with collapsed advanced drawer and presets', () => {
  const html = renderOAuthAuthorizeHtml({
    ...BASE_AUTHORIZE,
    walletOrigin: 'https://wallet.enbox.id',
  });
  assert.match(html, /id="action-card" class="action-card" data-stage="open"/);
  assert.match(html, /<button class="btn btn-full" id="open-wallet-btn" type="button">Open Enbox Wallet<\/button>/);
  assert.match(html, /id="popup-blocked-note" class="inline-note" hidden/);
  assert.match(html, /class="stage-popup"/);
  assert.doesNotMatch(html, /Match 3 symbols/);
  assert.match(html, /id="connect-submit-btn" type="submit" hidden/);
  assert.match(html, /id="wallet-status" class="status-pill" hidden/);
  assert.match(html, /<details class="advanced-box" id="advanced-permissions">/);
  assert.doesNotMatch(html, /<details class="advanced-box" id="advanced-permissions" open>/);
  assert.match(html, /id="access-mode-badge"[^>]*>Recommended</);
  assert.match(html, /Read your Enbox identity profile \(name, bio, links — read-only\)\./);
  assert.match(html, /data-preset="recommended" aria-pressed="true"/);
  assert.match(html, /data-preset="readonly" aria-pressed="false"/);
  assert.match(html, /if \(Array\.isArray\(memScopes\)\)/);
  assert.doesNotMatch(html, /\bon(?:click|change|submit|load|error)=/i);
  assert.doesNotMatch(html, /innerHTML/i);
  assert.doesNotMatch(html, /Secure OAuth sign-in/i);
  for (const scope of [
    'memory:read',
    'memory:propose',
    'module:read',
    'module:prepare',
    'apps:manage',
    'offline_access',
  ]) {
    assert.match(html, new RegExp(`name="approved_scopes" value="${scope}"\\s+checked`));
  }
  for (const scope of ['apps:publish', 'conversation:sync', 'session:read']) {
    assert.doesNotMatch(html, new RegExp(`name="approved_scopes" value="${scope}"\\s+checked`));
  }
  assert.equal(READ_ONLY_CONSENT_OAUTH_SCOPES.includes('module:prepare' as never), false);
  const scriptMatch = /<script nonce="nonce-abc-123">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch?.[1], 'inline consent script is present');
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1]), 'serialized consent helper script parses as valid JS');
});

test('renderOAuthAuthorizeHtml switches initial stage for symbols, verified+error, opt-in hints, and escapes untrusted strings', () => {
  const symbolsHtml = renderOAuthAuthorizeHtml({
    ...BASE_AUTHORIZE,
    verificationSymbols: [
      { id: 1, emoji: '🦊', label: 'Fox' },
      { id: 2, emoji: '🌙', label: 'Moon' },
      { id: 3, emoji: '🌲', label: 'Pine' },
    ],
  });
  assert.match(symbolsHtml, /data-stage="symbols"/);
  assert.match(symbolsHtml, /Fox/);
  assert.match(symbolsHtml, /Moon/);
  assert.match(symbolsHtml, /Pine/);
  assert.match(symbolsHtml, /id="wallet-status" class="status-pill">Waiting for approval in Enbox Wallet…/);

  const verifiedErrHtml = renderOAuthAuthorizeHtml({
    ...BASE_AUTHORIZE,
    walletApproved: true,
    errorMessage: 'Select at least one permission.',
    requestedScopes: ['memory:read', 'apps:publish'],
  });
  assert.match(verifiedErrHtml, /data-stage="verified"/);
  assert.match(verifiedErrHtml, /<details class="advanced-box" id="advanced-permissions" open>/);
  assert.match(verifiedErrHtml, /id="connect-submit-btn" type="submit">Continue to Claude</);
  assert.match(verifiedErrHtml, /id="requested-optin-hint"/);
  assert.match(verifiedErrHtml, /Publish personal apps to the web/);
  assert.doesNotMatch(verifiedErrHtml, /name="approved_scopes" value="apps:publish"\s+checked/);

  const xssHtml = renderOAuthAuthorizeHtml({
    ...BASE_AUTHORIZE,
    displayName: '<img src=x onerror=alert(1)>',
    verifiedOrigin: undefined,
    redirectUri: 'https://evil.example/cb?x="><script>alert(2)</script>',
    allLoopbackRedirects: true,
    errorMessage: '<b>bad</b>',
  });
  assert.doesNotMatch(xssHtml, /<img src=x/);
  assert.doesNotMatch(xssHtml, /<script>alert\(2\)/);
  assert.doesNotMatch(xssHtml, /<b>bad<\/b>/);
  assert.match(xssHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(xssHtml, /Unverified app/);
  assert.match(xssHtml, /loopback/i);
});

test('renderOAuthUpgradeConfirmHtml renders zero scripts, clear what-is-changing summary, and preserves required tags', () => {
  const html = renderOAuthUpgradeConfirmHtml({
    transactionId: 'wtx_upg',
    displayName: 'Claude',
    verifiedOrigin: 'https://claude.ai',
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    confirmToken: 'tok-xyz',
    existingScopes: ['memory:read', 'module:read'],
    requestedScopes: ['apps:publish'],
    existingMemoryScopes: ['fact', 'preference'],
  });
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /\bon(?:click|change|submit|load|error)=/i);
  assert.match(html, /What’s changing/);
  assert.match(html, /Already allowed/);
  assert.match(html, /Adding/);
  assert.match(html, /<span class="opt-tag">allowed<\/span>/);
  assert.match(html, /<span class="opt-tag">new · requested<\/span>/);
  assert.match(html, /name="confirm_token" value="tok-xyz"/);
  assert.doesNotMatch(html, /<details class="advanced-box" id="advanced-permissions" open>/);

  const errHtml = renderOAuthUpgradeConfirmHtml({
    transactionId: 'wtx_upg',
    displayName: 'Claude',
    confirmToken: 'tok-xyz',
    existingScopes: ['memory:read'],
    requestedScopes: [],
    existingMemoryScopes: ['fact'],
    errorMessage: 'Pick at least one memory category.',
  });
  assert.match(errHtml, /<details class="advanced-box" id="advanced-permissions" open>/);
  assert.match(errHtml, /No new permissions requested/);

  const csrfAuthHtml = renderOAuthAuthorizeHtml({
    ...BASE_AUTHORIZE,
    consentCsrf: 'csrf-token-val-1234567890',
  });
  assert.match(csrfAuthHtml, /<input type="hidden" name="consent_csrf" value="csrf-token-val-1234567890" \/>/);
  assert.match(csrfAuthHtml, /var consentCsrf = "csrf-token-val-1234567890";/);

  const csrfUpgradeHtml = renderOAuthUpgradeConfirmHtml({
    transactionId: 'wtx_upg',
    displayName: 'Claude',
    confirmToken: 'tok-xyz',
    consentCsrf: 'csrf-token-val-1234567890',
    existingScopes: ['memory:read'],
    requestedScopes: ['module:read'],
    existingMemoryScopes: ['fact'],
  });
  assert.match(csrfUpgradeHtml, /<input type="hidden" name="consent_csrf" value="csrf-token-val-1234567890" \/>/);
});

test('authorize script coalesces overlapping /status polls via pollInFlight and updates consent_mode on applyUpgradePrefill', async () => {
  const html = renderOAuthAuthorizeHtml({
    ...BASE_AUTHORIZE,
    walletOrigin: 'https://wallet.enbox.id',
  });
  const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch?.[1], 'inline authorize script must be present');
  const scriptBody = scriptMatch[1];

  let intervalCb: (() => void) | undefined;
  let fetchCalls = 0;
  let resolveFetch!: (val: unknown) => void;
  let fetchPromise = new Promise(resolve => {
    resolveFetch = resolve;
  });

  const consentModeInput = { name: 'consent_mode', value: 'initial' };
  const scopeBoxes = [
    { name: 'approved_scopes', value: 'memory:read', checked: true },
    { name: 'approved_scopes', value: 'apps:publish', checked: false },
  ];
  const memBoxes = [
    { name: 'allowed_memory_scopes', value: 'fact', checked: true },
    { name: 'allowed_memory_scopes', value: 'preference', checked: true },
  ];
  const makeNode = (id: string) => ({
    id,
    hidden: false,
    disabled: false,
    open: false,
    textContent: '',
    className: '',
    dataset: {} as Record<string, string>,
    value: '0',
    addEventListener: () => {},
    getAttribute: () => '',
    setAttribute: () => {},
    appendChild: () => {},
    submit: () => {},
    querySelectorAll: (sel: string) =>
      sel.includes('approved_scopes') ? scopeBoxes : sel.includes('allowed_memory_scopes') ? memBoxes : [],
    querySelector: (sel: string) => (sel.includes('consent_mode') ? consentModeInput : null),
  });
  const nodes = new Map<string, ReturnType<typeof makeNode>>();
  const getById = (id: string) => {
    let n = nodes.get(id);
    if (!n) {
      n = makeNode(id);
      nodes.set(id, n);
    }
    return n;
  };

  const sandbox = {
    document: {
      getElementById: getById,
      querySelectorAll: () => [],
      createElement: () => makeNode('el'),
      createTextNode: (t: string) => ({ textContent: t }),
    },
    window: {
      addEventListener: () => {},
      removeEventListener: () => {},
      screen: { width: 1280, height: 800 },
    },
    navigator: {},
    setInterval: (fn: () => void) => {
      intervalCb = fn;
      return 1;
    },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    encodeURIComponent,
    fetch: () => {
      fetchCalls += 1;
      return fetchPromise;
    },
  };

  vm.runInNewContext(scriptBody, sandbox);
  assert.ok(intervalCb, 'poll interval registered');

  // Overlapping ticks while first /status fetch is still pending must not start a second request.
  intervalCb();
  intervalCb();
  intervalCb();
  assert.equal(fetchCalls, 1, 'pollInFlight prevents overlapping /status polls');

  // Resolve with an upgrade prefill payload -> applyUpgradePrefill updates consent_mode to upgrade_prefilled.
  resolveFetch({
    ok: true,
    json: async () => ({
      has_wallet_response: true,
      is_upgrade: true,
      prefill_scopes: ['memory:read', 'apps:publish'],
      existing_memory_scopes: ['fact'],
    }),
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(consentModeInput.value, 'upgrade_prefilled', 'applyUpgradePrefill sets consent_mode=upgrade_prefilled');
  assert.equal(scopeBoxes[1]?.checked, true);
  assert.equal(memBoxes[1]?.checked, false);

  // Also ensure a non-ready response releases pollInFlight for the next tick.
  fetchCalls = 0;
  fetchPromise = Promise.resolve({
    ok: true,
    json: async () => ({ has_wallet_response: false, status: 'awaiting_wallet' }),
  });
  const html2 = renderOAuthAuthorizeHtml({ ...BASE_AUTHORIZE, walletOrigin: 'https://wallet.enbox.id' });
  let intervalCb2: (() => void) | undefined;
  vm.runInNewContext(html2.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1], {
    ...sandbox,
    setInterval: (fn: () => void) => {
      intervalCb2 = fn;
      return 2;
    },
  });
  intervalCb2!();
  await new Promise(resolve => setTimeout(resolve, 20));
  intervalCb2!();
  assert.equal(fetchCalls, 2, 'pollInFlight resets after completion so subsequent ticks proceed');
});
