import { isIP } from 'node:net';

/**
 * Outbound-request guard: refuses private, loopback, link-local and metadata
 * addresses so user-supplied URLs cannot reach internal services (SSRF).
 */

export interface DnsResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupAllFn = (hostname: string) => Promise<readonly DnsResolvedAddress[]>;

function parseIpv6Groups(rawIp: string): number[] | null {
  if (rawIp.includes('%')) return null; // Zone-indexed link-local
  let working = rawIp.toLowerCase();

  // Convert trailing IPv4 dotted quad (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1) into 2 hex groups
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const ipv4Part = working.slice(lastColon + 1);
    if (isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    const prefix = working.slice(0, lastColon);
    working = prefix.endsWith(':') ? `${prefix}${hi}:${lo}` : `${prefix}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (s: string): number[] | null => {
    if (!s) return [];
    const tokens = s.split(':');
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      nums.push(parseInt(tok, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]);
    const right = parseSide(doubleColonParts[1]);
    if (!left || !right || left.length + right.length >= 8) return null;
    const zeroFill = new Array<number>(8 - left.length - right.length).fill(0);
    return [...left, ...zeroFill, ...right];
  }

  const full = parseSide(working);
  return full && full.length === 8 ? full : null;
}

/**
 * Blocks all private, loopback, link-local, CGNAT, cloud metadata, multicast,
 * reserved, and IPv4-mapped/NAT64/6to4/ULA IPv6 addresses to prevent SSRF and
 * DNS-rebinding attacks from `http-webhook` custom capabilities.
 */
export function isBlockedEgressIp(ip: string, allowLoopbackForTests = false): boolean {
  if (typeof ip !== 'string') {
    return true;
  }
  const raw = ip.trim();
  if (!raw || raw.includes('%')) {
    return true;
  }
  const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const family = isIP(unbracketed);
  if (family === 4) {
    const [a, b, c, d] = unbracketed.split('.').map(Number);
    if (allowLoopbackForTests && a === 127 && b === 0 && c === 0 && d === 1) {
      return false;
    }
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && (b & 0xc0) === 64) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 & 192.0.2.0/24
    if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
    if (a >= 224) return true; // 224.0.0.0/4 multicast & reserved
    return false;
  }

  if (family === 6) {
    const g = parseIpv6Groups(unbracketed);
    if (!g) return true;
    const allZeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // Unspecified ::, loopback ::1, and IPv4-compatible ::/96
    if (allZeroPrefix5 && g[5] === 0) return true;
    // IPv4-mapped ::ffff:0:0/96
    if (allZeroPrefix5 && g[5] === 0xffff) return true;
    // IPv4-translated ::ffff:0:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
    // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
    // 6to4 2002::/16
    if (g[0] === 0x2002) return true;
    // Teredo 2001:0000::/32, Benchmarking 2001:2::/48, & Documentation 2001:db8::/32
    if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8 || (g[1] === 0x0002 && g[2] === 0x0000))) return true;
    // Unique Local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // Link-Local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }

  return true;
}
