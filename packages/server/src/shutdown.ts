import type { Server } from 'node:http';

/** Stop accepting traffic, allow active inference to finish, then close stores.
 * On the bounded drain timeout, disconnect clients so their AbortControllers
 * cancel inference and give interrupted-run persistence a final grace period. */
export async function shutdownServer(
  server: Server,
  waitForIdle: (timeoutMs: number) => Promise<boolean>,
  closeResources: () => Promise<void>,
  drainTimeoutMs = 200_000,
  waitForIdleTimeoutMs = 10_000,
) {
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
      // Connections that were active when close() began can become idle later.
      idleTimer = setInterval(() => server.closeIdleConnections(), 100);
      idleTimer.unref();
      drainTimer = setTimeout(() => server.closeAllConnections(), drainTimeoutMs);
      drainTimer.unref();
    });
  } finally {
    if (drainTimer) clearTimeout(drainTimer);
    if (idleTimer) clearInterval(idleTimer);
    await waitForIdle(waitForIdleTimeoutMs);
    await closeResources();
  }
}
