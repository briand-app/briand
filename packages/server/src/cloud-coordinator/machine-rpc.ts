import { randomUUID } from 'node:crypto';
import { sha256BodyHex, signSplitPlaneAssertion, type GatewayToMachineClaims } from '@briand/shared/split-plane-auth';
import { TRANSPORT_REASONS } from '../error-origin.js';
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
  const bodySha256 = await sha256BodyHex(bodyStr);
  const nowSec = Math.floor(Date.now() / 1000);
  const claims: GatewayToMachineClaims = {
    purpose: 'enbox-gateway-to-machine-v1',
    iss: 'enbox-gateway',
    aud: machine.machineId,
    ownerDid: accountId,
    ownerDidHash: fullOwnerHash(accountId),
    tier: ledgerMachine?.tier ?? 'starter',
    method,
    path,
    bodySha256,
    iat: nowSec,
    exp: nowSec + 120,
    jti: randomUUID(),
  };
  const token = await signSplitPlaneAssertion(claims, keys.privateKey);
  // Without a deadline of its own this waits out the HTTP client's five minutes when a machine stops answering.
  const deadline = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let json: Record<string, any>;
  try {
    res = await ctx.getFetch()(`${machine.internalUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      ...(hasBody ? { body: bodyStr } : {}),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    json = (await res.json()) as Record<string, any>;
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
