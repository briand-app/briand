import type { AttestationEvidenceBundle } from '@briand/shared/confidential-attestation';
import { decodeBase64Url } from '@briand/shared/confidential-channel';
import { computeWorkerOAuthApprovalChallenge, type WorkerOAuthApprovalPayload } from '@briand/shared/confidential-mcp';
import { buildPublicOAuthSetupBundle, resolveOwnerApprovedOAuthScopes } from '@briand/shared/oauth-mcp';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import express, { type Router } from 'express';
import { TurnError } from '../http-error.js';
import {
  assertConnectorModuleAccessAllowedByScopes,
  assertConnectorModuleGrantReady,
  buildConnectorImpacts,
  validateConnectorModuleAccessMap,
  validateConnectorModuleUri,
} from '../mcp/connector-helpers.js';
import type { BackgroundWorkspace } from '../workspace/index.js';
import {
  deriveConfidentialAccountId,
  deriveConfidentialWorkspaceId,
  normalizeConfidentialMemoryScopes,
  type ConfidentialConnectorStore,
} from './connector-store.js';

const DEFAULT_MCP_ORIGIN = 'https://private-mcp.briand.app';

/** Loopback Express router mounted at `/api/connectors` inside the confidential user worker. */
export function createConfidentialConnectorsRouter(options: {
  mcpOrigin?: string;
  nowMs?: () => number;
  getOwnerDid: () => string | undefined;
  getConnectorStore: () => ConfidentialConnectorStore | undefined;
  getWorkspace: () => BackgroundWorkspace | undefined;
  buildWorkerEvidence: (challengeB: string, pkB: string) => Promise<{ evidence: AttestationEvidenceBundle }>;
}): Router {
  const router = express.Router();
  const mcpOrigin = (options.mcpOrigin || DEFAULT_MCP_ORIGIN).replace(/\/+$/, '');
  const nowMs = options.nowMs ?? Date.now;
  const requireReady = () => {
    const ownerDid = options.getOwnerDid();
    const store = options.getConnectorStore();
    if (!ownerDid || !store) throw new TurnError(503, 'Confidential workspace connectors are not ready.');
    return { ownerDid, store };
  };

  router.get('/', async (req, res, next) => {
    try {
      const { ownerDid, store } = requireReady();
      const connectors = store.list();
      const workspace = options.getWorkspace();
      const impacts =
        req.query.connections === '1' ? await buildConnectorImpacts(workspace, ownerDid, connectors) : undefined;
      res.json({
        connectors,
        setup: buildPublicOAuthSetupBundle(mcpOrigin),
        ...(impacts ? { impacts } : {}),
        backgroundSync: Boolean(workspace),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:entryId/modules/grant', async (req, res, next) => {
    try {
      const { ownerDid, store } = requireReady();
      const entryId = String(req.params.entryId || '').trim();
      const body = isRecord(req.body) ? req.body : {};
      const entry = store.getByEntryId(entryId);
      if (!entry || entry.revokedAt) throw new TurnError(404, 'Active connector registration entry not found.');
      const patch = isRecord(body.moduleAccess)
        ? validateConnectorModuleAccessMap(body.moduleAccess)
        : validateConnectorModuleAccessMap({
            [validateConnectorModuleUri(body.module)]: body.access === undefined ? 'read' : body.access,
          });
      if (Object.keys(patch).length === 0) throw new TurnError(400, 'Choose a personal data collection to grant.');
      const workspace = options.getWorkspace();
      for (const [moduleUri, access] of Object.entries(patch)) {
        await assertConnectorModuleGrantReady(workspace, ownerDid, entry, moduleUri, access);
      }
      res.json({ connector: await store.grantModules(entryId, patch) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:entryId/modules/revoke', async (req, res, next) => {
    try {
      const { store } = requireReady();
      const body = isRecord(req.body) ? req.body : {};
      const rawList = Array.isArray(body.protocols)
        ? body.protocols
        : typeof body.module === 'string'
          ? [body.module]
          : [];
      const protocols = rawList
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0 && u.trim().length <= 1024)
        .map(u => u.trim());
      if (protocols.length === 0) throw new TurnError(400, 'Provide the module URI to revoke.');
      res.json({ connector: await store.revokeModules(String(req.params.entryId || '').trim(), protocols) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:entryId/revoke', async (req, res, next) => {
    try {
      const { store } = requireReady();
      const connector = await store.revokeConnector(String(req.params.entryId || '').trim());
      if (!connector) throw new TurnError(404, 'Connector registration entry not found.');
      res.json({ ok: true, connector });
    } catch (err) {
      next(err);
    }
  });

  router.post('/oauth/approve', async (req, res, next) => {
    try {
      const { ownerDid, store } = requireReady();
      const body = isRecord(req.body) ? req.body : {};
      const str = (k: string, max: number) => {
        const v = typeof body[k] === 'string' ? body[k].trim() : '';
        if (!v || v.length > max) throw new TurnError(400, `${k} is required.`);
        return v;
      };
      const transactionId = str('transactionId', 128);
      const clientId = str('clientId', 512);
      const clientName = str('clientName', 120);
      const approvalChallenge = str('approvalChallenge', 256);
      const mcpIngressPk = str('mcpIngressPk', 128);
      try {
        decodeBase64Url(mcpIngressPk, 32);
      } catch {
        throw new TurnError(400, 'mcpIngressPk must be a 32-byte base64url X25519 public key.');
      }
      const strArray = (v: unknown) =>
        Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0) : undefined;
      const requestedScopes = strArray(body.requestedScopes);
      const grantedScopes = strArray(body.grantedScopes) ?? [];
      if (!grantedScopes.length) throw new TurnError(400, 'Select at least one permission before approving.');
      if (requestedScopes !== undefined) {
        if (requestedScopes.length === 0) throw new TurnError(400, 'requestedScopes cannot be empty.');
        const allowedSet = new Set([...requestedScopes, 'offline_access']);
        if (grantedScopes.some(scope => !allowedSet.has(scope))) {
          throw new TurnError(400, 'Approved permissions must be a subset of requested permissions.');
        }
      }
      const resolvedGrantedScopes = resolveOwnerApprovedOAuthScopes({
        requestedScopes: requestedScopes ?? grantedScopes,
        ownerSelectedScopes: grantedScopes,
        interactiveConsent: true,
        createError: (msg, _code, status) => new TurnError(status, msg),
      });
      const moduleAccess = body.moduleAccess !== undefined ? validateConnectorModuleAccessMap(body.moduleAccess) : {};
      for (const access of Object.values(moduleAccess)) {
        assertConnectorModuleAccessAllowedByScopes(resolvedGrantedScopes, access);
      }
      const workspace = options.getWorkspace();
      for (const [moduleUri, access] of Object.entries(moduleAccess)) {
        await assertConnectorModuleGrantReady(
          workspace,
          ownerDid,
          { grantedScopes: resolvedGrantedScopes },
          moduleUri,
          access,
        );
      }

      const rawAllowedMemoryScopes = strArray(body.allowedMemoryScopes);
      const expectedMemoryScopes = normalizeConfidentialMemoryScopes(rawAllowedMemoryScopes, resolvedGrantedScopes);
      const prev = store.getByClientId(clientId);
      const expectedGrantGeneration = prev ? prev.grantGeneration + 1 : 1;
      const connector = await store.upsertOAuthConnector({
        clientId,
        clientName,
        ...(requestedScopes !== undefined ? { requestedScopes } : {}),
        grantedScopes: resolvedGrantedScopes,
        allowedMemoryScopes: rawAllowedMemoryScopes,
        moduleAccess,
        expectedGrantGeneration,
      });
      const actualScopesSorted = [...(connector.grantedScopes ?? [])].sort();
      const expectedScopesSorted = [...resolvedGrantedScopes].sort();
      const actualMemScopesSorted = [...connector.allowedMemoryScopes].sort();
      const expectedMemScopesSorted = [...expectedMemoryScopes].sort();
      const modulesMatch = Object.entries(moduleAccess).every(
        ([uri, level]) => connector.moduleAccess?.[uri] === level,
      );
      if (
        connector.revokedAt ||
        connector.grantGeneration !== expectedGrantGeneration ||
        connector.clientId !== clientId ||
        canonicalJson(actualScopesSorted) !== canonicalJson(expectedScopesSorted) ||
        canonicalJson(actualMemScopesSorted) !== canonicalJson(expectedMemScopesSorted) ||
        !modulesMatch
      ) {
        throw new TurnError(
          409,
          'Connector authorization changed concurrently in encrypted storage. Please refresh and approve again.',
        );
      }
      const approval: WorkerOAuthApprovalPayload = {
        v: 1,
        transactionId,
        workspaceId: deriveConfidentialWorkspaceId(ownerDid),
        accountId: deriveConfidentialAccountId(ownerDid),
        entryId: connector.entryId,
        clientId: connector.clientId,
        grantGeneration: connector.grantGeneration,
        grantedScopes: connector.grantedScopes ?? resolvedGrantedScopes,
        spiffeId: connector.spiffeId,
        issuedAtMs: nowMs(),
      };
      const boundChallenge = await computeWorkerOAuthApprovalChallenge(approvalChallenge, approval);
      const { evidence } = await options.buildWorkerEvidence(boundChallenge, mcpIngressPk);
      res.json({ approval, evidence, connector });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
