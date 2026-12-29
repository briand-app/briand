// Process counters are bounded by canonical tool names. No arguments, results or owner identifiers.
const since = new Date().toISOString();
const tools = new Map<string, { calls: number; failures: number; totalMs: number }>();
const jobIssues = new Map<string, { count: number; last: number }>();
export function recordJobIssue(event: { kind?: string; code: string }) {
  const code = /^[A-Z_0-9]{2,64}$/.test(event.code) ? event.code : 'OTHER';
  const label = (event.kind ?? 'scheduler') + ' · ' + code;
  const key = jobIssues.has(label) || jobIssues.size < 128 ? label : 'Other';
  jobIssues.set(key, { count: (jobIssues.get(key)?.count ?? 0) + 1, last: Date.now() });
}
const push = { attempted: 0, delivered: 0, removed: 0 };

export function recordTool(name: string, failed: boolean, durationMs: number) {
  const stats = tools.get(name) ?? { calls: 0, failures: 0, totalMs: 0 };
  stats.calls++;
  if (failed) stats.failures++;
  stats.totalMs += durationMs;
  tools.set(name, stats);
}

export function recordPush(attempted: number, delivered: number, removed: number) {
  push.attempted += attempted;
  push.delivered += delivered;
  push.removed += removed;
}

export function runtimeMetrics() {
  return {
    since,
    issues: [...jobIssues].map(([issue, value]) => ({ issue, ...value })).sort((a, b) => b.last - a.last),
    push: { ...push },
    tools: [...tools].map(([name, stats]) => ({
      name,
      calls: stats.calls,
      failures: stats.failures,
      averageMs: Math.round(stats.totalMs / stats.calls),
    })),
  };
}
