import { writeFile } from 'node:fs/promises';
import { captureAppPreviewsWithReport } from './capture.js';

const distDir = process.argv[2] || '/work/dist';
const outFile = process.argv[3] || '/work/screenshot-report.json';
const requireWalletUi = process.argv[4] === '1';

const report = await captureAppPreviewsWithReport(distDir, {
  requireWalletUi,
  timeoutMs: 75_000,
  includeScreenshots: true,
});
await writeFile(outFile, JSON.stringify(report), { mode: 0o600 });
