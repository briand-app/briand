import { Router, type Request, type Response, type NextFunction } from 'express';
import { FLEET_TIERS } from '@briand/shared/fleet-tiers';
import { isRecord as object } from '@briand/shared/record-schema';
import type { CloudCoordinator } from './cloud-coordinator.js';
import type { InferenceAuth } from './inference-auth.js';
import { TurnError } from './inference-turns.js';

const exact = (value: Record<string, unknown>, keys: string[]) => {
  if (Object.keys(value).some(key => !keys.includes(key))) {
    throw new TurnError(400, 'Unsupported fleet request fields.');
  }
};

const text = (value: unknown, label: string, max = 4000): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new TurnError(400, `${label} must contain 1–${max} characters.`);
  }
  return value.trim();
};

const slotParam = (raw: unknown): number => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new TurnError(400, 'Lot slot index must be an integer between 1 and 100.');
  }
  return n;
};

export function createFleetRouter(options: { auth: InferenceAuth; coordinator: CloudCoordinator }): Router {
  const { auth, coordinator } = options;
  const router = Router();

  // Worker tasks, workflows, capabilities, schedules and triggers were retired.
  // Old clients get a clear answer instead of a 404.
  router.use((req, _res, next) => {
    const retired =
      /^\/(?:schedules|triggers|workflows|capabilities|tier|dwn-read-session)(?:\/|$)/i.test(req.path) ||
      (req.method.toUpperCase() === 'POST' &&
        /^\/(?:workers(?:\/[^/]+\/(?:grants|run))?|connectors)\/?$/i.test(req.path));
    if (retired)
      return next(
        new TurnError(
          410,
          'Worker tasks, workflows and triggers have been retired. Use background jobs and app refresh schedules.',
        ),
      );
    next();
  });
  router.use(async (req, _res, next) => {
    try {
      await auth.requireManagement(req);
      next();
    } catch (error) {
      next(error);
    }
  });

  const account = (req: Request): string => {
    const owner = auth.account(req);
    if (!owner) {
      throw new TurnError(401, 'Verify this browser’s account before accessing your Fleet.');
    }
    return owner;
  };

  router.get('/status', async (req, res, next) => {
    try {
      const accountId = account(req);
      const overview = await coordinator.getFleetOverview(accountId);
      res.json({ ...overview, tiers: Object.values(FLEET_TIERS) });
    } catch (error) {
      next(error);
    }
  });

  const handleMachinePower =
    (action: 'wake' | 'suspend') => async (req: Request, res: Response, next: NextFunction) => {
      try {
        const accountId = account(req);
        if (!object(req.body)) throw new TurnError(400, 'Request body must be a JSON object.');
        exact(req.body, []);
        const machine =
          action === 'wake' ? await coordinator.wakeMachine(accountId) : await coordinator.suspendMachine(accountId);
        const overview = await coordinator.getFleetOverview(accountId);
        res.json({ machine, overview });
      } catch (error) {
        next(error);
      }
    };

  router.post(['/wake', '/machine/wake'], handleMachinePower('wake'));
  router.post(['/suspend', '/machine/suspend'], handleMachinePower('suspend'));

  router.get(['/enclave-key', '/machine/enclave-key'], async (req, res, next) => {
    try {
      const accountId = account(req);
      const info = await coordinator.getMachineEnclavePublicKey(accountId);
      res.json(info);
    } catch (error) {
      next(error);
    }
  });

  router.get('/workers/:slotIndex', async (req, res, next) => {
    try {
      const accountId = account(req);
      const slotIndex = slotParam(req.params.slotIndex);
      const node = coordinator.getWorkerNodeState(accountId, slotIndex);
      res.json({ node });
    } catch (error) {
      if (error instanceof Error && /No worker is registered/.test(error.message)) {
        return next(new TurnError(404, error.message));
      }
      next(error);
    }
  });

  const handleVerdict = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const accountId = account(req);
      if (!object(req.body)) throw new TurnError(400, 'Request body must be a JSON object.');
      exact(req.body, ['slotIndex', 'verdict', 'status', 'committedRecordId', 'verifiedWorkerSignature']);
      const slotIndex = slotParam(req.params.slotIndex ?? req.body.slotIndex);
      const proposalId = text(req.params.proposalId, 'Proposal ID', 256);
      const verdictRaw = req.body.verdict ?? req.body.status;
      if (verdictRaw !== 'accepted' && verdictRaw !== 'rejected') {
        throw new TurnError(400, 'Proposal verdict must be accepted or rejected.');
      }
      const committedRecordId =
        req.body.committedRecordId !== undefined
          ? text(req.body.committedRecordId, 'Committed record ID', 256)
          : undefined;
      const verifiedWorkerSignature =
        typeof req.body.verifiedWorkerSignature === 'boolean' ? req.body.verifiedWorkerSignature : undefined;

      const proposal = await coordinator.verifyAndRecordProposalVerdict({
        accountId,
        slotIndex,
        proposalId,
        verdict: verdictRaw,
        committedRecordId,
        verifiedWorkerSignature,
      });
      const node = coordinator.getWorkerNodeState(accountId, slotIndex);
      const overview = await coordinator.getFleetOverview(accountId);
      res.json({ proposal, node, overview });
    } catch (error) {
      if (error instanceof Error && /not found|No worker is registered/.test(error.message)) {
        return next(new TurnError(404, error.message));
      }
      next(error);
    }
  };

  router.get('/proposals', async (req, res, next) => {
    try {
      const accountId = account(req);
      const proposals = await coordinator.listPendingProposals(accountId);
      res.json({ proposals });
    } catch (error) {
      next(error);
    }
  });

  router.post('/proposals/:proposalId/verdict', handleVerdict);
  router.post('/workers/:slotIndex/proposals/:proposalId/verdict', handleVerdict);

  router.post('/purge', async (req, res, next) => {
    try {
      const accountId = account(req);
      if (!object(req.body)) throw new TurnError(400, 'Request body must be a JSON object.');
      exact(req.body, ['recordIds', 'conversationIds']);
      if (!Array.isArray(req.body.recordIds) || req.body.recordIds.length > 200) {
        throw new TurnError(400, 'Provide an array of at most 200 record IDs to purge.');
      }
      const recordIds = req.body.recordIds.map(id => text(id, 'Record ID', 256));
      let conversationIds: string[] = [];
      if (req.body.conversationIds !== undefined) {
        if (!Array.isArray(req.body.conversationIds) || req.body.conversationIds.length > 50) {
          throw new TurnError(400, 'Provide an array of at most 50 conversation IDs to purge.');
        }
        conversationIds = req.body.conversationIds.map(id => text(id, 'Conversation ID', 256));
      }
      const purgeResult = coordinator.purgeForgetSetFromWorkers(accountId, { recordIds, conversationIds });
      const overview = await coordinator.getFleetOverview(accountId);
      res.json({ ...purgeResult, overview });
    } catch (error) {
      next(error);
    }
  });

  router.get('/connectors', async (req, res, next) => {
    try {
      const accountId = account(req);
      res.json({ connectors: coordinator.listConnectors(accountId) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/connectors/:clientId/revoke', async (req, res, next) => {
    try {
      const accountId = account(req);
      const clientId = text(req.params.clientId, 'Connector clientId', 128);
      const connector = coordinator.revokeConnector(accountId, clientId);
      res.json({ connector, connectors: coordinator.listConnectors(accountId) });
    } catch (error) {
      if (error instanceof Error && /not registered/.test(error.message)) {
        return next(new TurnError(404, error.message));
      }
      next(error);
    }
  });

  return router;
}
