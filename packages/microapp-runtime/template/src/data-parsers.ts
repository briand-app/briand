export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < Math.min(text.length, 262144); i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      row.push(field);
      field = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some(value => value.trim())) rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  const headers = (rows.shift() ?? []).map(value => value.trim().replace(/^\uFEFF/, ''));
  return rows.slice(0, 5000).map(values =>
    Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])),
  );
}

export function parseRss(
  text: string,
): Array<{ title: string; url: string; summary: string; publishedAt: string }> {
  const decode = (value: string) =>
    value
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
  const items = [...text.slice(0, 262144).matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi)].slice(
    0,
    100,
  );
  return items.map(([, body]) => {
    const field = (name: string) =>
      decode(body.match(new RegExp('<(?:' + name + ')\\b[^>]*>([\\s\\S]*?)<\\/(?:' + name + ')>', 'i'))?.[1] ?? '');
    return {
      title: field('title').slice(0, 500),
      url:
        field('link') ||
        body.match(/<link[^>]+href=["']([^"']+)/i)?.[1]?.replace(/&amp;/g, '&') ||
        '',
      summary: field('description|summary').slice(0, 1000),
      publishedAt: field('pubDate|published|updated'),
    };
  });
}
