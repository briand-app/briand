export function extractUrlShareParams(
  searchParams: URLSearchParams,
): { title?: string; text?: string; url?: string } | null {
  const title = searchParams.get('share_title')?.trim() || searchParams.get('title')?.trim() || undefined;
  const text = searchParams.get('share_text')?.trim() || undefined;
  const url = searchParams.get('share_url')?.trim() || undefined;
  if (!title && !text && !url) return null;
  return {
    ...(title ? { title: title.slice(0, 300) } : {}),
    ...(text ? { text: text.slice(0, 12_000) } : {}),
    ...(url && /^https?:\/\//i.test(url) ? { url: url.slice(0, 2_000) } : {}),
  };
}

export function formatSharedDraftText(share: { title?: string; text?: string; url?: string }): string {
  const parts: string[] = [];
  if (share.title) parts.push(share.title);
  if (share.text && share.text !== share.title) parts.push(share.text);
  if (share.url && (!share.text || !share.text.includes(share.url))) parts.push(share.url);
  return parts.join('\n').trim();
}
