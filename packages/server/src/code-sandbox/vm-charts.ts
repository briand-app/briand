import { escapeHtml } from '@briand/microapp-runtime/app-branding';

/**
 * In-VM chart helper source injected into the isolated VM context.
 * Reuses the standalone `escapeHtml` helper source so XML/SVG text escaping stays single-sourced.
 */
export const SANDBOX_VM_CHARTS_SCRIPT =
  String.raw`
  const PALETTE = ['#2c4f7c', '#d49a2a', '#d86452', '#2f7a57', '#6d597a', '#3a7d8c', '#8b5e34', '#4a6fa5'];
  const FONT_FAMILY = 'DejaVu Sans, Arial, Helvetica, sans-serif';
  const escXml = (` +
  escapeHtml.toString() +
  String.raw`);

  function fmtNum(val, prefix = '', suffix = '') {
    const n = Number(val);
    if (!Number.isFinite(n)) return '0';
    const abs = Math.abs(n);
    let text;
    if (abs >= 1_000_000) text = (n / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '') + 'M';
    else if (abs >= 10_000) text = (n / 1_000).toFixed(1).replace(/\.0$/, '') + 'k';
    else if (Number.isInteger(n)) text = n.toLocaleString('en-US');
    else text = Number(n.toFixed(2)).toLocaleString('en-US');
    return prefix + text + suffix;
  }

  function normalizeSeries(opts) {
    const labels = Array.isArray(opts?.labels) ? opts.labels.map(String) : [];
    if (Array.isArray(opts?.series) && opts.series.length) {
      return {
        labels,
        series: opts.series.map((s, idx) => ({
          name: String(s?.name ?? ('Series ' + (idx + 1))),
          values: Array.isArray(s?.values) ? s.values.map(v => (Number.isFinite(Number(v)) ? Number(v) : 0)) : [],
          color: PALETTE[idx % PALETTE.length],
        })),
      };
    }
    return {
      labels,
      series: [{
        name: String(opts?.seriesName ?? 'Value'),
        values: Array.isArray(opts?.values) ? opts.values.map(v => (Number.isFinite(Number(v)) ? Number(v) : 0)) : [],
        color: PALETTE[0],
      }],
    };
  }

  function niceBounds(values) {
    const minVal = Math.min(0, ...values);
    const maxVal = Math.max(0, ...values);
    const span = maxVal - minVal || 1;
    const paddedMax = maxVal > 0 ? maxVal + span * 0.08 : 0;
    const paddedMin = minVal < 0 ? minVal - span * 0.08 : 0;
    return { min: paddedMin, max: paddedMax === paddedMin ? paddedMin + 1 : paddedMax };
  }

  function headerSvg(width, title, subtitle) {
    let out = '<rect x="0" y="0" width="' + width + '" height="100%" fill="#fbf8f2"/>';
    if (title) {
      out += '<text x="36" y="38" font-family="' + FONT_FAMILY + '" font-size="20" font-weight="700" fill="#17182b">' + escXml(title.slice(0, 90)) + '</text>';
    }
    if (subtitle) {
      out += '<text x="36" y="' + (title ? 60 : 38) + '" font-family="' + FONT_FAMILY + '" font-size="13" fill="#52556b">' + escXml(subtitle.slice(0, 110)) + '</text>';
    }
    return out;
  }

  const chartsApi = {
    bar(opts = {}) {
      const width = Math.max(480, Math.min(1200, Math.floor(Number(opts.width) || 800)));
      const { labels, series } = normalizeSeries(opts);
      const height = Math.max(360, Math.min(1200, Math.floor(Number(opts.height) || (opts.horizontal ? Math.max(420, labels.length * 42 + 120) : 480))));
      const prefix = typeof opts.valuePrefix === 'string' ? opts.valuePrefix : '';
      const suffix = typeof opts.valueSuffix === 'string' ? opts.valueSuffix : '';
      const hasLegend = series.length > 1;
      const top = (opts.title ? 48 : 18) + (opts.subtitle ? 24 : 0) + (hasLegend ? 28 : 12);
      const bottom = opts.horizontal ? 44 : 68;
      const left = opts.horizontal ? 150 : 78;
      const right = 34;
      const plotW = Math.max(120, width - left - right);
      const plotH = Math.max(120, height - top - bottom);
      const allVals = series.flatMap(s => s.values);
      const { min, max } = niceBounds(allVals);
      const parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">',
        headerSvg(width, opts.title, opts.subtitle),
      ];
      if (hasLegend) {
        let lx = 36;
        const ly = (opts.title ? 46 : 24) + (opts.subtitle ? 22 : 0);
        for (const s of series) {
          parts.push('<rect x="' + lx + '" y="' + (ly - 9) + '" width="11" height="11" rx="2" fill="' + s.color + '"/>');
          parts.push('<text x="' + (lx + 16) + '" y="' + ly + '" font-family="' + FONT_FAMILY + '" font-size="12" fill="#17182b">' + escXml(s.name.slice(0, 28)) + '</text>');
          lx += Math.min(160, s.name.length * 7.5 + 34);
        }
      }
      const ticks = 4;
      if (opts.horizontal) {
        const zeroX = left + ((0 - min) / (max - min)) * plotW;
        for (let t = 0; t <= ticks; t++) {
          const val = min + (t / ticks) * (max - min);
          const x = left + (t / ticks) * plotW;
          parts.push('<line x1="' + x.toFixed(1) + '" y1="' + top + '" x2="' + x.toFixed(1) + '" y2="' + (top + plotH) + '" stroke="#e6dfd1" stroke-width="1"/>');
          parts.push('<text x="' + x.toFixed(1) + '" y="' + (top + plotH + 20) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="11" fill="#52556b">' + escXml(fmtNum(val, prefix, suffix)) + '</text>');
        }
        const groupH = plotH / Math.max(1, labels.length);
        const barH = Math.max(8, Math.min(30, (groupH * 0.72) / series.length));
        for (let i = 0; i < labels.length; i++) {
          const cy = top + i * groupH + groupH / 2;
          parts.push('<text x="' + (left - 10) + '" y="' + (cy + 4).toFixed(1) + '" text-anchor="end" font-family="' + FONT_FAMILY + '" font-size="12" fill="#17182b">' + escXml(labels[i].slice(0, 22)) + '</text>');
          for (let si = 0; si < series.length; si++) {
            const val = series[si].values[i] ?? 0;
            const xVal = left + ((val - min) / (max - min)) * plotW;
            const bx = Math.min(zeroX, xVal);
            const bw = Math.max(1, Math.abs(xVal - zeroX));
            const by = top + i * groupH + (groupH - barH * series.length) / 2 + si * barH;
            const color = series.length === 1 ? PALETTE[i % PALETTE.length] : series[si].color;
            parts.push('<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (barH - 2).toFixed(1) + '" rx="3" fill="' + color + '"/>');
          }
        }
      } else {
        const zeroY = top + plotH - ((0 - min) / (max - min)) * plotH;
        for (let t = 0; t <= ticks; t++) {
          const val = min + (t / ticks) * (max - min);
          const y = top + plotH - (t / ticks) * plotH;
          parts.push('<line x1="' + left + '" y1="' + y.toFixed(1) + '" x2="' + (left + plotW) + '" y2="' + y.toFixed(1) + '" stroke="' + (Math.abs(val) < 1e-9 ? '#b8af9e' : '#e6dfd1') + '" stroke-width="1"/>');
          parts.push('<text x="' + (left - 10) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-family="' + FONT_FAMILY + '" font-size="11" fill="#52556b">' + escXml(fmtNum(val, prefix, suffix)) + '</text>');
        }
        const groupW = plotW / Math.max(1, labels.length);
        const barW = Math.max(8, Math.min(54, (groupW * 0.68) / series.length));
        const maxLabels = Math.max(2, Math.floor(plotW / 70));
        const step = Math.max(1, Math.ceil(labels.length / maxLabels));
        for (let i = 0; i < labels.length; i++) {
          const gx = left + i * groupW;
          for (let si = 0; si < series.length; si++) {
            const val = series[si].values[i] ?? 0;
            const yVal = top + plotH - ((val - min) / (max - min)) * plotH;
            const by = Math.min(zeroY, yVal);
            const bh = Math.max(1, Math.abs(zeroY - yVal));
            const bx = gx + (groupW - barW * series.length) / 2 + si * barW;
            const color = series.length === 1 ? PALETTE[0] : series[si].color;
            parts.push('<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + Math.max(2, barW - 2).toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="3" fill="' + color + '"/>');
            if (series.length === 1 && labels.length <= 10) {
              parts.push('<text x="' + (bx + (barW - 2) / 2).toFixed(1) + '" y="' + (by - 6).toFixed(1) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="11" font-weight="600" fill="#17182b">' + escXml(fmtNum(val, prefix, suffix)) + '</text>');
            }
          }
          if (i % step === 0) {
            parts.push('<text x="' + (gx + groupW / 2).toFixed(1) + '" y="' + (top + plotH + 22) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="11" fill="#17182b">' + escXml(labels[i].slice(0, 14)) + '</text>');
          }
        }
      }
      parts.push('</svg>');
      return parts.join('\n');
    },

    line(opts = {}) {
      const width = Math.max(480, Math.min(1200, Math.floor(Number(opts.width) || 800)));
      const height = Math.max(360, Math.min(1000, Math.floor(Number(opts.height) || 480)));
      const { labels, series } = normalizeSeries(opts);
      const prefix = typeof opts.valuePrefix === 'string' ? opts.valuePrefix : '';
      const suffix = typeof opts.valueSuffix === 'string' ? opts.valueSuffix : '';
      const hasLegend = series.length > 1;
      const top = (opts.title ? 48 : 18) + (opts.subtitle ? 24 : 0) + (hasLegend ? 28 : 12);
      const bottom = 64, left = 78, right = 34;
      const plotW = Math.max(120, width - left - right);
      const plotH = Math.max(120, height - top - bottom);
      const allVals = series.flatMap(s => s.values);
      const minRaw = allVals.length ? Math.min(...allVals) : 0;
      const maxRaw = allVals.length ? Math.max(...allVals) : 1;
      const span = maxRaw - minRaw || Math.abs(maxRaw) * 0.1 || 1;
      const min = minRaw >= 0 && minRaw < maxRaw * 0.25 ? 0 : minRaw - span * 0.1;
      const max = maxRaw + span * 0.1;
      const parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">',
        headerSvg(width, opts.title, opts.subtitle),
      ];
      if (hasLegend) {
        let lx = 36;
        const ly = (opts.title ? 46 : 24) + (opts.subtitle ? 22 : 0);
        for (const s of series) {
          parts.push('<circle cx="' + (lx + 5) + '" cy="' + (ly - 4) + '" r="4.5" fill="' + s.color + '"/>');
          parts.push('<text x="' + (lx + 15) + '" y="' + ly + '" font-family="' + FONT_FAMILY + '" font-size="12" fill="#17182b">' + escXml(s.name.slice(0, 28)) + '</text>');
          lx += Math.min(160, s.name.length * 7.5 + 34);
        }
      }
      const ticks = 4;
      for (let t = 0; t <= ticks; t++) {
        const val = min + (t / ticks) * (max - min);
        const y = top + plotH - (t / ticks) * plotH;
        parts.push('<line x1="' + left + '" y1="' + y.toFixed(1) + '" x2="' + (left + plotW) + '" y2="' + y.toFixed(1) + '" stroke="#e6dfd1" stroke-width="1"/>');
        parts.push('<text x="' + (left - 10) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-family="' + FONT_FAMILY + '" font-size="11" fill="#52556b">' + escXml(fmtNum(val, prefix, suffix)) + '</text>');
      }
      const n = Math.max(1, labels.length);
      const xAt = i => n === 1 ? left + plotW / 2 : left + (i / (n - 1)) * plotW;
      const yAt = v => top + plotH - ((v - min) / (max - min)) * plotH;
      const step = Math.max(1, Math.ceil(labels.length / Math.max(2, Math.floor(plotW / 80))));
      for (let i = 0; i < labels.length; i += step) {
        parts.push('<text x="' + xAt(i).toFixed(1) + '" y="' + (top + plotH + 22) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="11" fill="#17182b">' + escXml(labels[i].slice(0, 14)) + '</text>');
      }
      for (const s of series) {
        const pts = s.values.map((v, i) => xAt(i).toFixed(1) + ',' + yAt(v).toFixed(1)).join(' ');
        if (s.values.length > 1) {
          parts.push('<polyline fill="none" stroke="' + s.color + '" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" points="' + pts + '"/>');
        }
        if (s.values.length <= 24) {
          for (let i = 0; i < s.values.length; i++) {
            parts.push('<circle cx="' + xAt(i).toFixed(1) + '" cy="' + yAt(s.values[i]).toFixed(1) + '" r="4" fill="#fbf8f2" stroke="' + s.color + '" stroke-width="2.5"/>');
          }
        }
      }
      parts.push('</svg>');
      return parts.join('\n');
    },

    pie(opts = {}) {
      const width = Math.max(480, Math.min(1200, Math.floor(Number(opts.width) || 800)));
      const height = Math.max(360, Math.min(1000, Math.floor(Number(opts.height) || 460)));
      const labels = Array.isArray(opts.labels) ? opts.labels.map(String) : [];
      const values = Array.isArray(opts.values) ? opts.values.map(v => Math.max(0, Number(v) || 0)) : [];
      const prefix = typeof opts.valuePrefix === 'string' ? opts.valuePrefix : '';
      const suffix = typeof opts.valueSuffix === 'string' ? opts.valueSuffix : '';
      const total = values.reduce((a, b) => a + b, 0) || 1;
      const top = (opts.title ? 48 : 20) + (opts.subtitle ? 22 : 0);
      const radius = Math.min(width * 0.24, (height - top - 32) * 0.44);
      const cx = Math.max(radius + 48, width * 0.31);
      const cy = top + (height - top) / 2;
      const innerR = opts.donut === false ? 0 : radius * 0.54;
      const parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">',
        headerSvg(width, opts.title, opts.subtitle),
      ];
      let angle = -Math.PI / 2;
      for (let i = 0; i < values.length; i++) {
        const val = values[i];
        if (val <= 0) continue;
        const frac = val / total;
        const sweep = Math.min(Math.PI * 2 - 0.0001, frac * Math.PI * 2);
        const a0 = angle;
        const a1 = angle + sweep;
        angle += frac * Math.PI * 2;
        const large = sweep > Math.PI ? 1 : 0;
        const x0 = cx + radius * Math.cos(a0), y0 = cy + radius * Math.sin(a0);
        const x1 = cx + radius * Math.cos(a1), y1 = cy + radius * Math.sin(a1);
        const color = PALETTE[i % PALETTE.length];
        let d;
        if (innerR > 0) {
          const ix0 = cx + innerR * Math.cos(a1), iy0 = cy + innerR * Math.sin(a1);
          const ix1 = cx + innerR * Math.cos(a0), iy1 = cy + innerR * Math.sin(a0);
          d = 'M ' + x0.toFixed(2) + ' ' + y0.toFixed(2) + ' A ' + radius.toFixed(2) + ' ' + radius.toFixed(2) + ' 0 ' + large + ' 1 ' + x1.toFixed(2) + ' ' + y1.toFixed(2) + ' L ' + ix0.toFixed(2) + ' ' + iy0.toFixed(2) + ' A ' + innerR.toFixed(2) + ' ' + innerR.toFixed(2) + ' 0 ' + large + ' 0 ' + ix1.toFixed(2) + ' ' + iy1.toFixed(2) + ' Z';
        } else {
          d = 'M ' + cx.toFixed(2) + ' ' + cy.toFixed(2) + ' L ' + x0.toFixed(2) + ' ' + y0.toFixed(2) + ' A ' + radius.toFixed(2) + ' ' + radius.toFixed(2) + ' 0 ' + large + ' 1 ' + x1.toFixed(2) + ' ' + y1.toFixed(2) + ' Z';
        }
        parts.push('<path d="' + d + '" fill="' + color + '" stroke="#fbf8f2" stroke-width="2"/>');
      }
      if (innerR > 0) {
        parts.push('<text x="' + cx.toFixed(1) + '" y="' + (cy + 5).toFixed(1) + '" text-anchor="middle" font-family="' + FONT_FAMILY + '" font-size="15" font-weight="700" fill="#17182b">' + escXml(fmtNum(total, prefix, suffix)) + '</text>');
      }
      const legX = cx + radius + 42;
      let legY = Math.max(top + 24, cy - Math.min(values.length, 10) * 14);
      for (let i = 0; i < Math.min(values.length, 10); i++) {
        const pct = ((values[i] / total) * 100).toFixed(1) + '%';
        const label = (labels[i] || ('Item ' + (i + 1))).slice(0, 22);
        parts.push('<rect x="' + legX.toFixed(1) + '" y="' + (legY - 10).toFixed(1) + '" width="12" height="12" rx="2.5" fill="' + PALETTE[i % PALETTE.length] + '"/>');
        parts.push('<text x="' + (legX + 20).toFixed(1) + '" y="' + legY.toFixed(1) + '" font-family="' + FONT_FAMILY + '" font-size="12.5" font-weight="600" fill="#17182b">' + escXml(label) + '</text>');
        parts.push('<text x="' + (width - 36) + '" y="' + legY.toFixed(1) + '" text-anchor="end" font-family="' + FONT_FAMILY + '" font-size="12" fill="#52556b">' + escXml(fmtNum(values[i], prefix, suffix) + ' (' + pct + ')') + '</text>');
        legY += 28;
      }
      parts.push('</svg>');
      return parts.join('\n');
    },
  };
`;
