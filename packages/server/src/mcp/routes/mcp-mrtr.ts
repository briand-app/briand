import { createHash } from 'node:crypto';
import { type ConnectorRegistrationEntry, connectorLineageGeneration } from '@briand/shared/capability-contract';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { Response } from 'express';
import type { RegisteredOAuthClient } from '../../wallet-oauth/connect-controller.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { type MemoryMcpServer, UI_CARD_TOOLS } from '../mcp-server.js';
import { buildElicitationInputRequests, signMrtrRequestState, verifyMrtrRequestState } from '../mcp-tasks.js';
import { resultText } from '../presentation.js';
import type { RemoteMcpBridgeRegistry, RemoteMcpRouterOptions } from './registry.js';
import type { buildMcpServerInfo } from './shared.js';

export interface McpRpcCallContext {
  readonly res: Response;
  readonly options: RemoteMcpRouterOptions;
  readonly oauthIssuer: OAuthIssuer;
  readonly registry: RemoteMcpBridgeRegistry;
  readonly mcpServer: MemoryMcpServer;
  readonly connectorEntry: ConnectorRegistrationEntry;
  readonly registeredClient: RegisteredOAuthClient | undefined;
  readonly expectedGrantGeneration: number;
  readonly grantedScopes: string[];
  readonly baseUrl: string;
  readonly stateless: boolean;
  readonly requestId: string | number | null;
  readonly params: Record<string, unknown>;
  readonly clientCapabilities: Record<string, unknown>;
  readonly serverInfo: ReturnType<typeof buildMcpServerInfo>;
  readonly reply: (result: Record<string, unknown>) => Response;
}

interface MrtrContinuationMeta {
  lineage: number;
  inputDigest: string;
  continuationKey: string;
}

type StoredContinuation = NonNullable<ReturnType<RemoteMcpBridgeRegistry['staging']['getInputContinuation']>>;

function deriveDecisionDescriptor(resObj: Record<string, unknown>): {
  decisionType: string;
  decisionRound: string;
} {
  if (resObj.status === 'waiting_permission') {
    return { decisionType: 'permission', decisionRound: canonicalJson(resObj.permissionRequest ?? 'renew') };
  }
  if (isRecord(resObj.moduleProposal)) {
    const mp = resObj.moduleProposal;
    return {
      decisionType: 'module_proposal',
      decisionRound: `${String(mp.proposalId ?? '')}:${String(mp.revision ?? '')}:${String(mp.proposalHash ?? '')}:${String(mp.contractHash ?? '')}`,
    };
  }
  if (Array.isArray(resObj.sharingApprovals)) {
    return { decisionType: 'sharing', decisionRound: resObj.sharingApprovals.map(String).join(',') };
  }
  if (typeof resObj.question === 'string') {
    return {
      decisionType: 'clarification',
      decisionRound: `${String(resObj.questionRound ?? 1)}:${createHash('sha256').update(resObj.question).digest('hex').slice(0, 16)}`,
    };
  }
  return { decisionType: 'review', decisionRound: String(resObj.approvalUrl ?? '') };
}

export function computeMrtrContinuation(
  connectorEntry: ConnectorRegistrationEntry,
  toolName: string,
  toolArgs: Record<string, unknown>,
): MrtrContinuationMeta {
  const lineage = connectorLineageGeneration(connectorEntry);
  const inputDigest = createHash('sha256').update(canonicalJson(toolArgs)).digest('hex');
  const continuationKey = createHash('sha256')
    .update(
      canonicalJson({
        ownerDid: connectorEntry.ownerDid,
        actorSpiffeId: connectorEntry.spiffeId,
        grantGeneration: lineage,
        toolName,
        inputDigest,
      }),
    )
    .digest('hex');
  return { lineage, inputDigest, continuationKey };
}

async function resolveClarificationContinuation(
  rpc: McpRpcCallContext,
  continuationKey: string,
  stored: StoredContinuation,
  answerResp: unknown,
  callJobStatus: (jobId: string) => Promise<Record<string, unknown>>,
  replyOutcome: (outcome: Record<string, unknown>) => Response,
): Promise<Response> {
  if (stored.status === 'accepted' && stored.outcome) {
    return replyOutcome(stored.outcome);
  }
  const live = await callJobStatus(stored.jobId);
  const liveDecision = deriveDecisionDescriptor(live);
  if (
    String(live.status ?? '') !== 'waiting_review' ||
    liveDecision.decisionType !== stored.decisionType ||
    liveDecision.decisionRound !== stored.decisionRound
  ) {
    return replyOutcome({
      ...live,
      staleContinuation: true,
      message: 'The pending question changed before this response arrived. Review the updated request in Briand.',
    });
  }
  const roundPart = Number(stored.decisionRound.split(':')[0]);
  const expectedRound = Number.isInteger(roundPart) && roundPart > 0 ? roundPart : undefined;
  const expectedQuestion = typeof live.question === 'string' && live.question.trim() ? live.question.trim() : undefined;
  await rpc.mcpServer.updateTask(
    stored.jobId,
    { answer: answerResp },
    {
      expectedGrantGeneration: rpc.expectedGrantGeneration,
      grantedScopes: rpc.grantedScopes,
      ...(expectedRound !== undefined ? { expectedRound } : {}),
      ...(expectedQuestion ? { expectedQuestion } : {}),
    },
  );
  const refreshed = await callJobStatus(stored.jobId);
  rpc.registry.staging.settleInputContinuation(continuationKey, 'accepted', refreshed);
  return replyOutcome(refreshed);
}

async function resolveApprovalContinuation(
  rpc: McpRpcCallContext,
  continuationKey: string,
  stored: StoredContinuation,
  action: string,
  callJobStatus: (jobId: string) => Promise<Record<string, unknown>>,
  replyOutcome: (outcome: Record<string, unknown>) => Response,
): Promise<Response> {
  if ((stored.status === 'declined' || stored.status === 'cancelled') && stored.outcome) {
    return replyOutcome(stored.outcome);
  }
  if (action === 'decline' || action === 'cancel') {
    const live = await callJobStatus(stored.jobId);
    const declinedOutcome: Record<string, unknown> = {
      ...live,
      declinedPrompt: true,
      message:
        'Approval prompt closed. The unsettled request remains visible in Briand Inbox until you approve or cancel it.',
    };
    rpc.registry.staging.settleInputContinuation(
      continuationKey,
      action === 'cancel' ? 'cancelled' : 'declined',
      declinedOutcome,
    );
    return replyOutcome(declinedOutcome);
  }
  if (stored.status === 'accepted' && stored.outcome) {
    return replyOutcome(stored.outcome);
  }

  const live = await callJobStatus(stored.jobId);
  const liveStatus = String(live.status ?? '');
  if (liveStatus === 'waiting_permission' || liveStatus === 'waiting_review') {
    const liveDecision = deriveDecisionDescriptor(live);
    const stale =
      liveDecision.decisionType !== stored.decisionType || liveDecision.decisionRound !== stored.decisionRound;
    return replyOutcome(
      stale
        ? {
            ...live,
            staleContinuation: true,
            message: 'The pending request changed before this response arrived. Review the updated request in Briand.',
          }
        : {
            ...live,
            pendingOwnerDecision: true,
          },
    );
  }

  if (['succeeded', 'failed', 'cancelled'].includes(liveStatus)) {
    rpc.registry.staging.settleInputContinuation(continuationKey, 'accepted', live);
  }
  return replyOutcome(live);
}

/**
 * Plan 05 / 2026-07-28 MRTR: Verify signed requestState when supplied and resolve inputResponses
 * BEFORE invoking the original tool so approvals never silently re-run side-effecting tools.
 * Caller (`handleToolsCall`) wraps this in its error-mapping `try/catch`.
 */
export async function handleMrtrInputResponses(
  rpc: McpRpcCallContext,
  toolName: string,
  continuation: MrtrContinuationMeta,
  signal: AbortSignal,
): Promise<Response> {
  const { oauthIssuer, registry, mcpServer, connectorEntry, expectedGrantGeneration, grantedScopes, params, reply } =
    rpc;
  const { lineage, continuationKey } = continuation;
  const uiCard = UI_CARD_TOOLS.has(toolName);
  const replyOutcome = (outcome: Record<string, unknown>) =>
    reply({
      content: [{ type: 'text', text: resultText(outcome, { uiCard }) }],
      structuredContent: outcome,
    });
  const callJobStatus = (jobId: string) =>
    mcpServer.callTool('job_status', { jobId, waitSeconds: 0 }, { expectedGrantGeneration, grantedScopes, signal });

  const mrtrSecret = oauthIssuer.deriveSecret('briand-mcp-mrtr-state-v1');
  let verifiedState: ReturnType<typeof verifyMrtrRequestState>;
  if (params.requestState !== undefined) {
    verifiedState = verifyMrtrRequestState(mrtrSecret, params.requestState);
    if (!verifiedState || verifiedState.continuationKey !== continuationKey) {
      return reply({
        isError: true,
        content: [{ type: 'text', text: 'This continuation state is invalid or no longer matches the request.' }],
        structuredContent: { error: 'STALE_CONTINUATION', message: 'Invalid or mismatched requestState.' },
      });
    }
  }
  const answerResp = isRecord(params.inputResponses) ? params.inputResponses.answer : undefined;
  const approveResp =
    isRecord(params.inputResponses) && isRecord(params.inputResponses.approve)
      ? params.inputResponses.approve
      : undefined;
  const action =
    typeof approveResp?.action === 'string'
      ? approveResp.action
      : isRecord(answerResp) && typeof answerResp.action === 'string'
        ? answerResp.action
        : 'accept';
  const stored = registry.staging.getInputContinuation(continuationKey);
  if (
    !stored ||
    stored.ownerDid !== connectorEntry.ownerDid ||
    stored.actorSpiffeId !== connectorEntry.spiffeId ||
    stored.grantGeneration !== lineage ||
    (verifiedState &&
      (verifiedState.jobId !== stored.jobId ||
        verifiedState.decisionType !== stored.decisionType ||
        verifiedState.decisionRound !== stored.decisionRound))
  ) {
    if (action === 'decline' || action === 'cancel') {
      const declined = {
        status: 'declined',
        declinedPrompt: true,
        message: 'Approval prompt closed. Any pending request remains available in Briand Inbox.',
      };
      return reply({
        content: [{ type: 'text', text: declined.message }],
        structuredContent: declined,
      });
    }
    return reply({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'This approval continuation is no longer active. Check job_status or open the approval link in Briand.',
        },
      ],
      structuredContent: {
        error: 'STALE_CONTINUATION',
        message: 'This approval continuation is no longer active.',
      },
    });
  }

  if (
    answerResp !== undefined &&
    stored.decisionType === 'clarification' &&
    action !== 'decline' &&
    action !== 'cancel'
  ) {
    return resolveClarificationContinuation(rpc, continuationKey, stored, answerResp, callJobStatus, replyOutcome);
  }

  return resolveApprovalContinuation(rpc, continuationKey, stored, action, callJobStatus, replyOutcome);
}

/**
 * A client that can prompt via URL or form elicitation gets MRTR input_required with signed requestState.
 * Never prompt the owner for operator-only waiting_configuration states.
 */
export function maybeBuildElicitationResponse(
  rpc: McpRpcCallContext,
  toolName: string,
  continuation: MrtrContinuationMeta,
  output: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const { oauthIssuer, registry, connectorEntry, stateless, clientCapabilities, requestId } = rpc;
  const urlElicitation = isRecord(clientCapabilities.elicitation) && isRecord(clientCapabilities.elicitation.url);
  const formElicitation = isRecord(clientCapabilities.elicitation) && isRecord(clientCapabilities.elicitation.form);
  if (
    !stateless ||
    (!urlElicitation && !formElicitation) ||
    typeof output.jobId !== 'string' ||
    output.status === 'waiting_configuration'
  ) {
    return undefined;
  }
  const inputRequests = buildElicitationInputRequests(output, {
    allowForm: formElicitation,
    allowUrl: urlElicitation,
  });
  if (!inputRequests) return undefined;

  const decision = deriveDecisionDescriptor(output);
  registry.staging.saveInputContinuation({
    continuationKey: continuation.continuationKey,
    ownerDid: connectorEntry.ownerDid,
    actorSpiffeId: connectorEntry.spiffeId,
    grantGeneration: continuation.lineage,
    toolName,
    inputDigest: continuation.inputDigest,
    jobId: output.jobId,
    decisionType: decision.decisionType,
    decisionRound: decision.decisionRound,
  });
  const mrtrSecret = oauthIssuer.deriveSecret('briand-mcp-mrtr-state-v1');
  const requestState = signMrtrRequestState(mrtrSecret, {
    continuationKey: continuation.continuationKey,
    jobId: output.jobId,
    decisionType: decision.decisionType,
    decisionRound: decision.decisionRound,
  });
  return {
    jsonrpc: '2.0',
    id: requestId,
    result: {
      resultType: 'input_required',
      requestState,
      inputRequests,
    },
  };
}
