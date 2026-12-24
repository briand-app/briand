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
    consentCsrf: 'csrf-upg-1',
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
  assert.match(html, /action="\/oauth\/authorize\/wtx_upg\/verify"/);
  assert.match(html, /name="decision" value="continue"/);
  assert.match(html, /name="decision" value="decline"/);
  assert.match(html, /name="consent_csrf" value="csrf-upg-1"/);
  assert.doesNotMatch(html, /<details class="advanced-box" id="advanced-permissions" open>/);

  const errHtml = renderOAuthUpgradeConfirmHtml({
    transactionId: 'wtx_upg',
    displayName: 'Claude',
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
    consentCsrf: 'csrf-token-val-1234567890',
    existingScopes: ['memory:read'],
    requestedScopes: ['module:read'],
    existingMemoryScopes: ['fact'],
  });
  assert.match(csrfUpgradeHtml, /<input type="hidden" name="consent_csrf" value="csrf-token-val-1234567890" \/>/);
});

test('authorize script coalesces /status polls via pollInFlight and updates consent_mode on upgrade prefill', async () => {
  const html = renderOAuthAuthorizeHtml({ ...BASE_AUTHORIZE, walletOrigin: 'https://wallet.enbox.id' });
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  let cb!: () => void;
  let calls = 0;
  let resolveFirst!: (v: unknown) => void;
  let next: Promise<unknown> = new Promise(r => void (resolveFirst = r));
  const consentMode = { name: 'consent_mode', value: 'initial' };
  const scopes = ['memory:read', 'apps:publish'].map((value, i) => ({ value, checked: i === 0 }));
  const mems = ['fact', 'preference'].map(value => ({ value, checked: true }));
  const noop = () => '';
  const fns = ['addEventListener', 'getAttribute', 'setAttribute', 'appendChild', 'submit'];
  const base = Object.fromEntries(fns.map(k => [k, noop]));
  const querySelector = (s: string) => (s.includes('consent_mode') ? consentMode : null);
  const querySelectorAll = (s: string) =>
    s.includes('approved_scopes') ? scopes : s.includes('allowed_memory_scopes') ? mems : [];
  const makeEl = () => ({ ...base, dataset: {}, value: '0', querySelector, querySelectorAll });
  const byId = new Map<string, ReturnType<typeof makeEl>>();
  const getElementById = (id: string) => byId.get(id) ?? (byId.set(id, makeEl()), byId.get(id)!);
  const createTextNode = (textContent: string) => ({ textContent });
  const document = { getElementById, querySelectorAll: () => [], createElement: makeEl, createTextNode };
  const window = { addEventListener: noop, removeEventListener: noop, screen: { width: 1280, height: 800 } };
  const setInterval = (fn: () => void) => ((cb = fn), 1);
  const fetch = () => ((calls += 1), next);
  const globals = { document, window, navigator: {}, setInterval, clearInterval: noop, encodeURIComponent, fetch };
  vm.runInNewContext(script, { ...globals, setTimeout: () => 1, clearTimeout: noop });
  cb();
  cb();
  cb();
  assert.equal(calls, 1);
  resolveFirst({ ok: true, json: async () => ({ has_wallet_response: false, status: 'awaiting_wallet' }) });
  await new Promise(r => setTimeout(r, 15));
  const upg = { has_wallet_response: true, is_upgrade: true, prefill_scopes: ['memory:read', 'apps:publish'] };
  next = Promise.resolve({ ok: true, json: async () => ({ ...upg, existing_memory_scopes: ['fact'] }) });
  cb();
  assert.equal(calls, 2);
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual([consentMode.value, scopes[1].checked, mems[1].checked], ['upgrade_prefilled', true, false]);
});

test('renderOAuthAuthorizeHtml emits split edit flags and renderOAuthUpgradeConfirmHtml summarizes added and removed scopes and memory categories', () => {
  const uneditedHtml = renderOAuthAuthorizeHtml({ ...BASE_AUTHORIZE });
  assert.match(uneditedHtml, /<input type="hidden" name="scopes_edited" value="0" \/>/);
  assert.match(uneditedHtml, /<input type="hidden" name="memory_scopes_edited" value="0" \/>/);
  assert.match(uneditedHtml, /var scopesEdited = false;/);
  assert.match(uneditedHtml, /var memoryScopesEdited = false;/);

  const editedRetryHtml = renderOAuthAuthorizeHtml({
    ...BASE_AUTHORIZE,
    scopesEdited: true,
    memoryScopesEdited: true,
  });
  assert.match(editedRetryHtml, /<input type="hidden" name="scopes_edited" value="1" \/>/);
  assert.match(editedRetryHtml, /<input type="hidden" name="memory_scopes_edited" value="1" \/>/);
  assert.match(editedRetryHtml, /var scopesEdited = true;/);
  assert.match(editedRetryHtml, /var memoryScopesEdited = true;/);

  const removedOnlyHtml = renderOAuthUpgradeConfirmHtml({
    transactionId: 'wtx_upg_rem',
    displayName: 'Claude',
    existingScopes: ['memory:read', 'module:read'],
    requestedScopes: ['memory:read', 'memory:propose'],
    selectedScopes: ['memory:read'],
    existingMemoryScopes: ['fact', 'preference'],
    selectedMemoryScopes: ['fact'],
  });
  assert.match(removedOnlyHtml, /Removing/);
  assert.match(removedOnlyHtml, /- Read approved collections/);
  assert.match(removedOnlyHtml, /- Memory: Preferences/);
  assert.doesNotMatch(removedOnlyHtml, /No new permissions requested/);

  const wildcardMemHtml = renderOAuthUpgradeConfirmHtml({
    transactionId: 'wtx_upg_star',
    displayName: 'Claude',
    existingScopes: ['memory:read'],
    requestedScopes: ['memory:read'],
    selectedScopes: ['memory:read'],
    existingMemoryScopes: ['*'],
    selectedMemoryScopes: ['fact', 'preference'],
  });
  assert.match(wildcardMemHtml, /Removing/);
  assert.match(wildcardMemHtml, /- Memory: Decisions/);
  assert.match(wildcardMemHtml, /- Memory: Rules &amp; boundaries/);
  assert.match(wildcardMemHtml, /- Memory: Chat &amp; session history/);
  assert.doesNotMatch(wildcardMemHtml, /No new permissions requested/);

  const addedMemHtml = renderOAuthUpgradeConfirmHtml({
    transactionId: 'wtx_upg_addmem',
    displayName: 'Claude',
    existingScopes: ['memory:read'],
    requestedScopes: ['memory:read'],
    selectedScopes: ['memory:read'],
    existingMemoryScopes: ['fact'],
    selectedMemoryScopes: ['fact', 'decision'],
  });
  assert.match(addedMemHtml, /Adding/);
  assert.match(addedMemHtml, /\+ Memory: Decisions/);
  assert.doesNotMatch(addedMemHtml, /Removing/);
  assert.doesNotMatch(addedMemHtml, /No new permissions requested/);
});
