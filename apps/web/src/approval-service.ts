import { legacyReadBundle } from '@briand/shared/legacy-module-read';
import { computeMemoryRevisionFingerprint } from '@briand/shared/memory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { STARTER_MODULE_PACKS } from '@briand/shared/starter-protocols';
import { api, ApiError, clearInferenceSessionToken, type Memory } from './api';
import { browserData, browserProtocols } from './enbox-client';
import { formatProtocolLabel } from './format';
import { ensureGatewaySession } from './inference-auth';

export interface GatewayApiOptions {
  expectedOwner?: string;
  timeoutMs?: number;
  friendlyNetworkError?: boolean;
  requireConnectedPhase?: boolean;
  browserData?: {
    getSnapshot(): { phase: string; did?: string };
    localAccess?(expectedOwner?: string): Promise<any>;
  };
}

export async function gatewayApi<T>(
  path: string,
  init: RequestInit = {},
  expectedOwnerOrOptions?: string | GatewayApiOptions,
): Promise<T> {
  const opts: GatewayApiOptions =
    typeof expectedOwnerOrOptions === 'string'
      ? { expectedOwner: expectedOwnerOrOptions }
      : (expectedOwnerOrOptions ?? {});
  const dataClient = opts.browserData ?? browserData;
  const snap = dataClient.getSnapshot();
  const owner = opts.expectedOwner ?? snap.did;
  if (opts.requireConnectedPhase !== false) {
    if (snap.phase !== 'connected' || !snap.did || !dataClient.localAccess) {
      throw new Error('Connect your wallet before using workspace controls.');
    }
  } else if (!owner || !dataClient.localAccess) {
    throw new Error('Connect your wallet first.');
  }
  if (!owner || snap.did !== owner) throw new Error('The connected wallet changed.');
  const enbox = await dataClient.localAccess(owner);
  await ensureGatewaySession(enbox, { requireManagement: true });
  if (dataClient.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  const request: RequestInit & { timeoutMs?: number } = {
    ...init,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    headers: {
      ...Object.fromEntries(new Headers(init.headers).entries()),
      'X-Enbox-Owner': owner,
    },
  };
  const send = async () => {
    try {
      return await api<T>(path, request);
    } catch (error) {
      // The browser's own words for a dropped connection ("Failed to fetch") say nothing to the person waiting.
      if (opts.friendlyNetworkError && error instanceof TypeError) {
        throw new Error('Briand could not be reached. Check your connection and try again.', { cause: error });
      }
      throw error;
    }
  };
  try {
    return await send();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      clearInferenceSessionToken();
      await ensureGatewaySession(enbox, { requireManagement: true });
      if (dataClient.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      return send();
    }
    throw err;
  }
}

export async function resolveProtocolId(protocolUriOrId: string): Promise<string> {
  const catalog =
    PROTOCOL_CATALOG.find(item => item.definition.module === protocolUriOrId || item.id === protocolUriOrId) ??
    legacyReadBundle(protocolUriOrId);
  if (catalog) return catalog.id;
  const starter = STARTER_MODULE_PACKS.find(
    pack => pack.moduleUri === protocolUriOrId || pack.packId === protocolUriOrId,
  );
  if (starter) return starter.packId;
  const personal = (await browserProtocols.list()).find(
    item => item.protocol === protocolUriOrId || item.id === protocolUriOrId,
  );
  if (personal) return personal.id;
  throw new Error(
    `No matching definition for “${formatProtocolLabel(protocolUriOrId)}” was found in your module directory.`,
  );
}

export async function confirmStagedConnectorMemory(input: {
  ownerDid: string;
  proposalId: string;
  memory: Memory;
}): Promise<Memory> {
  const { ownerDid, proposalId, memory } = input;
  if (!ownerDid) {
    throw new Error('Connect your Enbox Wallet before approving connector suggestions.');
  }
  const existingMemories = await browserData.memories(ownerDid);
  // Plan 16: Recover cleanly from an interrupted verdict without creating a duplicate DWN memory.
  const alreadyCommitted = existingMemories.find(
    item => item.stagingProposalId === proposalId && item.status !== 'hidden',
  );
  let saved: Memory;
  if (alreadyCommitted) {
    saved = alreadyCommitted;
  } else {
    const predecessorId =
      typeof memory.supersedesId === 'string' && memory.supersedesId.trim() ? memory.supersedesId.trim() : undefined;
    if (predecessorId) {
      const predecessor = existingMemories.find(item => item.id === predecessorId);
      if (!predecessor || predecessor.status !== 'confirmed') {
        throw new Error(
          'The memory this correction updates has changed, been superseded, or is no longer active. Review the current memory before confirming.',
        );
      }
      if (memory.reviewedPredecessorVersion) {
        const computed = await computeMemoryRevisionFingerprint(predecessor.id, existingMemories);
        if (!computed || !computed.bounded || computed.fingerprint !== memory.reviewedPredecessorVersion) {
          throw new Error(
            'The memory this correction updates changed since it was proposed (for example after a merge, edit, or restore). Review the current memory before confirming.',
          );
        }
      }
    }
    const nowIso = new Date().toISOString();
    const nextData = {
      content: memory.content,
      category: memory.category || 'fact',
      kind: memory.kind || 'fact',
      ...(memory.slotKey ? { slotKey: memory.slotKey } : {}),
      ...(predecessorId ? { supersedesId: predecessorId } : {}),
      ...(memory.reviewedPredecessorVersion ? { reviewedPredecessorVersion: memory.reviewedPredecessorVersion } : {}),
      stagingProposalId: proposalId,
      status: 'confirmed',
      // Preserve external/agent provenance so connector-originated memories keep their recall weighting
      originClass: memory.originClass && memory.originClass !== 'user' ? memory.originClass : 'external',
      ...(memory.evidence ? { evidence: memory.evidence } : {}),
      validFrom: memory.validFrom || nowIso,
      ...(memory.provenance ? { provenance: memory.provenance } : {}),
      createdAt: memory.createdAt || nowIso,
      updatedAt: nowIso,
    };
    if (predecessorId) {
      const result = await browserData.supersedeMemory(predecessorId, nextData, ownerDid);
      saved = result.created;
    } else {
      saved = await browserData.createDurable<Memory>('memory', nextData, ownerDid);
    }
  }

  await gatewayApi(`/connectors/proposals/${encodeURIComponent(proposalId)}/verdict`, {
    method: 'POST',
    body: JSON.stringify({
      verdict: 'confirmed',
      committedRecordId: saved.id,
    }),
  });

  return saved;
}

function normalizeIsoCountry(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper)) return upper;
  const lower = trimmed.toLowerCase().replace(/\./g, '');
  const map: Record<string, string> = {
    'united states': 'US',
    'united states of america': 'US',
    usa: 'US',
    america: 'US',
    canada: 'CA',
    can: 'CA',
    'united kingdom': 'GB',
    uk: 'GB',
    'great britain': 'GB',
    england: 'GB',
    gbr: 'GB',
    australia: 'AU',
    aus: 'AU',
    israel: 'IL',
    isr: 'IL',
    germany: 'DE',
    deu: 'DE',
    france: 'FR',
    fra: 'FR',
  };
  return map[lower];
}

function normalizeIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const slashIso = trimmed.match(/^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/);
  if (slashIso) {
    return `${slashIso[1]}-${slashIso[2].padStart(2, '0')}-${slashIso[3].padStart(2, '0')}`;
  }
  const usSlash = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (usSlash) {
    const first = Number(usSlash[1]);
    const second = Number(usSlash[2]);
    const month = first > 12 ? second : first;
    const day = first > 12 ? first : second;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${usSlash[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return undefined;
}

function normalizeDraftForModule(
  detail: {
    paths?: Array<{ path: string; supported?: boolean; schema?: unknown }>;
  } | null,
  rawPath: string,
  rawData: Record<string, unknown>,
): { path: string; data: Record<string, unknown>; requiredList: string[]; hasNotes: boolean } {
  const paths = Array.isArray(detail?.paths) ? detail.paths : [];
  let path = (rawPath || '').trim() || 'item';
  if (paths.length > 0 && !paths.some(p => p.path === path)) {
    path = (paths.find(p => p.supported !== false) ?? paths[0]).path;
  }
  const pathDesc = paths.find(p => p.path === path);
  const schema =
    pathDesc?.schema && typeof pathDesc.schema === 'object' && !Array.isArray(pathDesc.schema)
      ? (pathDesc.schema as Record<string, unknown>)
      : undefined;
  const props =
    schema?.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : undefined;
  if (!props) {
    return { path, data: rawData, requiredList: [], hasNotes: false };
  }

  const data: Record<string, unknown> = { ...rawData };
  const pickString = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = data[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
    return undefined;
  };

  if ('fullName' in props && !data.fullName) {
    const combined = [pickString('givenName', 'firstName'), pickString('surname', 'familyName', 'lastName')]
      .filter(Boolean)
      .join(' ');
    const found = pickString('name', 'holderName', 'cardholderName') || combined;
    if (found) data.fullName = found;
  }
  if ('licenseNumber' in props && !data.licenseNumber) {
    const found = pickString('documentNumber', 'idNumber', 'number', 'dlNumber', 'docNumber');
    if (found) data.licenseNumber = found;
  }
  if ('documentNumber' in props && !data.documentNumber) {
    const found = pickString('licenseNumber', 'passportNumber', 'idNumber', 'number', 'dlNumber', 'docNumber');
    if (found) data.documentNumber = found;
  }
  if ('documentType' in props && !data.documentType) {
    const found = pickString('type', 'kind', 'category', 'class', 'licenseClass');
    if (found) data.documentType = found;
  }
  if ('licenseClass' in props && !data.licenseClass) {
    const found = pickString('class', 'documentType', 'category');
    if (found) data.licenseClass = found;
  }
  if ('issuingAuthority' in props && !data.issuingAuthority) {
    const found = pickString(
      'authority',
      'issuer',
      'issuingState',
      'issuingCountry',
      'issuingRegion',
      'state',
      'country',
      'jurisdiction',
    );
    if (found) data.issuingAuthority = found;
  }
  if ('issuingRegion' in props && !data.issuingRegion) {
    const found = pickString('state', 'province', 'region', 'jurisdiction', 'issuingState', 'issuingAuthority');
    if (found) data.issuingRegion = found;
  }
  if ('issuingCountry' in props) {
    const rawCountry = data.issuingCountry ?? data.country;
    const iso = normalizeIsoCountry(rawCountry);
    if (iso) {
      data.issuingCountry = iso;
    } else {
      if (typeof rawCountry === 'string' && rawCountry.trim() && 'issuingRegion' in props && !data.issuingRegion) {
        data.issuingRegion = rawCountry.trim();
      }
      delete data.issuingCountry;
    }
  }
  if ('dateOfBirth' in props && !data.dateOfBirth) {
    const found = pickString('dob', 'birthDate', 'birthdate');
    if (found) data.dateOfBirth = found;
  }
  if ('issueDate' in props && !data.issueDate) {
    const found = pickString('issuedOn', 'issuedDate', 'dateOfIssue');
    if (found) data.issueDate = found;
  }
  if ('issuedOn' in props && !data.issuedOn) {
    const found = pickString('issueDate', 'issuedDate', 'dateOfIssue');
    if (found) data.issuedOn = found;
  }
  if ('expiryDate' in props && !data.expiryDate) {
    const found = pickString('expirationDate', 'expiresOn', 'dateOfExpiry', 'validUntil');
    if (found) data.expiryDate = found;
  }
  if ('expiresOn' in props && !data.expiresOn) {
    const found = pickString('expiryDate', 'expirationDate', 'dateOfExpiry', 'validUntil');
    if (found) data.expiresOn = found;
  }
  if ('symbol' in props && !data.symbol) {
    const found = pickString('ticker', 'stock');
    if (found) data.symbol = found.toUpperCase();
  }
  if ('title' in props && !data.title) {
    const found = pickString('name', 'summary', 'subject', 'label');
    if (found) data.title = found;
  }

  const requiredList = Array.isArray(schema?.required) ? (schema.required as string[]) : [];

  for (const [k, propDef] of Object.entries(props)) {
    if (propDef?.format === 'date' && data[k] !== undefined) {
      const isoDate = normalizeIsoDate(data[k]);
      if (isoDate) {
        data[k] = isoDate;
      } else {
        delete data[k];
      }
      continue;
    }
    if (propDef?.type === 'string' && data[k] !== undefined && data[k] !== null) {
      let strVal: string | undefined;
      if (typeof data[k] === 'string') {
        strVal = data[k].trim();
      } else if (typeof data[k] === 'number' || typeof data[k] === 'boolean') {
        strVal = String(data[k]).trim();
      } else if (Array.isArray(data[k])) {
        strVal = data[k]
          .filter(v => v !== undefined && v !== null)
          .map(v => String(v).trim())
          .filter(Boolean)
          .join(', ');
      }
      if (!strVal) {
        if (!requiredList.includes(k)) delete data[k];
        continue;
      }
      if (typeof propDef.maxLength === 'number' && strVal.length > propDef.maxLength) {
        strVal = strVal.slice(0, propDef.maxLength);
      }
      if (typeof propDef.pattern === 'string') {
        try {
          const re = new RegExp(propDef.pattern);
          if (!re.test(strVal) && !requiredList.includes(k)) {
            delete data[k];
            continue;
          }
        } catch {
          /* ignore invalid regex */
        }
      }
      data[k] = strVal;
    }
  }

  if ('address' in props && props.address?.type === 'object') {
    const toStr = (v: unknown, maxLen: number): string | undefined => {
      if (typeof v === 'string' && v.trim()) return v.trim().slice(0, maxLen);
      if (typeof v === 'number' && Number.isFinite(v)) return String(v).slice(0, maxLen);
      return undefined;
    };
    if (typeof data.address === 'string') {
      const trimmed = data.address.trim();
      if (trimmed) {
        data.address = { street: trimmed.slice(0, 512) };
      } else {
        delete data.address;
      }
    } else if (data.address && typeof data.address === 'object' && !Array.isArray(data.address)) {
      const rawAddr = data.address as Record<string, unknown>;
      const cleanAddr: Record<string, string> = {};
      const street = toStr(rawAddr.street ?? rawAddr.line1 ?? rawAddr.addressLine1 ?? rawAddr.address, 512);
      const city = toStr(rawAddr.city ?? rawAddr.town ?? rawAddr.municipality, 256);
      const region = toStr(rawAddr.region ?? rawAddr.state ?? rawAddr.province, 256);
      const postalCode = toStr(rawAddr.postalCode ?? rawAddr.zip ?? rawAddr.zipCode ?? rawAddr.postal, 32);
      const country = normalizeIsoCountry(rawAddr.country ?? rawAddr.countryCode);
      if (street) cleanAddr.street = street;
      if (city) cleanAddr.city = city;
      if (region) cleanAddr.region = region;
      if (postalCode) cleanAddr.postalCode = postalCode;
      if (country) cleanAddr.country = country;
      if (Object.keys(cleanAddr).length > 0) {
        data.address = cleanAddr;
      } else {
        delete data.address;
      }
    } else {
      delete data.address;
    }
  }

  for (const [k, v] of Object.entries(data)) {
    if (!requiredList.includes(k) && (v === '' || v === null || v === undefined)) {
      delete data[k];
    }
  }

  if (schema?.additionalProperties === false) {
    const extraParts: string[] = [];
    for (const [k, v] of Object.entries(data)) {
      if (!(k in props)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          extraParts.push(`${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
        }
        delete data[k];
      }
    }
    if (extraParts.length > 0 && 'notes' in props) {
      const existingNotes = typeof data.notes === 'string' && data.notes.trim() ? `${data.notes.trim()} · ` : '';
      data.notes = `${existingNotes}${extraParts.join(' · ')}`.slice(0, 2000);
    }
  }

  for (const reqKey of requiredList) {
    const propDef = props[reqKey];
    if (data[reqKey] === undefined || data[reqKey] === null || data[reqKey] === '') {
      if (Array.isArray(propDef?.enum) && propDef.enum.length > 0) {
        data[reqKey] = propDef.enum[0];
      } else if (propDef?.type === 'number' || propDef?.type === 'integer') {
        data[reqKey] = 0;
      } else if (propDef?.type === 'boolean') {
        data[reqKey] = false;
      } else {
        data[reqKey] = 'Unspecified';
      }
    }
  }

  return { path, data, requiredList, hasNotes: 'notes' in props };
}

export async function confirmPreparedConnectorDraft(draft: {
  draftId: string;
  protocol: string;
  path: string;
  data: Record<string, unknown>;
  idempotencyKey?: string;
}): Promise<string> {
  const targetProtocolId = await resolveProtocolId(draft.protocol);
  let detail = await browserProtocols.describe(targetProtocolId);
  if (!detail.authorized || detail.writable === false || detail.installed !== true) {
    await browserProtocols.authorize(targetProtocolId, 'write');
    detail = await browserProtocols.describe(targetProtocolId);
    if (!detail.authorized || detail.writable === false || detail.installed !== true) {
      throw new Error('The wallet has not granted access to save this record.');
    }
  }
  const normalized = normalizeDraftForModule(detail, draft.path, draft.data);
  const preview = await browserProtocols.prepare(targetProtocolId, { path: normalized.path, data: normalized.data });
  if (!preview.valid) throw new Error(preview.issues[0]?.message || 'Review the record fields before saving.');
  const rawKey =
    draft.idempotencyKey && draft.idempotencyKey.length >= 16
      ? draft.idempotencyKey
      : `mcp_draft_${draft.draftId}_00000000`;
  const cleanKey = rawKey
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .padEnd(16, '0')
    .slice(0, 128);
  const saved = await browserProtocols.save(targetProtocolId, {
    path: normalized.path,
    data: normalized.data,
    idempotencyKey: cleanKey,
  });
  if (!saved.committed) {
    throw new Error(saved.message || 'Prepared draft requires explicit confirmation.');
  }
  await gatewayApi(`/connectors/drafts/${encodeURIComponent(draft.draftId)}/verdict`, {
    method: 'POST',
    body: JSON.stringify({
      verdict: 'confirmed',
      committedRecordId: saved.record.id,
    }),
  });
  return saved.record.id;
}
