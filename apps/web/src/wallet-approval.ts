import type { ConnectHandler } from '@enbox/auth';
import { getPendingRedirectConnectType } from '@enbox/browser';
import { stripModuleAgentGuidance } from '@briand/shared/module-directory';

/**
 * Secondary approvals: the wallet requests Briand makes after the first connect, to use another
 * collection, to save where it could only read, or to renew access. The first connect keeps the
 * Enbox SDK's standard modal; these get Briand's own dialog, which says what is being asked and
 * why, and still offers both ways to approve (a wallet window in this browser, or a QR code with
 * 3-symbol verification).
 */

/** Why Briand is asking, in the user's terms: what they said, or what the approval is for. */
export interface ApprovalReason {
  said?: string;
  purpose?: string;
}

/** What the next wallet request changes: newly requested collections, and whether it renews access. */
export interface ApprovalScope {
  renewing: boolean;
  added: string[];
}

export interface WalletSettings {
  appName: string;
  appIcon: string;
  walletUrl: string;
  relayWalletPath: string;
}

const reasonStack: Array<{ token: symbol; reason: ApprovalReason | undefined }> = [];
let scope: ApprovalScope | undefined;
let starterHandoffToken: string | undefined;

function currentApprovalReason(): ApprovalReason | undefined {
  for (let i = reasonStack.length - 1; i >= 0; i--) {
    if (reasonStack[i]!.reason !== undefined) return reasonStack[i]!.reason;
  }
  return undefined;
}

/** Runs `work` with a reason the approval dialog shows if `work` asks the wallet for anything. */
export async function withApprovalReason<T>(next: ApprovalReason | undefined, work: () => Promise<T>): Promise<T> {
  const token = Symbol('approval-reason');
  reasonStack.push({ token, reason: next });
  try {
    return await work();
  } finally {
    const idx = reasonStack.findIndex(entry => entry.token === token);
    if (idx >= 0) reasonStack.splice(idx, 1);
  }
}

/** Set by the wallet client right before it asks the wallet, since only it knows what is new. */
export function describeNextApproval(next: ApprovalScope) {
  scope = next;
}

/** Sets the starter storage handoff token passed via `?st=` on phone/cross-device initial connect. */
export function setStarterHandoffToken(token: string | undefined) {
  starterHandoffToken = token?.trim() || undefined;
}

/** Returns the active starter storage handoff token (if set for initial connect). */
export function getStarterHandoffToken(): string | undefined {
  return starterHandoffToken;
}

export function secondaryApprovals(initial: ConnectHandler, wallet: WalletSettings): ConnectHandler {
  return {
    async requestAccess(params) {
      const next = scope;
      scope = undefined;
      const handoff = starterHandoffToken;
      // Keep Connect permission JWE payloads compact: wallets display title/description, not agentGuidance.
      const permissionRequests = params.permissionRequests.map(request => ({
        ...request,
        moduleDefinition: stripModuleAgentGuidance(request.moduleDefinition),
      }));
      const nextParams = { ...params, permissionRequests };
      const isRefresh = params.requestType === 'refresh' && Boolean(params.delegatePortableDid);
      const pendingRedirect = getPendingRedirectConnectType();
      if (pendingRedirect === (isRefresh ? 'refresh' : 'connect')) {
        return initial.requestAccess(nextParams);
      }
      if (!isRefresh && !handoff) return initial.requestAccess(nextParams);
      const { requestWalletApproval } = await import('./wallet/WalletApprovalDialog');
      return requestWalletApproval({
        ...wallet,
        permissionRequests,
        delegatePortableDid: params.delegatePortableDid,
        expectedProviderDid: params.expectedProviderDid,
        requestType: isRefresh ? 'refresh' : undefined,
        starterHandoffToken: isRefresh ? undefined : handoff,
        renewing: isRefresh ? (next?.renewing ?? true) : false,
        added: isRefresh ? (next?.added ?? []) : [],
        reason: currentApprovalReason(),
      });
    },
  };
}
