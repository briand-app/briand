import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';

const CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-background-networking',
  '--disable-extensions',
  '--disable-sync',
  '--no-first-run',
  '--mute-audio',
];

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** Runs an async cleanup step with a hard upper bound so hung browser/socket teardowns never wedge CI or builders. */
export async function closeWithTimeout(task: () => Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
      Promise.resolve()
        .then(task)
        .then(
          () => true,
          () => true,
        ),
      new Promise<boolean>(resolveTimeout => {
        handle = setTimeout(() => resolveTimeout(false), timeoutMs);
        handle.unref?.();
      }),
    ]);
    return settled;
  } finally {
    if (handle) clearTimeout(handle);
  }
}

export async function forceCloseBrowser(browser: Browser, graceMs: number): Promise<void> {
  const closed = await closeWithTimeout(() => browser.close(), graceMs);
  try {
    const proc = (
      browser as unknown as {
        process?: () => { exitCode?: number | null; signalCode?: string | null; kill?: (sig: string) => void } | null;
      }
    ).process?.();
    const stillAlive = proc != null && proc.exitCode === null && proc.signalCode === null;
    if (!closed || stillAlive) {
      proc?.kill?.('SIGKILL');
    }
  } catch {
    // Process may have already exited.
  }
}

function resolveChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.ENBOX_SCREENSHOT_CHROMIUM?.trim(),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export async function launchHeadlessChromium(timeoutMs: number, isTimedOut: () => boolean): Promise<Browser> {
  const executablePath = resolveChromiumExecutable();
  const launchStarted = Date.now();
  const launchBrowser = () => {
    const remaining = Math.max(5_000, timeoutMs - (Date.now() - launchStarted));
    return chromium.launch({
      headless: true,
      timeout: Math.min(45_000, remaining),
      ...(executablePath ? { executablePath } : {}),
      args: CHROMIUM_ARGS,
    });
  };
  try {
    return await launchBrowser();
  } catch (launchError) {
    const launchMsg = launchError instanceof Error ? launchError.message : String(launchError);
    const remaining = timeoutMs - (Date.now() - launchStarted);
    if (!isTimedOut() && /Timeout \d+ms exceeded/i.test(launchMsg) && remaining >= 15_000) {
      return await launchBrowser();
    }
    throw launchError;
  }
}

interface DistHeaderRule {
  pattern: string;
  headers: Record<string, string>;
}

function parseDistHeaders(raw: string): DistHeaderRule[] {
  const rules: DistHeaderRule[] = [];
  let current: DistHeaderRule | undefined;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(rawLine)) {
      current = { pattern: trimmed, headers: {} };
      rules.push(current);
      continue;
    }
    if (!current) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const name = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (name && value) current.headers[name] = value;
  }
  return rules;
}

function matchesHeaderPattern(pattern: string, pathname: string): boolean {
  if (pattern === '/*' || pattern === '*') return true;
  if (pattern.endsWith('/*')) {
    return pathname.startsWith(pattern.slice(0, -1));
  }
  return pathname === pattern;
}

export async function startDistServer(distDir: string): Promise<{ server: Server; baseUrl: string }> {
  const root = resolve(distDir);
  let headerRules: DistHeaderRule[] = [];
  try {
    const rawHeaders = await readFile(resolve(root, '_headers'), 'utf8');
    headerRules = parseDistHeaders(rawHeaders);
  } catch {
    // Gracefully omit custom headers when dist/_headers does not exist.
  }

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rawPathname = decodeURIComponent(reqUrl.pathname);
      const pathname = rawPathname === '/' ? '/index.html' : rawPathname;
      const targetPath = resolve(root, `.${pathname}`);
      if (pathname === '/_headers' || (targetPath !== root && !targetPath.startsWith(`${root}${sep}`))) {
        res.writeHead(404, { Connection: 'close' });
        res.end();
        return;
      }
      const data = await readFile(targetPath);
      const contentType = MIME_BY_EXT[extname(targetPath).toLowerCase()] ?? 'application/octet-stream';
      const extraHeaders: Record<string, string> = {};
      for (const rule of headerRules) {
        if (matchesHeaderPattern(rule.pattern, rawPathname) || matchesHeaderPattern(rule.pattern, pathname)) {
          Object.assign(extraHeaders, rule.headers);
        }
      }
      res.writeHead(200, {
        ...extraHeaders,
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(data);
    } catch {
      res.writeHead(404, { Connection: 'close' });
      res.end();
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

export async function closeDistServer(server: Server): Promise<void> {
  await closeWithTimeout(
    () =>
      new Promise<void>(resolveClose => {
        try {
          server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        server.unref();
      }),
    2_000,
  );
}

export async function waitForAppSettled(page: Page, settleMs = 550): Promise<void> {
  await page
    .waitForFunction(
      () => {
        if (document.getElementById('runtime-dot')?.dataset.state === 'error') return true;
        if (document.getElementById('runtime-welcome-status')?.dataset.tone === 'error') return true;
        const app = document.getElementById('app');
        if (app && !app.hidden && (app.children.length > 0 || (app.textContent?.trim().length ?? 0) > 0)) return true;
        const welcome = document.getElementById('runtime-welcome');
        if (welcome && !welcome.hidden && (welcome.textContent?.trim().length ?? 0) > 0) return true;
        return false;
      },
      { timeout: 15_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(settleMs);
}
