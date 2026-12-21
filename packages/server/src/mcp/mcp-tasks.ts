import { createHmac, timingSafeEqual } from 'node:crypto';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { resultText, statusSentence } from './presentation.js';

export const MCP_TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const DEFAULT_MCP_TASK_TTL_MS = 3_600_000;

export type McpTaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

export type McpElicitationInputRequest =
  | {
      method: 'elicitation/create';
      params: {
        mode: 'url';
        url: string;
        message: string;
      };
    }
  | {
      method: 'elicitation/create';
      params: {
        mode: 'form';
        message: string;
        requestedSchema: {
          type: 'object';
          properties: Record<string, unknown>;
          required: string[];
        };
      };
    };

export interface McpTaskView {
  taskId: string;
  status: McpTaskStatus;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs: number;
  statusMessage?: string;
  inputRequests?: Record<string, McpElicitationInputRequest>;
  result?: {
    content: Array<{ type: 'text'; text: string }>;
    structuredContent: Record<string, unknown>;
  };
  error?: {
    code: number;
    message: string;
    data?: { errorCode?: string; retryable?: boolean };
  };
}

export function mapJobStatusToTaskStatus(job: Pick<BackgroundJob, 'status'>): McpTaskStatus {
  switch (job.status) {
    case 'queued':
    case 'running':
    case 'waiting_configuration':
      return 'working';
    case 'waiting_permission':
    case 'waiting_review':
      return 'input_required';
    case 'succeeded':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

export function buildElicitationInputRequests(
  presented: Record<string, unknown>,
  options: { allowForm?: boolean; allowUrl?: boolean } = {},
): Record<string, McpElicitationInputRequest> | undefined {
  const status = String(presented.status ?? '');
  if (status === 'waiting_configuration' || !['waiting_permission', 'waiting_review'].includes(status)) {
    return undefined;
  }
  const allowForm = options.allowForm !== false;
  const allowUrl = options.allowUrl !== false;
  const ownerOnlyDecision =
    status === 'waiting_permission' ||
    isRecord(presented.permissionRequest) ||
    Array.isArray(presented.reviewIds) ||
    isRecord(presented.moduleProposal) ||
    Array.isArray(presented.sharingApprovals);

  if (!ownerOnlyDecision && typeof presented.question === 'string' && presented.question.trim()) {
    if (allowForm) {
      return {
        answer: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: presented.question.trim(),
            requestedSchema: {
              type: 'object',
              properties: {
                answer: {
                  type: 'string',
                  description: 'Your reply to the app builder question.',
                },
              },
              required: ['answer'],
            },
          },
        },
      };
    }
    if (allowUrl && typeof presented.approvalUrl === 'string' && presented.approvalUrl.trim()) {
      return {
        approve: {
          method: 'elicitation/create',
          params: {
            mode: 'url',
            url: presented.approvalUrl,
            message: presented.question.trim(),
          },
        },
      };
    }
    return undefined;
  }

  if (allowUrl && typeof presented.approvalUrl === 'string' && presented.approvalUrl.trim()) {
    const headline = typeof presented.headline === 'string' && presented.headline.trim()
      ? `${presented.headline.trim()}. `
      : '';
    const detail = typeof presented.message === 'string' && presented.message.trim()
      ? presented.message.trim()
      : 'Approve this request in Briand.';
    return {
      approve: {
        method: 'elicitation/create',
        params: {
          mode: 'url',
          url: presented.approvalUrl,
          message: `${headline}${detail}`,
        },
      },
    };
  }
  return undefined;
}

export function projectJobToMcpTask(
  job: BackgroundJob,
  presented: Record<string, unknown>,
  options: { uiCard?: boolean; ttlMs?: number } = {},
): McpTaskView {
  const status = mapJobStatusToTaskStatus(job);
  const pollIntervalMs =
    status === 'working'
      ? 2_000
      : status === 'input_required'
        ? 5_000
        : 0;
  const statusMessage =
    typeof presented.message === 'string' && presented.message.trim()
      ? presented.message.trim()
      : statusSentence(job);

  const view: McpTaskView = {
    taskId: job.id,
    status,
    createdAt: job.createdAt,
    lastUpdatedAt: job.updatedAt,
    ttlMs: options.ttlMs ?? DEFAULT_MCP_TASK_TTL_MS,
    pollIntervalMs,
    statusMessage,
  };

  if (status === 'input_required') {
    const inputRequests = buildElicitationInputRequests(presented, { allowForm: true, allowUrl: true });
    if (inputRequests) view.inputRequests = inputRequests;
  } else if (status === 'completed') {
    view.result = {
      content: [{ type: 'text', text: resultText(presented, { uiCard: options.uiCard }) }],
      structuredContent: presented,
    };
  } else if (status === 'failed') {
    view.error = {
      code: -32000,
      message: job.error?.message || statusMessage || 'Background job failed.',
      ...(job.error?.code || job.error?.retryable !== undefined
        ? {
            data: {
              ...(job.error.code ? { errorCode: job.error.code } : {}),
              ...(job.error.retryable !== undefined ? { retryable: job.error.retryable } : {}),
            },
          }
        : {}),
    };
  }

  return view;
}

export interface MrtrRequestStatePayload {
  continuationKey: string;
  jobId: string;
  decisionType: string;
  decisionRound: string;
}

export function signMrtrRequestState(secret: string, payload: MrtrRequestStatePayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(`mrtr-v1:${encoded}`, 'utf8').digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyMrtrRequestState(secret: string, token: unknown): MrtrRequestStatePayload | undefined {
  if (typeof token !== 'string' || !token || token.length > 4096) return undefined;
  const dot = token.indexOf('.');
  if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) return undefined;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!encoded || !sig) return undefined;
  const expected = createHmac('sha256', secret).update(`mrtr-v1:${encoded}`, 'utf8').digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (
      typeof parsed.continuationKey !== 'string' ||
      typeof parsed.jobId !== 'string' ||
      typeof parsed.decisionType !== 'string' ||
      typeof parsed.decisionRound !== 'string'
    ) {
      return undefined;
    }
    return {
      continuationKey: parsed.continuationKey,
      jobId: parsed.jobId,
      decisionType: parsed.decisionType,
      decisionRound: parsed.decisionRound,
    };
  } catch {
    return undefined;
  }
}
