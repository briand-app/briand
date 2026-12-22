import { createHash } from 'node:crypto';

const FALLBACK_ACCENTS = ['#2f4bf0', '#1f6f54', '#c2553a', '#0f766e', '#7c3aed', '#b45309', '#334155', '#be185d'];
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeHex(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!HEX_COLOR.test(trimmed)) return undefined;
  return trimmed.length === 4
    ? `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toLowerCase()
    : trimmed.toLowerCase();
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function shadeHex(hex, factor) {
  return (
    '#' +
    hexToRgb(hex)
      .map(v =>
        Math.max(0, Math.min(255, Math.round(v * factor)))
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function extractCssVar(cssText, names) {
  for (const name of names) {
    const match = new RegExp(`(?<![\\w-])--${name}\\s*:\\s*(#[0-9a-fA-F]{3,6})(?![0-9a-fA-F])`).exec(cssText);
    const hex = normalizeHex(match?.[1]);
    if (hex) return hex;
  }
  return undefined;
}

function extractPalette(cssText, seed) {
  // Strip CSS comments without touching strings like content: "/* keep".
  const stripped = String(cssText || '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\//g, m =>
    m.startsWith('/*') ? '' : m,
  );
  const darkBlocks = [];
  const lightCss = stripped.replace(
    /(?:@media\s+(?!not\b)[^{]*prefers-color-scheme\s*:\s*dark[^{]*\{(?:[^{}]|\{[^{}]*\})*\}|[^{};]*data-theme\s*=\s*(?:["']dark["']|dark\b)[^{};]*\{[^{}]*\})/gi,
    block => {
      if (/:not\s*\([^)]*data-theme\s*=\s*(?:["']dark["']|dark\b)/i.test(block.split('{')[0])) return block;
      darkBlocks.push(block);
      return '';
    },
  );
  const darkCss = darkBlocks.join('\n');
  const rootBody = src =>
    [...src.matchAll(/(?:^|[{};])\s*(?::root|html|body)(?:\[[^\]]*\]|:not\([^)]*\))*\s*\{([^{}]*)\}/gi)]
      .map(m => m[1])
      .join('\n');
  const pick = (src, names) => extractCssVar(rootBody(src), names) ?? extractCssVar(src, names);
  const hash = createHash('sha256')
    .update(String(seed || 'personal-app'))
    .digest();
  const fallbackAccent = FALLBACK_ACCENTS[hash[0] % FALLBACK_ACCENTS.length];
  let accent = pick(lightCss, ['accent', 'primary', 'brand', 'accent-primary']) ?? fallbackAccent;
  const lum = relativeLuminance(accent);
  if (lum > 0.85 || lum < 0.015) accent = fallbackAccent;
  return {
    accent,
    accentDark: shadeHex(accent, 0.76),
    ink: relativeLuminance(accent) > 0.3 ? '#111827' : '#ffffff',
    lightBg: pick(lightCss, ['bg', 'background', 'ground', 'surface']) ?? '#f5f6f8',
    darkBg: pick(darkCss, ['bg', 'background', 'ground', 'surface']) ?? '#111318',
  };
}

function appInitials(name) {
  const words = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .toUpperCase()
    .match(/[A-Z0-9]+/g);
  if (!words?.length) return 'B';
  return words.length >= 2 ? (words[0][0] + words[1][0]).slice(0, 2) : words[0][0];
}

export function generateAppBranding({ manifest, css }) {
  const name =
    typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim().slice(0, 80) : 'Personal app';
  const initials = appInitials(name);
  const palette = extractPalette(css, manifest?.appId || name);
  const fontSize = initials.length > 1 ? 210 : 250;
  const tracking = initials.length > 1 ? ' letter-spacing="-6"' : '';
  const iconSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512"><defs>` +
    `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${escapeHtml(palette.accent)}"/><stop offset="100%" stop-color="${escapeHtml(palette.accentDark)}"/></linearGradient>` +
    `</defs><rect width="512" height="512" rx="112" fill="url(#bg)"/>` +
    `<rect x="14" y="14" width="484" height="484" rx="98" fill="none" stroke="#ffffff" stroke-opacity="0.18" stroke-width="6"/>` +
    `<text x="256" y="256" dy="0.35em" text-anchor="middle" fill="${escapeHtml(palette.ink)}" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif" font-size="${fontSize}" font-weight="700"${tracking}>${escapeHtml(initials)}</text></svg>`;
  return { name, palette, iconSvg };
}
