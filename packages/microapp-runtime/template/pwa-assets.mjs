import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const FALLBACK_ACCENTS = [
  '#2f4bf0',
  '#1f6f54',
  '#c2553a',
  '#0f766e',
  '#7c3aed',
  '#b45309',
  '#334155',
  '#be185d',
];

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

// Clean 5x7 uppercase bitmap glyphs for deterministic, dependency-free PNG app icons.
const FONT_5X7 = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeHex(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!HEX_COLOR.test(trimmed)) return undefined;
  if (trimmed.length === 4) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return trimmed.toLowerCase();
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r, g, b) {
  const clamp = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function shadeHex(hex, factor) {
  const [r, g, b] = hexToRgb(hex);
  return rgbToHex(r * factor, g * factor, b * factor);
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastInk(bgHex) {
  return relativeLuminance(bgHex) > 0.42 ? '#111827' : '#ffffff';
}

function extractCssVar(cssText, names) {
  if (!cssText) return undefined;
  for (const name of names) {
    const match = new RegExp(`--${name}\\s*:\\s*(#[0-9a-fA-F]{3,6})\\b`).exec(cssText);
    const hex = normalizeHex(match?.[1]);
    if (hex) return hex;
  }
  return undefined;
}

export function extractAppPalette(cssText, seed) {
  const darkBlockMatch = /(?:prefers-color-scheme\s*:\s*dark|data-theme\s*=\s*["']dark["'])[\s\S]*?\{([\s\S]*?)\}/i.exec(cssText || '');
  const darkCss = darkBlockMatch?.[1] ?? '';
  const lightCss = darkBlockMatch ? (cssText || '').slice(0, darkBlockMatch.index) : (cssText || '');

  const hash = createHash('sha256').update(String(seed || 'personal-app')).digest();
  const fallbackAccent = FALLBACK_ACCENTS[hash[0] % FALLBACK_ACCENTS.length];
  let accent = extractCssVar(lightCss, ['accent', 'primary', 'brand', 'accent-primary']) ?? fallbackAccent;
  // Avoid near-white or near-black accents as home-screen icon backgrounds.
  const accentLum = relativeLuminance(accent);
  if (accentLum > 0.85 || accentLum < 0.015) accent = fallbackAccent;

  const lightBg = extractCssVar(lightCss, ['bg', 'background', 'ground', 'surface']) ?? '#f5f6f8';
  const darkBg = extractCssVar(darkCss, ['bg', 'background', 'ground', 'surface']) ?? '#111318';

  return {
    accent,
    accentDark: shadeHex(accent, 0.76),
    ink: contrastInk(accent),
    lightBg,
    darkBg,
  };
}

export function appShortName(name) {
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'Personal app';
  if (clean.length <= 12) return clean;
  const words = clean.split(' ');
  let out = words[0];
  for (let i = 1; i < words.length; i++) {
    if ((out + ' ' + words[i]).length <= 12) out += ' ' + words[i];
    else break;
  }
  return out.length <= 12 ? out : out.slice(0, 12).trim();
}

export function appInitials(name) {
  const words = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .match(/[A-Z0-9]+/g);
  if (!words || !words.length) return 'B';
  if (words.length >= 2) return (words[0][0] + words[1][0]).slice(0, 2);
  return words[0][0];
}

export function buildSvgIcon({ initials, accent, accentDark, ink }) {
  const safeInitials = escapeHtml(initials);
  const fontSize = initials.length > 1 ? 210 : 250;
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">',
    '<defs>',
    `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${accent}"/><stop offset="100%" stop-color="${accentDark}"/></linearGradient>`,
    '</defs>',
    '<rect width="512" height="512" rx="112" fill="url(#bg)"/>',
    '<rect x="14" y="14" width="484" height="484" rx="98" fill="none" stroke="#ffffff" stroke-opacity="0.18" stroke-width="6"/>',
    `<text x="256" y="256" dy="0.35em" text-anchor="middle" fill="${ink}" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif" font-size="${fontSize}" font-weight="700" letter-spacing="-6">${safeInitials}</text>`,
    '</svg>',
  ].join('');
}

export function buildPngIcon({ size, initials, accent, accentDark, ink }) {
  const [r1, g1, b1] = hexToRgb(accent);
  const [r2, g2, b2] = hexToRgb(accentDark);
  const [ir, ig, ib] = hexToRgb(ink);

  const glyphs = [...initials].map(ch => FONT_5X7[ch] ?? FONT_5X7.B);
  const colsPerGlyph = 5;
  const rows = 7;
  const gapCols = 1;
  const totalCols = glyphs.length * colsPerGlyph + (glyphs.length - 1) * gapCols;
  // Keep monogram comfortably within the maskable safe circle (inner ~56% width/height).
  const cell = Math.max(4, Math.floor((size * 0.5) / Math.max(totalCols, rows)));
  const gridW = totalCols * cell;
  const gridH = rows * cell;
  const ox = Math.floor((size - gridW) / 2);
  const oy = Math.floor((size - gridH) / 2);
  const corner = Math.max(1, Math.floor(cell * 0.22));

  // Build RGBA scanlines with filter byte 0 per row.
  const stride = 1 + size * 4;
  const raw = Buffer.alloc(stride * size);
  const denom = Math.max(1, (size - 1) * 2);

  for (let y = 0; y < size; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    for (let x = 0; x < size; x++) {
      // Smooth diagonal gradient + soft top-left sheen (full-bleed for iOS & Android maskable icons).
      const t = (x + y) / denom;
      const dx = (x - size * 0.28) / size;
      const dy = (y - size * 0.22) / size;
      const sheen = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) * 1.45) * 18;
      let r = r1 + (r2 - r1) * t + sheen;
      let g = g1 + (g2 - g1) * t + sheen;
      let b = b1 + (b2 - b1) * t + sheen;

      // Subtle inner frame highlight.
      const inset = Math.round(size * 0.055);
      const border = Math.max(1, Math.round(size * 0.01));
      if (
        (x >= inset && x < size - inset && y >= inset && y < size - inset) &&
        (x < inset + border || x >= size - inset - border || y < inset + border || y >= size - inset - border)
      ) {
        r += (255 - r) * 0.14;
        g += (255 - g) * 0.14;
        b += (255 - b) * 0.14;
      }

      // Crisp centered geometric bitmap monogram.
      const gx = x - ox;
      const gy = y - oy;
      if (gx >= 0 && gx < gridW && gy >= 0 && gy < gridH) {
        const col = Math.floor(gx / cell);
        const row = Math.floor(gy / cell);
        const lx = gx - col * cell;
        const ly = gy - row * cell;
        const unit = colsPerGlyph + gapCols;
        const glyphIdx = Math.floor(col / unit);
        const glyphCol = col % unit;
        if (glyphCol < colsPerGlyph && glyphs[glyphIdx]?.[row]?.[glyphCol] === '1') {
          // Softly round exposed outer pixel corners so glyphs look modern instead of jagged.
          const filled = (dr, dc) => {
            const nr = row + dr;
            const nc = glyphCol + dc;
            return nr >= 0 && nr < rows && nc >= 0 && nc < colsPerGlyph && glyphs[glyphIdx][nr][nc] === '1';
          };
          const roundCut =
            (lx < corner && ly < corner && !filled(-1, 0) && !filled(0, -1)) ||
            (lx >= cell - corner && ly < corner && !filled(-1, 0) && !filled(0, 1)) ||
            (lx < corner && ly >= cell - corner && !filled(1, 0) && !filled(0, -1)) ||
            (lx >= cell - corner && ly >= cell - corner && !filled(1, 0) && !filled(0, 1));
          if (!roundCut) {
            r = ir;
            g = ig;
            b = ib;
          }
        }
      }

      const px = rowOffset + 1 + x * 4;
      raw[px] = Math.max(0, Math.min(255, Math.round(r)));
      raw[px + 1] = Math.max(0, Math.min(255, Math.round(g)));
      raw[px + 2] = Math.max(0, Math.min(255, Math.round(b)));
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function generatePwaAssets({ manifest, css }) {
  const name = typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim().slice(0, 80) : 'Personal app';
  const description = typeof manifest?.description === 'string' && manifest.description.trim()
    ? manifest.description.trim().slice(0, 300)
    : 'A personal Enbox app built with Briand.';
  const shortName = appShortName(name);
  const initials = appInitials(name);
  const palette = extractAppPalette(css, manifest?.appId || name);

  const webManifest = JSON.stringify(
    {
      name,
      short_name: shortName,
      description,
      start_url: './',
      scope: './',
      display: 'standalone',
      background_color: palette.lightBg,
      theme_color: palette.accent,
      icons: [
        { src: './icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        { src: './icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
        { src: './icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
    },
    null,
    2,
  );

  return {
    name,
    shortName,
    description,
    palette,
    webManifest,
    iconSvg: buildSvgIcon({ initials, accent: palette.accent, accentDark: palette.accentDark, ink: palette.ink }),
    icon192Png: buildPngIcon({ size: 192, initials, accent: palette.accent, accentDark: palette.accentDark, ink: palette.ink }),
    icon512Png: buildPngIcon({ size: 512, initials, accent: palette.accent, accentDark: palette.accentDark, ink: palette.ink }),
  };
}
