/**
 * Where an error was thrown, as "file:line" with no message. An unexpected error's text can hold provider output
 * or a person's data, so logs carry the place it came from instead: enough to tell a busy schema checker from a
 * refused write without recording what was being written.
 */
export function errorOrigin(error: unknown): string | undefined {
  const stack = error instanceof Error ? error.stack : undefined;
  if (!stack) return undefined;
  const frames = stack
    .split('\n')
    .slice(1)
    .map(line => /\(?([^()\s]+):(\d+):\d+\)?\s*$/.exec(line.trim()))
    .filter((match): match is RegExpExecArray => !!match);
  // The first frame in this codebase says more than one inside a dependency.
  const frame = frames.find(match => !match[1].includes('node_modules') && !match[1].startsWith('node:')) ?? frames[0];
  return frame ? `${frame[1].split('/').slice(-1)[0]}:${frame[2]}`.slice(0, 80) : undefined;
}

export const TRANSPORT_REASONS = [
  'rate-limited',
  'dwn-error',
  'unavailable',
  'invalid-response',
  'timeout',
  'connection',
  'other',
] as const;
export type TransportReason = (typeof TRANSPORT_REASONS)[number];

/**
 * Why the wallet library could not reach a DWN, as labels. Its error lists what each endpoint answered; the labels
 * say which kind of answer it was without repeating addresses or text.
 */
export function transportReasons(error: unknown): TransportReason[] | undefined {
  const message = error instanceof Error ? error.message : '';
  const listed = /^Failed to send DWN RPC request: (\[.*\])$/s.exec(message)?.[1];
  if (!listed) return undefined;
  let answers: unknown;
  try {
    answers = JSON.parse(listed);
  } catch {
    return ['other'];
  }
  if (!Array.isArray(answers)) return ['other'];
  const label = (text: string): TransportReason =>
    /rate limit|too many/i.test(text)
      ? 'rate-limited'
      : /temporarily unavailable/i.test(text)
        ? 'unavailable'
        : /could not complete/i.test(text)
          ? 'dwn-error'
          : /invalid|no reply status/i.test(text)
            ? 'invalid-response'
            : /timed out|aborted|abort/i.test(text)
              ? 'timeout'
              : /ECONN|EPIPE|EAI_|socket|closed|network/i.test(text)
                ? 'connection'
                : 'other';
  return [...new Set(answers.map(answer => label(String((answer as { message?: unknown })?.message ?? ''))))].slice(
    0,
    4,
  );
}
