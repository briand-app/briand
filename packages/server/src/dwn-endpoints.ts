import type { ConnectAuthenticationResolver } from '@enbox/connect';
import { createDidDhtMethod, DidDht, DidJwk, UniversalResolver, type DidDhtNetworkConfig } from '@enbox/dids';

export function createServerDidResolver(options?: {
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
}): ConnectAuthenticationResolver {
  return (
    options?.didResolver ??
    new UniversalResolver({
      didResolvers: [options?.didDhtNetwork ? createDidDhtMethod(options.didDhtNetwork) : DidDht, DidJwk],
    })
  );
}

/** Compatibility discovery fallback matching the wallet SDK for identities
 * without service metadata. This is not a provider allowlist. */
export const DEFAULT_DWN_ENDPOINTS = ['https://cf-east.dwn.enbox.id', 'https://cf-west.dwn.enbox.id'] as const;
export const MAX_DWN_ENDPOINTS = 16;

export class DwnEndpointError extends Error {
  constructor(
    message: string,
    readonly code = 'INVALID_DWN_ENDPOINT',
  ) {
    super(message);
  }
}

export function normalizeDwnEndpoint(value: string, allowLoopback = false): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DwnEndpointError('The wallet supplied an invalid DWN address.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    value.length > 2048 ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(allowLoopback && loopback && url.protocol === 'http:'))
  ) {
    throw new DwnEndpointError(
      'Cloud DWN access requires an HTTPS endpoint without embedded credentials, queries or fragments.',
    );
  }
  return url.href.replace(/\/+$/, '');
}

export function normalizeDwnEndpoints(values: readonly string[] | undefined, allowLoopback = false): string[] {
  if (
    !Array.isArray(values) ||
    !values.length ||
    values.length > MAX_DWN_ENDPOINTS ||
    values.some(value => typeof value !== 'string')
  ) {
    throw new DwnEndpointError('The wallet must provide between one and sixteen DWN addresses.');
  }
  return [...new Set(values.map(value => normalizeDwnEndpoint(value, allowLoopback)))];
}

export async function resolveOwnerDwnEndpoints(
  ownerDid: string,
  resolver: ConnectAuthenticationResolver,
  options: { fallback?: readonly string[]; allowLoopback?: boolean } = {},
): Promise<string[]> {
  const resolved = await resolver.resolve(ownerDid);
  if (!resolved.didDocument)
    throw new DwnEndpointError('Your wallet’s public identity could not be resolved.', 'DWN_IDENTITY_UNAVAILABLE');
  const services = (resolved.didDocument.service ?? []).filter(
    service => service.type === 'DecentralizedWebNode' || service.id === '#dwn' || service.id.endsWith('#dwn'),
  );
  const advertised = services.flatMap(service => {
    const value = service.serviceEndpoint;
    return typeof value === 'string'
      ? [value]
      : Array.isArray(value)
        ? value
        : value && typeof value === 'object' && 'nodes' in value && Array.isArray(value.nodes)
          ? value.nodes
          : [];
  });
  if (services.length && !advertised.length)
    throw new DwnEndpointError('Your wallet identity does not contain a usable DWN address.');
  if (advertised.some(value => typeof value !== 'string'))
    throw new DwnEndpointError('The wallet identity contains an invalid DWN address.');
  return normalizeDwnEndpoints(
    advertised.length ? (advertised as string[]) : (options.fallback ?? DEFAULT_DWN_ENDPOINTS),
    options.allowLoopback,
  );
}
