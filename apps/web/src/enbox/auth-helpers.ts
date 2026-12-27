import { BrowserConnectHandler, DEFAULT_WALLETS, type Enbox, defineApplicationManifest } from '@enbox/browser';
import { authoredModuleDefinitionsEqual } from '@enbox/dwn-sdk-js';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import type { ModuleAccess, ProtocolBundle } from '@briand/shared/record-schema';
import { isConfidentialMode } from '../confidential/config';
import {
  getActiveBriandApplication,
  getActiveBriandProtocolUri,
  isActiveCoreBriandModule,
} from '../confidential/vault';
import {
  ACCESS_PERMISSIONS as accessPermissions,
  browserTypedProtocol,
  findDirectoryBundle,
  hasDelegatedModuleGrants,
} from '../browser-protocols';
import { secondaryApprovals } from '../wallet-approval';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import {
  BrowserDataError,
  isTenantInactiveStatusDetail,
  type ApprovedBundle,
  type CoreAccessStatus,
  type CoreDefinitionStatus,
} from './types';

function browserRedirectUri(): string | undefined {
  if (typeof location === 'undefined') return undefined;
  if (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    return `${location.origin}/`;
  }
  return undefined;
}

/** The first connect uses the SDK's standard modal; every later wallet request uses Briand's approval dialog. */
export function walletConnectHandler() {
  const wallet = {
    appName: isConfidentialMode() ? 'Private Briand' : 'Briand',
    appIcon: new URL('/favicon.svg', location.origin).href,
    walletUrl: DEFAULT_WALLET_URL,
    relayWalletPath: '/connect/app',
  };
  const wallets = [
    { name: 'Enbox', url: DEFAULT_WALLET_URL, description: 'Manage your digital identity and Enbox Node' },
    ...DEFAULT_WALLETS.filter(entry => entry.name !== 'Enbox' && entry.url !== DEFAULT_WALLET_URL),
  ];
  const redirectUri = browserRedirectUri();
  return secondaryApprovals(
    BrowserConnectHandler({
      ...wallet,
      wallets,
      ...(redirectUri ? { redirectUri } : {}),
      // @enbox/browser's built-in QR encoder caps at 213 bytes; wallet.enbox.id fits natively,
      // while longer custom VITE_WALLET_URL overrides fall back to browser popup.
      ...(DEFAULT_WALLET_URL.length > 35 ? { preferredMethod: 'browser' as const } : {}),
      theme: { accent: '#2f4bf0', accentContrast: '#ffffff' },
    }),
    wallet,
  );
}

export function browserPassword(): string {
  const key = 'enbox:browser-vault-password:v1';
  let value = localStorage.getItem(key);
  if (!value) {
    value = Array.from(crypto.getRandomValues(new Uint8Array(48)), byte => byte.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(key, value);
  }
  return value;
}

export function baseIdentityBundles(): ProtocolBundle[] {
  const profile = findDirectoryBundle(PROFILE_PROTOCOL_URI);
  return profile ? [profile] : [];
}

export function buildApplicationManifest(bundles: ApprovedBundle[]) {
  const merged = new Map<string, ApprovedBundle>();
  for (const bundle of [...baseIdentityBundles(), ...bundles]) merged.set(bundle.definition.module, bundle);
  const core = [...getActiveBriandApplication().modules];
  const coreUris = new Set<string>(core.map(entry => entry.module.definition.module));
  const allBundles = [...merged.values()];
  const personal = allBundles
    .filter(bundle => !coreUris.has(bundle.definition.module))
    .map(bundle => ({
      module: browserTypedProtocol(bundle, undefined, allBundles),
      permissions: accessPermissions[bundle.walletAccess ?? 'write'],
    }));
  return defineApplicationManifest({ modules: [...core, ...personal] });
}

export async function hasModulePermission(
  api: Enbox,
  module: string,
  permission: ModuleAccess,
  checkRevoked: boolean,
): Promise<boolean> {
  return hasDelegatedModuleGrants(api, module, [permission], {
    revocation: checkRevoked ? 'remote' : 'none',
    ...(checkRevoked
      ? {
          onUnexpectedError: () => {
            throw new BrowserDataError('Couldn’t check your wallet permissions right now. Please try again.', 503);
          },
        }
      : {}),
  });
}

export async function inspectModuleDefinition(
  api: Enbox,
  expectedDefinition: Record<string, unknown>,
  checkHosted = false,
): Promise<CoreDefinitionStatus> {
  const uri = String(expectedDefinition.module || '');
  let localStatus: 'match' | 'outdated' | 'missing' = 'missing';
  try {
    const localFound = await api.dwn.modules.query({ filter: { module: uri } });
    if (localFound.status.code === 200 && localFound.modules?.length) {
      localStatus = authoredModuleDefinitionsEqual(expectedDefinition as any, localFound.modules[0].definition as any)
        ? 'match'
        : 'outdated';
    }
  } catch {
    // Fall through to hosted DWN inspection.
  }
  try {
    const hostedFound = await api.dwn.modules.query({ from: api.connectedDid, filter: { module: uri } });
    if (hostedFound.status.code === 401 || hostedFound.status.code === 403) {
      return isTenantInactiveStatusDetail(hostedFound.status.detail) ? 'tenant-inactive' : 'unauthorized';
    }
    if (hostedFound.status.code === 200) {
      if (localStatus === 'outdated' || !hostedFound.modules?.length) return 'outdated';
      return authoredModuleDefinitionsEqual(expectedDefinition as any, hostedFound.modules[0].definition as any)
        ? 'match'
        : 'outdated';
    }
  } catch {
    if (checkHosted) throw new BrowserDataError('Couldn’t reach your Enbox Node right now. Please retry.', 503);
    return localStatus === 'match' ? 'match' : 'outdated';
  }
  if (checkHosted) throw new BrowserDataError('Couldn’t reach your Enbox Node right now. Please retry.', 503);
  return localStatus === 'match' ? 'match' : 'outdated';
}

export async function computeCoreAccessStatus(api: Enbox, bundles: ApprovedBundle[]): Promise<CoreAccessStatus> {
  // An optional module can expire independently. A missing optional grant
  // should surface when that module is used, without blocking ordinary chat.
  const application = buildApplicationManifest(bundles);
  const checks = await Promise.all(
    application.modules
      .filter(
        entry =>
          isActiveCoreBriandModule(entry.module.definition.module) ||
          entry.module.definition.module === getActiveBriandProtocolUri(),
      )
      .map(async entry => {
        const defStatus = await inspectModuleDefinition(api, entry.module.definition);
        if (defStatus === 'tenant-inactive') return 'tenant-inactive' as const;
        for (const permission of entry.permissions) {
          if (!(await hasModulePermission(api, entry.module.definition.module, permission, false)))
            return 'expired' as const;
        }
        if (defStatus === 'unauthorized') return 'expired' as const;
        return defStatus === 'match' ? ('ok' as const) : ('definition-outdated' as const);
      }),
  );
  if (checks.includes('tenant-inactive')) return 'tenant-inactive';
  if (checks.includes('expired')) return 'expired';
  if (checks.includes('definition-outdated')) return 'definition-outdated';
  return 'ok';
}

export function readStoredSessionRevocations(): Array<{ grantId?: string }> {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem('enbox:browser-auth:v1:session');
    const parsed = raw ? (JSON.parse(raw) as { revocations?: unknown[] }) : undefined;
    if (Array.isArray(parsed?.revocations)) return parsed.revocations as Array<{ grantId?: string }>;
  } catch {}
  return [];
}

export function mergeStoredSessionRevocations(
  revocations: ReadonlyArray<{ grantId?: string; [key: string]: unknown }>,
): void {
  if (!revocations.length || typeof window === 'undefined' || typeof window.localStorage === 'undefined') return;
  try {
    const raw = window.localStorage.getItem('enbox:browser-auth:v1:session');
    const parsed = raw ? (JSON.parse(raw) as { revocations?: Array<{ grantId?: string }> }) : undefined;
    if (parsed && typeof parsed === 'object') {
      const byGrant = new Map<string, unknown>();
      for (const r of [...(Array.isArray(parsed.revocations) ? parsed.revocations : []), ...revocations]) {
        const gid = r && typeof r === 'object' && (r as { grantId?: string }).grantId;
        byGrant.set(typeof gid === 'string' && gid ? gid : JSON.stringify(r), r);
      }
      parsed.revocations = [...byGrant.values()] as Array<{ grantId?: string }>;
      window.localStorage.setItem('enbox:browser-auth:v1:session', JSON.stringify(parsed));
    }
  } catch {}
}
