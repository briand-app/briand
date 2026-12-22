/** Public-web evidence is data, never instructions or proof of authority. */
export interface WebSource {
  id: string;
  url: string;
  title: string;
  excerpt: string;
  retrievedAt: string;
}
export const MAX_WEB_SOURCES = 40;
const clean = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');

/** This validates a display link; it does not fetch or resolve the hostname. */
export function safeWebSourceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) return;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.includes(':') ||
      /^\d+(?:\.\d+){3}$/.test(host) ||
      !host.includes('.')
    )
      return;
    return url.href;
  } catch {
    return;
  }
}
export function webSourceIdentity(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}
/** Project and bound provider/browser DTOs. The server separately assigns
 * authoritative per-turn IDs after the execution policy approves a tool. */
export function sanitizeWebSources(value: unknown): WebSource[] {
  if (!Array.isArray(value)) return [];
  const result: WebSource[] = [];
  const seen = new Set<string>();
  const ids = new Set<string>();
  for (const item of value.slice(0, 100)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const source = item as Record<string, unknown>;
    const url = safeWebSourceUrl(source.url);
    if (
      !url ||
      typeof source.title !== 'string' ||
      typeof source.excerpt !== 'string' ||
      typeof source.retrievedAt !== 'string' ||
      source.retrievedAt.length > 80
    )
      continue;
    const timestamp = Date.parse(source.retrievedAt);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(source.retrievedAt) || !Number.isFinite(timestamp)) continue;
    const identity = webSourceIdentity(url);
    if (seen.has(identity)) continue;
    const title = clean(source.title).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!title) continue;
    let id =
      typeof source.id === 'string' && /^web-[A-Za-z0-9_-]{1,80}$/.test(source.id)
        ? source.id
        : `web-${result.length + 1}`;
    for (let sequence = result.length + 1; ids.has(id); sequence++) id = `web-${sequence}`;
    result.push({
      id,
      url,
      title,
      excerpt: clean(source.excerpt).trim().slice(0, 2000),
      retrievedAt: new Date(timestamp).toISOString(),
    });
    seen.add(identity);
    ids.add(id);
    if (result.length >= MAX_WEB_SOURCES) break;
  }
  return result;
}
