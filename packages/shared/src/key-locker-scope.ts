import { EncryptionModule, PermissionsModule } from '@enbox/dwn-sdk-js';
import { getBackgroundDataOperationMeta, type BackgroundDataOperation } from './background-data.js';
import {
  BRIAND_PRIVATE_PROTOCOL_URI,
  WORKSPACE_SECRETS_PROTOCOL_URI,
  normalizeModuleUri,
} from './briand-private-protocol.js';

/**
 * Strict least-privilege DWN grant policy enforced for 24/7 offline Key Locker bundles and unattended wakes:
 * - Key Locker MUST hold a dedicated `delegateDid` minted strictly with these narrow scopes — NEVER the
 *   interactive browser's broad `delegateDid` (otherwise a compromised worker could re-fetch broad grants
 *   from the owner's remote DWN).
 * - Uses a strict allowlist (not a denylist):
 *   - `workspace-secrets/v1` and `dwn/encryption` are strictly forbidden (Key Locker already holds `kUser` directly).
 *   - `https://identity.foundation/dwn/permissions` allows ONLY `Records.Read` and `Records.Query`
 *     (never Write/Delete; wallet-minted per-grant self-revocation grants paired in `sessionRevocations`
 *     are stripped together with `sessionRevocations` before enrollment by `stripWalletSelfRevocationGrants`).
 *   - User collections (Tasks, Notes, Profile, custom modules) allow ONLY `Records.{Read,Query,Subscribe}`,
 *     `Messages.{Read,Query,Subscribe}`, and read-only `Modules.Query` / `Protocols.Query`.
 *   - `briand-private/v1` allows read/subscribe + `Modules.Query` PLUS `Records.Write` ONLY when explicitly
 *     path-scoped to `catalog` (routines/briefings/dream state), `review` (staged review cards), `memory`
 *     (Memory Dream consolidation), or `trace` (Memory Dream audit journals). Module-wide `Records.Write` is forbidden.
 *   - `Records.Delete`, `Protocols.Configure`, `Modules.Configure`, and all unrecognized interfaces or
 *     methods are forbidden everywhere.
 */
export const KEY_LOCKER_ALLOWED_PRIVATE_WRITE_PATHS = ['catalog', 'review', 'memory', 'trace'] as const;
const ALLOWED_PRIVATE_WRITE_PATH_SET = new Set<string>(KEY_LOCKER_ALLOWED_PRIVATE_WRITE_PATHS);
export const PERMISSIONS_PROTOCOL_URI = PermissionsModule.uri;
export const ENCRYPTION_PROTOCOL_URI = EncryptionModule.uri;
const LEGACY_ENCRYPTION_PROTOCOL_URI = 'https://identity.foundation/dwn/encryption';
const FORBIDDEN_MODULES = new Set<string>([
  WORKSPACE_SECRETS_PROTOCOL_URI,
  ENCRYPTION_PROTOCOL_URI,
  LEGACY_ENCRYPTION_PROTOCOL_URI,
]);
const ALLOWED_READ_METHODS = new Set(['Read', 'Query', 'Subscribe']);
const ALLOWED_PERMISSION_METHODS = new Set(['Read', 'Query']);
const ALLOWED_MODULE_REQUEST_PERMISSIONS = new Set(['read', 'write']);

export interface KeyLockerScopeValidationResult {
  ok: boolean;
  code?: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE' | 'SHARED_DELEGATE_FORBIDDEN';
  reason?: string;
}

export interface KeyLockerPermissionScope {
  interface: 'Records' | 'Messages' | 'Modules';
  method: 'Read' | 'Query' | 'Write';
  module: string;
  modulePath?: string;
}

interface DecodedGrantScope {
  interface?: unknown;
  method?: unknown;
  module?: unknown;
  modulePath?: unknown;
  protocol?: unknown;
  protocolPath?: unknown;
  contextId?: unknown;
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

function normalizeStrictModuleUri(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return normalizeModuleUri(trimmed);
}

/**
 * Extracts a DWN permission grant scope strictly from signed `encodedData` (matching
 * `@enbox/dwn-sdk-js` `DwnPermissionGrant.parse`). Rejects any grant entry carrying an
 * unauthenticated outer `scope` property so a benign outer field can never shadow an
 * over-privileged grant inside `encodedData`.
 */
function extractGrantScope(entry: unknown): DecodedGrantScope | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const rec = entry as Record<string, unknown>;
  if ('scope' in rec && rec.scope !== undefined) return undefined;
  const decoded = decodeBase64UrlJson(rec.encodedData);
  if (decoded?.scope && typeof decoded.scope === 'object' && !Array.isArray(decoded.scope)) {
    return decoded.scope as DecodedGrantScope;
  }
  return undefined;
}

function getGrantRecordId(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.recordId === 'string' && rec.recordId.length > 0) return rec.recordId;
  if (typeof rec.id === 'string' && rec.id.length > 0) return rec.id;
  return undefined;
}

/**
 * Returns true ONLY for wallet-issued per-grant self-revocation grants:
 * `Records.Write` on `https://identity.foundation/dwn/permissions` scoped to a single `contextId`
 * (allowing the delegate to revoke one of its own grants).
 */
export function isWalletSelfRevocationGrant(entry: unknown): boolean {
  const scope = extractGrantScope(entry);
  if (!scope) return false;
  const mod = normalizeStrictModuleUri(typeof scope.module === 'string' ? scope.module : scope.protocol);
  return (
    scope.interface === 'Records' &&
    scope.method === 'Write' &&
    mod === PERMISSIONS_PROTOCOL_URI &&
    typeof scope.contextId === 'string' &&
    scope.contextId.length > 0
  );
}

/**
 * Strips ONLY wallet-minted per-grant self-revocation grants that are explicitly paired in
 * `session.sessionRevocations` AND target another grant present in `session.delegateGrants`,
 * removing `sessionRevocations` at the same time (both must be removed together so `@enbox/auth`
 * accepts the session on wake). Any unmatched `permissions` write grant is intentionally retained
 * so `validateKeyLockerDelegatedScope` fails closed.
 */
export function stripWalletSelfRevocationGrants<
  T extends { delegateGrants: unknown[]; sessionRevocations?: unknown[] },
>(session: T): Omit<T, 'sessionRevocations'> {
  const { sessionRevocations, ...rest } = session;
  const revocationPairs = new Map<string, string>();
  if (Array.isArray(sessionRevocations)) {
    for (const item of sessionRevocations) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.revocationGrantId === 'string' &&
        rec.revocationGrantId.length > 0 &&
        typeof rec.grantId === 'string' &&
        rec.grantId.length > 0
      ) {
        revocationPairs.set(rec.revocationGrantId, rec.grantId);
      }
    }
  }
  const grantIds = new Set<string>();
  for (const grant of session.delegateGrants) {
    const id = getGrantRecordId(grant);
    if (id) grantIds.add(id);
  }
  return {
    ...rest,
    delegateGrants: session.delegateGrants.filter(grant => {
      if (!isWalletSelfRevocationGrant(grant)) return true;
      const revId = getGrantRecordId(grant);
      const scope = extractGrantScope(grant);
      const expectedGrantId = revId ? revocationPairs.get(revId) : undefined;
      if (
        !revId ||
        !expectedGrantId ||
        expectedGrantId === revId ||
        scope?.contextId !== expectedGrantId ||
        !grantIds.has(expectedGrantId)
      ) {
        // Unmatched permissions write grant: retain so validateKeyLockerDelegatedScope fails closed.
        return true;
      }
      return false;
    }),
  };
}

/**
 * Strict allowlist validator for a single decoded DWN permission grant scope.
 * Fails closed on any unrecognized interface, method, missing/invalid module URI, or un-scoped write.
 */
export function isGrantScopeAllowedForKeyLocker(
  scope: DecodedGrantScope,
): { allowed: true } | { allowed: false; reason: string } {
  const iface = typeof scope.interface === 'string' ? scope.interface : '';
  const method = typeof scope.method === 'string' ? scope.method : '';
  const rawMod =
    typeof scope.module === 'string' && scope.module.length > 0
      ? scope.module
      : typeof scope.protocol === 'string' && scope.protocol.length > 0
        ? scope.protocol
        : '';
  const mod = normalizeStrictModuleUri(rawMod);
  const path =
    typeof scope.modulePath === 'string' && scope.modulePath.length > 0
      ? scope.modulePath
      : typeof scope.protocolPath === 'string' && scope.protocolPath.length > 0
        ? scope.protocolPath
        : undefined;

  if (!iface || !method || !mod) {
    return { allowed: false, reason: 'Grant scope must explicitly specify interface, method, and valid module URI.' };
  }
  if (FORBIDDEN_MODULES.has(mod)) {
    return { allowed: false, reason: `Key Locker bundles must not carry grants on forbidden module "${mod}".` };
  }
  if (mod === PERMISSIONS_PROTOCOL_URI) {
    if (iface === 'Records' && ALLOWED_PERMISSION_METHODS.has(method)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Permissions grant ${iface}.${method} is forbidden in Key Locker bundles (only Records.Read/Query allowed).`,
    };
  }
  if ((iface === 'Records' || iface === 'Messages') && ALLOWED_READ_METHODS.has(method)) {
    return { allowed: true };
  }
  // Read-only module/protocol definition lookup required by worker `importOwnerDefinitions`.
  if ((iface === 'Modules' || iface === 'Protocols') && method === 'Query') {
    return { allowed: true };
  }
  if (iface === 'Records' && method === 'Write') {
    if (mod !== BRIAND_PRIVATE_PROTOCOL_URI) {
      return {
        allowed: false,
        reason: `Records.Write grant on non-private collection "${mod}" is forbidden in Key Locker bundles.`,
      };
    }
    if (!path || !ALLOWED_PRIVATE_WRITE_PATH_SET.has(path)) {
      return {
        allowed: false,
        reason: `Records.Write on briand-private/v1 must be explicitly scoped to modulePath (${KEY_LOCKER_ALLOWED_PRIVATE_WRITE_PATHS.join(', ')}); got "${path ?? '<module-wide>'}".`,
      };
    }
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `Grant ${iface}.${method} on "${mod}" is outside the Key Locker least-privilege allowlist.`,
  };
}

/**
 * Builds the exact narrow DWN permission scopes required to mint a dedicated Key Locker `delegateDid`
 * via the owner's wallet (separate from the browser's interactive `delegateDid`).
 * Emits `Modules.Query`, `Records.Read`, and `Messages.Read` for every authorized module (including
 * `published: false` and custom user collections) plus narrow path-scoped writes on `briand-private/v1`.
 */
export function buildKeyLockerPermissionScopes(readModules: readonly string[]): KeyLockerPermissionScope[] {
  const uniqueModules = new Set<string>([BRIAND_PRIVATE_PROTOCOL_URI]);
  for (const uri of readModules) {
    const normalized = normalizeStrictModuleUri(uri);
    if (normalized && !FORBIDDEN_MODULES.has(normalized) && normalized !== PERMISSIONS_PROTOCOL_URI) {
      uniqueModules.add(normalized);
    }
  }
  const scopes: KeyLockerPermissionScope[] = [];
  for (const mod of uniqueModules) {
    scopes.push({ interface: 'Modules', method: 'Query', module: mod });
    scopes.push({ interface: 'Records', method: 'Read', module: mod });
    scopes.push({ interface: 'Messages', method: 'Read', module: mod });
  }
  for (const path of KEY_LOCKER_ALLOWED_PRIVATE_WRITE_PATHS) {
    scopes.push({
      interface: 'Records',
      method: 'Write',
      module: BRIAND_PRIVATE_PROTOCOL_URI,
      modulePath: path,
    });
  }
  return scopes;
}

/**
 * Validates that a Key Locker `StaticCredentialBundle`'s `delegatedDwnSession` and `allowedProtocols`
 * strictly satisfy the least-privilege allowlist. Fails closed if `delegateGrants` is missing or empty.
 */
export function validateKeyLockerDelegatedScope(
  delegatedDwnSession: Record<string, unknown>,
  allowedProtocols: readonly string[],
): KeyLockerScopeValidationResult {
  for (const uri of allowedProtocols) {
    const normalized = normalizeStrictModuleUri(uri);
    if (!normalized || FORBIDDEN_MODULES.has(normalized)) {
      return {
        ok: false,
        code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
        reason: `allowedProtocols contains invalid or forbidden module "${String(uri)}".`,
      };
    }
  }
  const scopeProtocols = delegatedDwnSession.scopeProtocols;
  if (Array.isArray(scopeProtocols)) {
    for (const uri of scopeProtocols) {
      const normalized = normalizeStrictModuleUri(uri);
      if (!normalized || FORBIDDEN_MODULES.has(normalized)) {
        return {
          ok: false,
          code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
          reason: `delegatedDwnSession.scopeProtocols contains invalid or forbidden module "${String(uri)}".`,
        };
      }
    }
  }
  const moduleRequests = delegatedDwnSession.moduleRequests;
  if (moduleRequests !== undefined) {
    if (!Array.isArray(moduleRequests)) {
      return {
        ok: false,
        code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
        reason: 'moduleRequests must be an array when provided.',
      };
    }
    for (const req of moduleRequests) {
      if (!req || typeof req !== 'object') {
        return {
          ok: false,
          code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
          reason: 'moduleRequests contains a malformed entry.',
        };
      }
      const rec = req as Record<string, unknown>;
      const modDef = rec.module as Record<string, unknown> | undefined;
      const rawModUri =
        typeof modDef?.module === 'string'
          ? modDef.module
          : typeof modDef?.protocol === 'string'
            ? modDef.protocol
            : typeof rec.module === 'string'
              ? rec.module
              : '';
      const modUri = normalizeStrictModuleUri(rawModUri);
      const perms = Array.isArray(rec.permissions) ? rec.permissions : [];
      if (!modUri || FORBIDDEN_MODULES.has(modUri)) {
        return {
          ok: false,
          code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
          reason: `moduleRequests contains disallowed or missing module URI "${rawModUri}".`,
        };
      }
      for (const perm of perms) {
        if (typeof perm !== 'string' || !ALLOWED_MODULE_REQUEST_PERMISSIONS.has(perm)) {
          return {
            ok: false,
            code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
            reason: `moduleRequests contains disallowed permission "${String(perm)}" on "${modUri}".`,
          };
        }
        if (perm === 'write' && modUri !== BRIAND_PRIVATE_PROTOCOL_URI) {
          return {
            ok: false,
            code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
            reason: `moduleRequests must not request write permission on user collection "${modUri}".`,
          };
        }
      }
    }
  }
  const delegateGrants = delegatedDwnSession.delegateGrants;
  if (!Array.isArray(delegateGrants) || delegateGrants.length === 0) {
    return {
      ok: false,
      code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
      reason:
        'Key Locker bundles must include explicit, non-empty delegateGrants matching the least-privilege allowlist.',
    };
  }
  for (const grant of delegateGrants) {
    const scope = extractGrantScope(grant);
    if (!scope) {
      return {
        ok: false,
        code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
        reason: 'delegateGrants contains an unreadable or shadowed grant scope.',
      };
    }
    const checked = isGrantScopeAllowedForKeyLocker(scope);
    if (!checked.allowed) {
      return { ok: false, code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE', reason: checked.reason };
    }
  }
  return { ok: true };
}

/**
 * Verifies that a Key Locker enrollment session uses a dedicated `delegateDid` (distinct from the
 * interactive browser's `delegateDid`) and satisfies the strict least-privilege grant allowlist.
 * Never silently strips grants from an over-privileged delegate.
 */
export function assertDedicatedKeyLockerDelegateSession(
  session: Record<string, unknown>,
  allowedProtocols: readonly string[],
  interactiveDelegateDid?: string,
): KeyLockerScopeValidationResult {
  const portable = session.delegatePortableDid as { uri?: unknown } | undefined;
  const delegateUri = typeof portable?.uri === 'string' ? portable.uri.trim() : '';
  if (!delegateUri) {
    return {
      ok: false,
      code: 'SCOPE_EXCEEDS_LEAST_PRIVILEGE',
      reason: 'Key Locker session must include delegatePortableDid.uri.',
    };
  }
  if (interactiveDelegateDid !== undefined) {
    const trimmedInteractive = interactiveDelegateDid.trim();
    if (!trimmedInteractive) {
      return {
        ok: false,
        code: 'SHARED_DELEGATE_FORBIDDEN',
        reason: 'interactiveDelegateDid must be a non-empty DID when asserting dedicated Key Locker separation.',
      };
    }
    if (delegateUri === trimmedInteractive) {
      return {
        ok: false,
        code: 'SHARED_DELEGATE_FORBIDDEN',
        reason:
          'Key Locker must use a dedicated delegateDid approved with narrow grants — reusing the interactive browser delegateDid allows re-fetching broader grants from the owner DWN.',
      };
    }
  }
  return validateKeyLockerDelegatedScope(session, allowedProtocols);
}

/**
 * Hard in-enclave runtime guard enforced on every DWN operation during unattended Key Locker wakes:
 * permits reads plus `commit` writes ONLY to `briand-private/v1` paths `catalog`, `review`, `memory`, and `trace`.
 * Expects confidential `briand/v1 -> briand-private/v1` remapping to happen before this check.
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
    op.module === BRIAND_PRIVATE_PROTOCOL_URI &&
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
