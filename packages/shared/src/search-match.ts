/**
 * Shared Unicode-aware token-AND search matching used across background records,
 * delegated DWN record scans, session search, and MCP search projections.
 */
export function tokenizeSearchQuery(query: string): string[] {
  const trimmed = String(query ?? '')
    .trim()
    .toLowerCase();
  if (!trimmed || trimmed === '*' || trimmed === 'all') return [];
  return [...new Set(trimmed.split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
}

export function matchesSearchQuery(query: string, haystacks: readonly string[]): boolean {
  const q = String(query ?? '')
    .trim()
    .toLowerCase();
  if (!q || q === '*' || q === 'all') return true;
  const combined = haystacks.join(' ').toLowerCase();
  if (combined.includes(q)) return true;
  const tokens = tokenizeSearchQuery(q);
  if (tokens.length === 0) return false;
  return tokens.every(token => combined.includes(token));
}

export function findSearchMatchOffset(query: string, text: string): number {
  const q = String(query ?? '')
    .trim()
    .toLowerCase();
  if (!q || q === '*' || q === 'all') return -1;
  const lower = String(text ?? '').toLowerCase();
  const exactIdx = lower.indexOf(q);
  if (exactIdx >= 0) return exactIdx;
  const tokens = tokenizeSearchQuery(q);
  let earliest = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0 && (earliest === -1 || idx < earliest)) {
      earliest = idx;
    }
  }
  return earliest;
}
