import type { ProviderAuthParams, ProviderAuthResult } from '@enbox/auth';

export type { StoredRecord, RecordType } from '@briand/shared/briand-protocol';

/** Public Enbox providers support a non-interactive JSON authorization code.
 * Interactive/account-based providers are deliberately not automated. The SDK
 * exchanges the validated code and encrypts the resulting registration token. */
export async function authorizeOpenProvider(params: ProviderAuthParams): Promise<ProviderAuthResult> {
  const url = new URL(params.authorizeUrl);
  if (url.origin !== new URL(params.dwnEndpoint).origin) {
    throw new Error('This DWN provider requires interactive registration. Configure a public Enbox DWN endpoint.');
  }
  const response = await fetch(url, {
    redirect: 'manual',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('This DWN provider requires interactive registration. Configure a public Enbox DWN endpoint.');
  }
  const body = (await response.json()) as { code?: unknown; state?: unknown };
  if (typeof body.code !== 'string' || !body.code || body.code.length > 4096 || body.state !== params.state) {
    throw new Error('DWN provider returned an invalid authorization response.');
  }
  return { code: body.code, state: params.state };
}
