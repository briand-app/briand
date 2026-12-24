import type { CredentialLeakKind } from './types.js';

function hasPrivateJwkText(text: string): boolean {
  const ktyRe = /"kty"\s*:\s*"(OKP|EC|RSA|oct)"/g;
  let match: RegExpExecArray | null;
  while ((match = ktyRe.exec(text)) !== null) {
    const start = Math.max(0, match.index - 2048);
    const end = Math.min(text.length, match.index + match[0].length + 2048);
    const windowText = text.slice(start, end);
    if (match[1] === 'oct') {
      if (/"k"\s*:\s*"[A-Za-z0-9_-]{16,}"/.test(windowText)) return true;
    } else if (/"d"\s*:\s*"[A-Za-z0-9_-]{16,}"/.test(windowText)) {
      return true;
    }
  }
  return false;
}

function detectPlainCredentialLeak(text: string): {
  leaked: boolean;
  kind?: CredentialLeakKind;
  reason?: string;
} {
  if (
    /\b(?:sk-(?:proj-|or-|ant-)?[\w-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{32,}|xox[baprs]-[0-9A-Za-z-]{16,})\b/.test(
      text,
    ) ||
    /\b[A-Z0-9_]*(?:API_KEY|SECRET_KEY|SECRET|ACCESS_TOKEN|REFRESH_TOKEN)\s*[:=]\s*\S{6,}/i.test(text)
  ) {
    return { leaked: true, kind: 'api-key', reason: 'Detected raw API key or secret token.' };
  }

  if (
    /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i.test(text) ||
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/.test(text)
  ) {
    return { leaked: true, kind: 'bearer-token', reason: 'Detected raw Bearer or JWT token.' };
  }

  if (
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text) ||
    /"privateKeyJwk"\s*:/.test(text) ||
    hasPrivateJwkText(text)
  ) {
    return { leaked: true, kind: 'private-key', reason: 'Detected private cryptographic key material.' };
  }

  if (
    /\b(?:seed\s+phrase|recovery\s+phrase|secret\s+phrase|mnemonic(?:\s+phrase)?)\b[\s:="']*(?:[a-z]{3,10}\s+){7,23}[a-z]{3,10}\b/i.test(
      text,
    )
  ) {
    return { leaked: true, kind: 'seed-phrase', reason: 'Detected wallet recovery or mnemonic seed phrase.' };
  }

  if (
    /\b[A-Z0-9_]*(?:PASSWORD|PASSPHRASE)\s*[:=]\s*\S{4,}/i.test(text) ||
    /\b(?:my\s+|wi-?fi\s+|network\s+|account\s+|login\s+|admin\s+|database\s+|db\s+|master\s+|vault\s+)?(?:password|passphrase)\s+(?:is|=)\s+["']?[^\s"',.]{6,}/i.test(
      text,
    )
  ) {
    return { leaked: true, kind: 'password-assignment', reason: 'Detected raw password or passphrase.' };
  }

  return { leaked: false };
}

function decodeBase64Ascii(token: string): string | undefined {
  try {
    const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
    const mod = normalized.length % 4;
    if (mod === 1) return undefined;
    const padded = mod === 0 ? normalized : normalized + '='.repeat(4 - mod);
    const decoded =
      typeof atob === 'function'
        ? atob(padded)
        : typeof Buffer !== 'undefined'
          ? Buffer.from(padded, 'base64').toString('latin1')
          : undefined;
    if (!decoded || decoded.length < 12) return undefined;
    let printable = 0;
    for (let i = 0; i < decoded.length; i++) {
      const code = decoded.charCodeAt(i);
      if ((code >= 0x20 && code <= 0x7e) || code === 0x09 || code === 0x0a || code === 0x0d) printable++;
    }
    return printable / decoded.length >= 0.85 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function decodeHexAscii(token: string): string | undefined {
  if (token.length < 24 || token.length % 2 !== 0) return undefined;
  let out = '';
  let printable = 0;
  for (let i = 0; i < token.length; i += 2) {
    const code = Number.parseInt(token.slice(i, i + 2), 16);
    if (!Number.isFinite(code)) return undefined;
    if ((code >= 0x20 && code <= 0x7e) || code === 0x09 || code === 0x0a || code === 0x0d) printable++;
    out += String.fromCharCode(code);
  }
  return out.length >= 12 && printable / out.length >= 0.85 ? out : undefined;
}

/** Deterministic credential & secret leak guardrail for ambient memory, dreaming, and MCP boundaries.
 * Blocks raw secrets (`API keys`, `passwords`, `private keys`, `seed phrases`, `bearer tokens`)
 * including base64/hex-obfuscated secrets without blocking legitimate personal, financial, or health context. */
export function detectCredentialLeak(text: string): {
  leaked: boolean;
  kind?: CredentialLeakKind;
  reason?: string;
} {
  if (typeof text !== 'string' || !text.trim()) return { leaked: false };
  const direct = detectPlainCredentialLeak(text);
  if (direct.leaked) return direct;

  // Bounded check for base64/base64url- or hex-encoded secret smuggling.
  // Skip non-printable decodes (e.g. benign file paths/slugs) before counting toward the decoded-check budget.
  const b64Matches = text.match(/[A-Za-z0-9+/_-]{24,512}={0,2}/g);
  if (b64Matches) {
    const seenB64 = new Set<string>();
    let scanned = 0;
    let decodedChecks = 0;
    for (const token of b64Matches) {
      if (scanned >= 128 || decodedChecks >= 32) break;
      if (seenB64.has(token)) continue;
      seenB64.add(token);
      scanned++;
      const decoded = decodeBase64Ascii(token);
      if (decoded) {
        decodedChecks++;
        const check = detectPlainCredentialLeak(decoded);
        if (check.leaked) return check;
      }
    }
  }
  const hexMatches = text.match(/\b(?:[0-9a-f]{2}){16,256}\b/gi);
  if (hexMatches) {
    const seenHex = new Set<string>();
    let decodedChecks = 0;
    for (const token of hexMatches) {
      if (decodedChecks >= 32) break;
      if (seenHex.has(token)) continue;
      seenHex.add(token);
      const decoded = decodeHexAscii(token);
      if (decoded) {
        decodedChecks++;
        const check = detectPlainCredentialLeak(decoded);
        if (check.leaked) return check;
      }
    }
  }

  return { leaked: false };
}

const SECRET_FIELD_EXACT_RE = /^(?:pin|pin[_-]?code|passcode)$/i;
const SECRET_FIELD_COMPOUND_RE =
  /(?:api|private|secret|recovery|signing|encryption|master)[_-]?key(?:jwk)?|(?:access|refresh|auth|bearer|session|id)[_-]?token|(?:seed|recovery)[_-]?phrase/i;
const SECRET_FIELD_TOKENS = new Set(['password', 'passphrase', 'passwd', 'secret', 'mnemonic', 'authorization']);
const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSecretFieldSegment(segment: string): boolean {
  if (!segment) return false;
  if (SECRET_FIELD_EXACT_RE.test(segment) || SECRET_FIELD_COMPOUND_RE.test(segment)) return true;
  return segment
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some(token => SECRET_FIELD_TOKENS.has(token));
}

function isPrivateJwkObject(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (!Object.hasOwn(obj, 'kty') || typeof obj.kty !== 'string') return false;
  if (Object.hasOwn(obj, 'd') && obj.d !== undefined) return true;
  if (obj.kty === 'oct' && Object.hasOwn(obj, 'k') && obj.k !== undefined) return true;
  return false;
}

/** Matches authentication-secret field names across all dotted segments without flagging benign words or ID document numbers. */
export function isSecretFieldKey(keyOrPath: string): boolean {
  if (!keyOrPath) return false;
  return keyOrPath.split('.').some(segment => isSecretFieldSegment(segment));
}

export function hasSecretFieldKey(data: unknown, depth = 0): boolean {
  if (depth > 24) return true;
  if (!data || typeof data !== 'object') return false;
  if (isPrivateJwkObject(data)) return true;
  return Object.entries(data).some(([key, child]) => isSecretFieldKey(key) || hasSecretFieldKey(child, depth + 1));
}

function scrubSecretValue(value: unknown, depth: number): unknown {
  if (depth > 12) return undefined;
  if (typeof value === 'string') return detectCredentialLeak(value).leaked ? undefined : value;
  if (Array.isArray(value)) {
    const cleaned: unknown[] = [];
    for (const item of value) {
      const scrubbed = scrubSecretValue(item, depth + 1);
      if (scrubbed !== undefined) cleaned.push(scrubbed);
    }
    return cleaned;
  }
  if (value && typeof value === 'object') {
    if (isPrivateJwkObject(value)) return undefined;
    return scrubSecretFieldsInternal(value as Record<string, unknown>, depth + 1);
  }
  return value;
}

function scrubSecretFieldsInternal(data: Record<string, unknown>, depth: number): Record<string, unknown> {
  if (depth > 12 || isPrivateJwkObject(data)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
    if (isSecretFieldKey(key)) continue;
    const scrubbed = scrubSecretValue(value, depth);
    if (scrubbed !== undefined) out[key] = scrubbed;
  }
  return out;
}

export function scrubSecretFields(data: Record<string, unknown>): Record<string, unknown> {
  return scrubSecretFieldsInternal(data, 0);
}

const REDACTED = '[redacted]';
const REDACT_MAX_DEPTH = 30;
const INLINE_SECRET_TOKEN_RE =
  /\b(?:sk-(?:proj-|or-v1-|or-|ant-)?[\w-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{32,}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g;
const INLINE_BEARER_RE =
  /\bBearer\s+(?:(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,}|[A-Za-z0-9._~+/=-]{16,})/gi;
const INLINE_AUTH_BASIC_RE = /((?:proxy-)?authorization\s*[:=]\s*["']?Basic\s+)(?!\[redacted\])[A-Za-z0-9+/=_-]{4,}/gi;
const INLINE_BASIC_RE = /\b(Basic\s+)(?=[A-Za-z0-9+/=]*[0-9+/=]|(?:[A-Za-z0-9+/=]+[A-Z]){2})[A-Za-z0-9+/=]{8,}/g;
const INLINE_URL_AUTH_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s:@"'<>]+):([^/\s@"'<>]*)@/gi;
const INLINE_URL_QUERY_RE =
  /([?&#](?:token|access_token|refresh_token|id_token|auth_token|session_token|api[_-]?key|apikey|key|code|secret|password|sig|signature)=)(?!\[redacted\](?=$|[&#\s"'<>)}\]]))[^&#\s"'<>)}\]]+/gi;
const INLINE_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const INLINE_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const INLINE_QUOTED_SECRET_RE = /"([A-Za-z0-9_.-]{2,64})"\s*:\s*"(?:\\.|[^"\\])+(?:"|$)/g;
const INLINE_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|SECRET|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|PASSPHRASE))(\s*[:=]\s*)(?!\[redacted\](?=$|[\s"'&;,}\]]))[^\s"'&;,}\]]+/gi;
const INLINE_JWK_KTY_RE = /"kty"\s*:\s*"(?:OKP|EC|RSA|oct)"/;
const INLINE_JWK_RSA_KTY_RE = /"kty"\s*:\s*"RSA"/;
const INLINE_JWK_PRIV_RE = /"([dk])"\s*:\s*"(?:\\.|[^"\\])+(?:"|$)/g;
const INLINE_JWK_RSA_PRIV_RE = /"(p|q|dp|dq|qi)"\s*:\s*"(?:\\.|[^"\\])+(?:"|$)/g;
const SINGULAR_TOKEN_KEY_RE = /^(?:.*[_-])?token$/i;
const CAMEL_TOKEN_KEY_RE = /[a-z0-9]Token$/;

function isRedactedSecretKey(key: string): boolean {
  if (isSecretFieldKey(key)) return true;
  return key.split('.').some(segment => SINGULAR_TOKEN_KEY_RE.test(segment) || CAMEL_TOKEN_KEY_RE.test(segment));
}

function isRedactedJwkField(obj: Record<string, unknown>, key: string): boolean {
  if (typeof obj.kty !== 'string') return false;
  if (key === 'd' || key === 'k') return true;
  return obj.kty === 'RSA' && (key === 'p' || key === 'q' || key === 'dp' || key === 'dq' || key === 'qi');
}

function redactSecretTextInternal(text: string, depth: number, seen: WeakSet<object>): string {
  if (!text) return text;
  const trimmed = text.trim();
  if (depth < REDACT_MAX_DEPTH && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') {
        return JSON.stringify(redactSecretsInternal(parsed, depth + 1, seen));
      }
    } catch {
      /* Not standalone valid JSON; fall through to inline redaction. */
    }
  }
  let next = text
    .replace(INLINE_PEM_RE, REDACTED)
    .replace(INLINE_SECRET_TOKEN_RE, REDACTED)
    .replace(INLINE_BEARER_RE, `Bearer ${REDACTED}`)
    .replace(INLINE_AUTH_BASIC_RE, `$1${REDACTED}`)
    .replace(INLINE_BASIC_RE, `$1${REDACTED}`)
    .replace(INLINE_URL_AUTH_RE, `$1${REDACTED}@`)
    .replace(INLINE_URL_QUERY_RE, `$1${REDACTED}`)
    .replace(INLINE_JWT_RE, REDACTED)
    .replace(INLINE_QUOTED_SECRET_RE, (match, key: string) =>
      isRedactedSecretKey(key) ? `"${key}":"${REDACTED}"` : match,
    )
    .replace(INLINE_ASSIGN_RE, `$1$2${REDACTED}`);
  if (INLINE_JWK_KTY_RE.test(next)) {
    next = next.replace(INLINE_JWK_PRIV_RE, `"$1":"${REDACTED}"`);
    if (INLINE_JWK_RSA_KTY_RE.test(next)) {
      next = next.replace(INLINE_JWK_RSA_PRIV_RE, `"$1":"${REDACTED}"`);
    }
  }
  return detectCredentialLeak(next.replaceAll(REDACTED, 'x ')).leaked ? REDACTED : next;
}

function redactSecretsInternal(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSecretTextInternal(value, depth, seen);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth > REDACT_MAX_DEPTH || typeof value !== 'object' || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => redactSecretsInternal(item, depth + 1, seen));
    }
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(obj)) {
      if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
      if (isRedactedSecretKey(key) || isRedactedJwkField(obj, key)) {
        out[key] = REDACTED;
        continue;
      }
      out[key] = redactSecretsInternal(item, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Redacts inline API keys, Bearer/Basic auth, URL credentials/query secrets, JWTs, PEM keys,
 * JWK private fields, JSON-encoded secret payloads, and `KEY=VALUE` assignments while preserving
 * non-secret surrounding context. Falls back to full-string redaction if `detectCredentialLeak` still matches. */
export function redactSecretText(text: string): string {
  return redactSecretTextInternal(text, 0, new WeakSet<object>());
}

/** Recursively redacts secrets across strings, arrays, and plain objects with circular-reference
 * and depth guards, matching secret field names (`isSecretFieldKey` + singular `*token`/`*Token`),
 * private JWK fields, and inline text secrets via `redactSecretText`. */
export function redactSecrets<T>(value: T): T {
  return redactSecretsInternal(value, 0, new WeakSet<object>()) as T;
}
