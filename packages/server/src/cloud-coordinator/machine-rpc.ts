import { TRANSPORT_REASONS } from '../error-origin.js';
import { signGatewayToMachineHeaders } from '../gateway-machine-auth.js';
import type { ProvisionedMachine } from '../machine-provisioner.js';
import {
  fullOwnerHash,
  MACHINE_OP_DELEGATED_SESSION,
  MACHINE_OP_PURGE,
  type MachineRpcContext,
  type QueuedDelegatedSession,
  type QueuedPurge,
} from './types.js';

export async function sendSignedMachineRequest<T>(
  ctx: MachineRpcContext,
  accountId: string,
  machine: ProvisionedMachine,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs = 120_000,
): Promise<T> {
  if (!machine.internalUrl) {
    throw new Error(`Worker Machine ${machine.machineId} does not expose an internalUrl while ${machine.state}.`);
  }
  const keys = await ctx.gatewayKeysPromise;
  const ledgerMachine = ctx.fleetLedger.getMachine(accountId);
  const hasBody = method === 'POST' || method === 'DELETE';
  const bodyStr = hasBody ? JSON.stringify(body ?? {}) : '';
  const headers = await signGatewayToMachineHeaders({
    machineId: machine.machineId,
    ownerDid: accountId,
    ownerDidHash: fullOwnerHash(accountId),
    tier: ledgerMachine?.tier ?? 'starter',
    method,
    path,
    body: bodyStr,
    privateKey: keys.privateKey,
    ttlSeconds: 120,
  });
  // Without a deadline of its own this waits out the HTTP client's five minutes when a machine stops answering.
  const deadline = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let text: string;
  try {
    res = await ctx.getFetch()(`${machine.internalUrl}${path}`, {
      method,
      headers,
      ...(hasBody ? { body: bodyStr } : {}),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    text = await res.text();
  } catch (error) {
    if (signal?.aborted) throw error;
    // Whatever the reason, the machine can no longer be taken on trust: the next request checks it properly.
    ctx.verifiedAwake.delete(accountId);
    if (deadline.aborted) {
      console.warn(JSON.stringify({ event: 'worker_request_timeout', path, ms: timeoutMs }));
      throw Object.assign(new Error('Briand’s worker for your account did not answer in time. Try again.'), {
        status: 504,
        code: 'WORKER_TIMEOUT',
      });
    }
    // A refused or reset connection: the machine was not reachable at all.
    if (error instanceof TypeError) {
      throw Object.assign(new Error('Briand’s worker for your account could not be reached. Try again.'), {
        status: 503,
        code: 'WORKER_UNREACHABLE',
        cause: error,
      });
    }
    throw error;
  }
  let json: Record<string, any> | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      json = parsed as Record<string, any>;
    }
  } catch {
    json = undefined;
  }
  if (!json) {
    ctx.verifiedAwake.delete(accountId);
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      throw Object.assign(new Error('Briand’s worker for your account could not be reached. Try again.'), {
        status: res.status === 504 ? 504 : 503,
        code: res.status === 504 ? 'WORKER_TIMEOUT' : 'WORKER_UNREACHABLE',
      });
    }
    throw Object.assign(
      new Error(`Worker Machine request ${method} ${path} returned an invalid response (${res.status}).`),
      { status: res.status >= 400 && res.status <= 599 ? res.status : 502, code: 'WORKER_INVALID_RESPONSE' },
    );
  }
  // It answered, so it is up: keep trusting it through a burst of requests.
  if (ctx.verifiedAwake.has(accountId)) ctx.verifiedAwake.set(accountId, Date.now());
  if (!res.ok || json.ok === false) {
    const err = new Error(
      String(json.error ?? `Worker Machine request ${method} ${path} failed (${res.status}).`),
    ) as Error & {
      status?: number;
      code?: string;
      verification?: unknown;
    };
    err.status = res.status;
    if (typeof json.code === 'string') err.code = json.code;
    if (json.verification && typeof json.verification === 'object') err.verification = json.verification;
    // Where in the worker an unexpected error came from (a place, never its text).
    if (typeof json.at === 'string') (err as { workerAt?: string }).workerAt = json.at.slice(0, 80);
    if (Array.isArray(json.transport)) {
      (err as { transport?: string[] }).transport = json.transport.filter((reason: unknown): reason is string =>
        (TRANSPORT_REASONS as readonly unknown[]).includes(reason),
      );
    }
    throw err;
  }
  return json as T;
}

export async function syncStateToAwakeMachine(
  ctx: MachineRpcContext,
  accountId: string,
  machine: ProvisionedMachine,
): Promise<void> {
  if (!machine.internalUrl) return;

  // Deliver queued operations in order (evictions strictly before stores so archived
  // revoked delegates are cleared first); each is removed only after the machine accepts it,
  // so a failure mid-sync leaves the remainder queued for the next wake.
  const sessionOps = ctx.fleetLedger.listMachineOps<QueuedDelegatedSession | { contextId: string; evict: true }>(
    accountId,
    MACHINE_OP_DELEGATED_SESSION,
  );
  const orderedSessionOps = [
    ...sessionOps.filter(op => 'evict' in op.payload),
    ...sessionOps.filter(op => !('evict' in op.payload)),
  ];
  for (const op of orderedSessionOps) {
    try {
      await sendSignedMachineRequest(
        ctx,
        accountId,
        machine,
        'evict' in op.payload ? 'DELETE' : 'POST',
        '/internal/worker/dwn/delegated-session',
        op.payload,
      );
      ctx.fleetLedger.deleteMachineOp(op.opId);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 400 || status === 403 || status === 409) {
        ctx.fleetLedger.deleteMachineOp(op.opId);
        console.warn(JSON.stringify({ event: 'machine_op_dropped', kind: MACHINE_OP_DELEGATED_SESSION, status }));
        continue;
      }
      throw error;
    }
  }

  for (const op of ctx.fleetLedger.listMachineOps<QueuedPurge>(accountId, MACHINE_OP_PURGE)) {
    try {
      await sendSignedMachineRequest(ctx, accountId, machine, 'POST', '/internal/worker/purge', op.payload);
      ctx.fleetLedger.deleteMachineOp(op.opId);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 400 || status === 403 || status === 409) {
        ctx.fleetLedger.deleteMachineOp(op.opId);
        console.warn(JSON.stringify({ event: 'machine_op_dropped', kind: MACHINE_OP_PURGE, status }));
        continue;
      }
      throw error;
    }
  }

  ctx.syncedAwakeMachines.add(accountId);
}
