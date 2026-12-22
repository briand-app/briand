import { createHmac, timingSafeEqual } from 'node:crypto';

/** Constant-time UTF-8 string comparison for MAC verification. */
export function safeMacEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/** Computes a base64url HMAC-SHA256 tag, optionally truncated to `bytes` (default full 32 bytes). */
export function hmacBase64Url(secret: string, message: string, bytes?: number): string {
  const digest = createHmac('sha256', secret).update(message, 'utf8').digest();
  return (bytes !== undefined ? digest.subarray(0, bytes) : digest).toString('base64url');
}

export function encodeSignedHandle(prefix: string, payload: unknown, sign: (encoded: string) => string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${prefix}${encoded}.${sign(encoded)}`;
}

/** Splits `<prefix><encoded>.<mac>`, rejecting empty, oversized, or multi-dot handles. */
export function splitSignedHandle(
  raw: unknown,
  options: { prefix?: string; maxLength: number; trim?: boolean },
): { encoded: string; mac: string } | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = options.trim === false ? raw : raw.trim();
  const prefix = options.prefix ?? '';
  if (!value || value.length > options.maxLength || (prefix && !value.startsWith(prefix))) return undefined;
  const body = prefix ? value.slice(prefix.length) : value;
  const dot = body.indexOf('.');
  if (dot <= 0 || dot === body.length - 1 || body.indexOf('.', dot + 1) !== -1) return undefined;
  return { encoded: body.slice(0, dot), mac: body.slice(dot + 1) };
}

export function decodeBase64UrlJson(encoded: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
