import { JobExecutionError } from '../background-job-runner.js';

const normalizeEvidenceText = (value: string) =>
  value
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/^[\s"'.,;:!?()[\]]+|[\s"'.,;:!?()[\]]+$/g, '');

export function isExcerptSupported(source: string, excerpt: string): boolean {
  const cleanSource = normalizeEvidenceText(source);
  const cleanExcerpt = normalizeEvidenceText(excerpt);
  if (!cleanSource || !cleanExcerpt) return false;
  if (cleanSource.includes(cleanExcerpt)) return true;
  if (/\.{3,}|…/.test(excerpt)) {
    const parts = excerpt
      .split(/\.{3,}|…/)
      .map(normalizeEvidenceText)
      .filter(part => part.length >= 4);
    if (parts.length >= 2) {
      let cursor = 0;
      return parts.every(part => {
        const index = cleanSource.indexOf(part, cursor);
        if (index < 0) return false;
        cursor = index + part.length;
        return true;
      });
    }
  }
  return false;
}

/** Reads the JSON a model was asked for. Two slips are forgiven because they lose nothing:
 * words after the value, and brackets left open at the very end (a dropped final brace). */
export function parseGeneratedJson(text: string): unknown {
  const clean = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(clean);
  } catch {
    /* Try the two repairs below. */
  }
  const closers: string[] = [];
  let inString = false,
    escaped = false,
    complete = -1;
  for (let i = 0; i < clean.length && complete < 0; i++) {
    const char = clean[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') closers.push(char === '{' ? '}' : ']');
    else if (char === '}' || char === ']') {
      if (closers.pop() !== char) break;
      if (!closers.length) complete = i;
    }
  }
  try {
    if (complete >= 0) return JSON.parse(clean.slice(0, complete + 1));
    if (!inString && closers.length && /^[{[]/.test(clean)) return JSON.parse(clean + closers.reverse().join(''));
  } catch {
    /* Not recoverable. */
  }
  throw new JobExecutionError('INVALID_GENERATION', 'The model returned an invalid structured response.');
}
