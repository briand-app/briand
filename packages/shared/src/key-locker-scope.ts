import { getBackgroundDataOperationMeta, type BackgroundDataOperation } from './background-data.js';
import { BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI } from './briand-private-protocol.js';
import { BRIAND_PROTOCOL_URI } from './briand-protocol.js';

/**
 * Least-privilege DWN scope enforced for 24/7 offline Key Locker bundles and unattended wakes:
 * - `workspace-secrets/v1` is strictly forbidden (Key Locker already holds `kUser` directly).
 * - User collections (Tasks, Notes, Profile, custom modules) are strictly read-only.
 * - `briand-private/v1` permits reads plus writes ONLY to `catalog` (routines/briefings/dream state),
 *   `review` (staged review cards), and `memory` (Memory Dream consolidation).
 * - `Records.Delete` is forbidden everywhere.
 */
export const KEY_LOCKER_ALLOWED_PRIVATE_WRITE_PATHS = ['catalog', 'review', 'memory'] as const;
const ALLOWED_PRIVATE_WRITE_PATH_SET = new Set<string>(KEY_LOCKER_ALLOWED_PRIVATE_WRITE_PATHS);
const PERMISSIONS_PROTOCOL_URI = 'https://identity.foundation/dwn/permissions';

export interface KeyLockerScopeValidationResult {
  ok: boolean;
  code?: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE';
  reason?: string;
}

interface DecodedGrantScope {
  interface?: string;
  method?: string;
  module?: string;
  modulePath?: string;
  protocol?: string;
  protocolPath?: string;
}

function decodeBase64UrlJson(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (raw.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractGrantScope(entry: unknown): DecodedGrantScope | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const rec = entry as Record<string, unknown>;
  if (rec.scope && typeof rec.scope === 'object' && !Array.isArray(rec.scope)) {
    return rec.scope as DecodedGrantScope;
  }
  const decoded = decodeBase64UrlJson(rec.encodedData);
  if (decoded?.scope && typeof decoded.scope === 'object' && !Array.isArray(decoded.scope)) {
    return decoded.scope as DecodedGrantScope;
  }
  return undefined;
}

function isGrantScopeAllowedForKeyLocker(
  scope: DecodedGrantScope,
): { allowed: true } | { allowed: false; reason: string } {
  const mod =
    typeof scope.module === 'string' ? scope.module : typeof scope.protocol === 'string' ? scope.protocol : '';
  const path =
    typeof scope.modulePath === 'string'
      ? scope.modulePath
      : typeof scope.protocolPath === 'string'
        ? scope.protocolPath
        : undefined;
  const iface = typeof scope.interface === 'string' ? scope.interface : '';
  const method = typeof scope.method === 'string' ? scope.method : '';

  if (mod === WORKSPACE_SECRETS_PROTOCOL_URI) {
    return { allowed: false, reason: 'Key Locker bundles must not carry workspace-secrets/v1 grants.' };
  }
  // Allow revocation-check / permissions protocol grants cleanly.
  if (mod === PERMISSIONS_PROTOCOL_URI) {
    return { allowed: true };
  }
  if (iface === 'Records') {
    if (method === 'Delete') {
      return {
        allowed: false,
        reason: `Records.Delete grant is forbidden in Key Locker bundles (${mod || 'global'}).`,
      };
    }
    if (method === 'Write') {
      if (mod !== BRIAND_PRIVATE_PROTOCOL_URI) {
        return {
          allowed: false,
          reason: `Records.Write grant on non-private collection "${mod || 'global'}" is forbidden in Key Locker bundles.`,
        };
      }
      if (path !== undefined && !ALLOWED_PRIVATE_WRITE_PATH_SET.has(path)) {
        return {
          allowed: false,
          reason: `Records.Write grant on briand-private path "${path}" is forbidden in Key Locker bundles.`,
        };
      }
    }
  }
  return { allowed: true };
}

/**
 * Validates that a Key Locker `StaticCredentialBundle`'s `delegatedDwnSession` and `allowedProtocols`
 * obey least-privilege scoping (no `workspace-secrets/v1`, no `delete` grants, no user-collection writes,
 * and no disallowed `briand-private/v1` write paths).
 */
export function validateKeyLockerDelegatedScope(
  delegatedDwnSession: Record<string, unknown>,
  allowedProtocols: readonly string[],
): KeyLockerScopeValidationResult {
  if (allowedProtocols.includes(WORKSPACE_SECRETS_PROTOCOL_URI)) {
    return {
      ok: false,
      code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
      reason: 'allowedProtocols must not include workspace-secrets/v1.',
    };
  }
  const scopeProtocols = delegatedDwnSession.scopeProtocols;
  if (Array.isArray(scopeProtocols) && scopeProtocols.includes(WORKSPACE_SECRETS_PROTOCOL_URI)) {
    return {
      ok: false,
      code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
      reason: 'delegatedDwnSession.scopeProtocols must not include workspace-secrets/v1.',
    };
  }
  const moduleRequests = delegatedDwnSession.moduleRequests;
  if (Array.isArray(moduleRequests)) {
    for (const req of moduleRequests) {
      if (!req || typeof req !== 'object') continue;
      const rec = req as Record<string, unknown>;
      const modDef = rec.module as Record<string, unknown> | undefined;
      const modUri =
        typeof modDef?.module === 'string'
          ? modDef.module
          : typeof modDef?.protocol === 'string'
            ? modDef.protocol
            : typeof rec.module === 'string'
              ? rec.module
              : '';
      const perms = Array.isArray(rec.permissions)
        ? rec.permissions.filter((p): p is string => typeof p === 'string')
        : [];
      if (modUri === WORKSPACE_SECRETS_PROTOCOL_URI) {
        return {
          ok: false,
          code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
          reason: 'moduleRequests must not include workspace-secrets/v1.',
        };
      }
      if (perms.includes('delete')) {
        return {
          ok: false,
          code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
          reason: `moduleRequests must not request delete permission (${modUri || 'unknown'}).`,
        };
      }
      if (perms.includes('write') && modUri !== BRIAND_PRIVATE_PROTOCOL_URI) {
        return {
          ok: false,
          code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
          reason: `moduleRequests must not request write permission on user collection "${modUri}".`,
        };
      }
    }
  }
  const delegateGrants = delegatedDwnSession.delegateGrants;
  if (Array.isArray(delegateGrants)) {
    for (const grant of delegateGrants) {
      const scope = extractGrantScope(grant);
      if (!scope) {
        return {
          ok: false,
          code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
          reason: 'delegateGrants contains an unreadable grant scope.',
        };
      }
      const checked = isGrantScopeAllowedForKeyLocker(scope);
      if (!checked.allowed) {
        return { ok: false, code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE', reason: checked.reason };
      }
    }
  }
  return { ok: true };
}

/**
 * Filters an exported browser delegated DWN session payload down to the exact least-privilege
 * subset accepted by Key Locker (`workspace-secrets/v1` removed, all `delete` grants removed,
 * user collections reduced to `read` only, `briand-private/v1` limited to `read` + allowed writes).
 */
export function filterDelegatedSessionForKeyLocker<
  T extends {
    delegateGrants: unknown[];
    scopeProtocols: string[];
    moduleRequests: Array<{ module: Record<string, unknown>; permissions: readonly string[] }>;
  },
>(session: T): T {
  const scopeProtocols = session.scopeProtocols.filter(uri => uri !== WORKSPACE_SECRETS_PROTOCOL_URI);
  const delegateGrants = session.delegateGrants.filter(entry => {
    const scope = extractGrantScope(entry);
    return Boolean(scope && isGrantScopeAllowedForKeyLocker(scope).allowed);
  });
  const moduleRequests = session.moduleRequests
    .filter(req => {
      const modUri =
        typeof req.module?.module === 'string'
          ? req.module.module
          : typeof req.module?.protocol === 'string'
            ? req.module.protocol
            : '';
      return modUri !== WORKSPACE_SECRETS_PROTOCOL_URI;
    })
    .map(req => {
      const modUri =
        typeof req.module?.module === 'string'
          ? req.module.module
          : typeof req.module?.protocol === 'string'
            ? req.module.protocol
            : '';
      const allowedPerms = req.permissions.filter(perm => {
        if (perm === 'delete') return false;
        if (perm === 'write') return modUri === BRIAND_PRIVATE_PROTOCOL_URI;
        return perm === 'read';
      });
      return { ...req, permissions: allowedPerms };
    })
    .filter(req => req.permissions.length > 0);

  return {
    ...session,
    delegateGrants,
    scopeProtocols,
    moduleRequests,
  };
}

/**
 * Hard in-enclave runtime guard enforced on every DWN operation during unattended Key Locker wakes:
 * permits reads plus `commit` writes ONLY to `briand-private/v1` paths `catalog`, `review`, and `memory`.
 */
export function checkUnattendedWakeDwnOperation(
  op: BackgroundDataOperation,
): { allowed: true } | { allowed: false; reason: string } {
  const meta = getBackgroundDataOperationMeta(op);
  if (meta?.readOnly) {
    return { allowed: true };
  }
  if (
    op.operation === 'commit' &&
    (op.module === BRIAND_PRIVATE_PROTOCOL_URI || op.module === BRIAND_PROTOCOL_URI) &&
    ALLOWED_PRIVATE_WRITE_PATH_SET.has(op.path)
  ) {
    return { allowed: true };
  }
  const target =
    'module' in op ? `${op.operation} on ${op.module}${'path' in op && op.path ? `/${op.path}` : ''}` : op.operation;
  return {
    allowed: false,
    reason: `Unattended Key Locker wake forbids mutating DWN operation (${target}); only briand-private writes to ${KEY_LOCKER_ALLOWED_PRIVATE_WRITE_PATHS.join(', ')} are permitted.`,
  };
}
