import { useEffect, useMemo, useState } from 'react';
import { isPlatformModule } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { LoaderCircle, LockKeyhole, Plug, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { gatewayApi } from '../approval-service';
import { browserBackground } from '../background-client';
import {
  CONNECTOR_CAPABILITY_OPTIONS,
  formatGrantedScopeLabel,
  formatProtocolLabel,
} from '../connectors/connector-helpers';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import { getConfidentialMcpOrigin, isKeyLockerEnabled } from './config';
import { enrollKeyLocker, needsKeyLockerMcpWake } from './key-locker-client';
import { useKeyLockerLiveStatus } from './KeyLockerSettingsSection';
import {
  clearPendingConfidentialOAuthConsent,
  isSafeOAuthRedirectUrl,
  type PendingConfidentialOAuthConsent,
} from './oauth-consent-state';
import './confidential.css';

interface AuthorizeTxInfo {
  transactionId: string;
  clientId: string;
  clientName: string;
  clientUri?: string;
  redirectUri: string;
  requestedScopes: string[];
  approvalChallenge: string;
  mcpIngressPk: string;
}

class ConsentApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ConsentApiError';
  }
}

async function consentApiFetch<T>(
  path: string,
  consentToken: string,
  fallbackError: string,
  init?: { method?: string; body?: unknown },
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${consentToken}`,
    Accept: 'application/json',
  };
  if (init?.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${getConfidentialMcpOrigin()}${path}`, {
    method: init?.method ?? 'GET',
    headers,
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 401 || res.status === 404) clearPendingConfidentialOAuthConsent();
    throw new ConsentApiError(String(body.error_description || body.error || fallbackError), res.status);
  }
  return body as T;
}

function clientHostBadge(tx: AuthorizeTxInfo): { label: string; verified: boolean } {
  if (tx.clientId.startsWith('https://')) {
    try {
      return { label: new URL(tx.clientId).host, verified: true };
    } catch {}
  }
  for (const candidate of [tx.clientUri, tx.redirectUri]) {
    if (!candidate) continue;
    try {
      const u = new URL(candidate);
      return { label: u.host || u.protocol, verified: false };
    } catch {}
  }
  return { label: 'Self-registered client', verified: false };
}

export function ConfidentialOAuthConsentView({
  pending,
  ownerDid,
  keyLockerReady,
  onDone,
}: {
  pending: PendingConfidentialOAuthConsent;
  ownerDid: string;
  keyLockerReady?: boolean;
  onDone: () => void;
}) {
  const [tx, setTx] = useState<AuthorizeTxInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState<'approve' | 'decline' | null>(null);
  const [enrollingKl, setEnrollingKl] = useState(false);
  const [klNote, setKlNote] = useState('');
  const [error, setError] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [allowGeneralMemory, setAllowGeneralMemory] = useState(true);
  const [collections, setCollections] = useState<Array<{ uri: string; label: string }>>([]);
  const [selectedModules, setSelectedModules] = useState<Record<string, 'read' | 'write'>>({});

  const klEnabled = Boolean(keyLockerReady) || isKeyLockerEnabled();
  const { optOut: klOptOut, status: klStatus } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);
  const showMcpWakeNotice = needsKeyLockerMcpWake({
    keyLockerEnabled: klEnabled,
    optOut: klOptOut,
    status: klStatus,
  });

  useEffect(() => {
    let active = true;
    setTx(null);
    setLoading(true);
    setError('');
    void Promise.all([
      consentApiFetch<AuthorizeTxInfo>(
        `/oauth/authorize/${encodeURIComponent(pending.txId)}`,
        pending.consentToken,
        'This authorization link has expired.',
      ),
      browserData.approvedBundles().catch(() => []),
    ])
      .then(([txData, bundles]) => {
        if (!active) return;
        setTx(txData);
        const initial = Array.isArray(txData.requestedScopes) ? txData.requestedScopes : [];
        setSelectedScopes(initial);
        setAllowGeneralMemory(initial.includes('memory:read') || initial.includes('memory:propose'));
        const seen = new Map<string, string>();
        for (const b of bundles) {
          const uri = b.definition.module;
          if (!uri || isPlatformModule(uri) || isReservedModule(uri)) continue;
          seen.set(
            uri,
            PROTOCOL_CATALOG.find(item => item.definition.module === uri)?.label || b.label || formatProtocolLabel(uri),
          );
        }
        setCollections(
          [...seen.entries()].map(([uri, label]) => ({ uri, label })).sort((a, b) => a.label.localeCompare(b.label)),
        );
      })
      .catch(err => {
        if (active) {
          setTx(null);
          setError(errorText(err));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [pending.txId, pending.consentToken]);

  const canWrite = selectedScopes.includes('module:prepare');
  const canRead = selectedScopes.includes('module:read') || canWrite;
  const hasMemory = selectedScopes.includes('memory:read') || selectedScopes.includes('memory:propose');
  const missingGeneralMemory = hasMemory && !allowGeneralMemory;
  const hasDataScope = selectedScopes.some(s => s !== 'offline_access');

  const scopeOptions = useMemo(() => {
    if (!tx) return [];
    const reqSet = new Set(tx.requestedScopes);
    const list = CONNECTOR_CAPABILITY_OPTIONS.filter(opt => reqSet.has(opt.scope));
    for (const s of tx.requestedScopes) {
      if (!list.some(o => o.scope === s)) list.push({ scope: s, label: formatGrantedScopeLabel(s) });
    }
    return list;
  }, [tx]);

  function toggleScope(scope: string, checked: boolean) {
    setSelectedScopes(prev => {
      const next = new Set(prev);
      if (checked) next.add(scope);
      else next.delete(scope);
      return [...next];
    });
  }

  async function handleApprove() {
    if (!tx || submitting || !hasDataScope || missingGeneralMemory) return;
    setSubmitting('approve');
    setError('');
    try {
      await browserBackground.ensureReady();
      const moduleAccess: Record<string, 'read' | 'write'> = {};
      if (canRead) {
        for (const [uri, level] of Object.entries(selectedModules)) {
          moduleAccess[uri] = level === 'write' && canWrite ? 'write' : 'read';
        }
      }
      const moduleUris = Object.keys(moduleAccess);
      if (moduleUris.length) await browserBackground.authorize(moduleUris, true, moduleAccess);

      const allowedMemoryScopes = [
        ...(hasMemory && allowGeneralMemory ? ['general'] : []),
        ...(selectedScopes.includes('session:read') || selectedScopes.includes('conversation:sync') ? ['session'] : []),
      ];
      const workerRes = await gatewayApi<{ approval: unknown; evidence: unknown }>(
        '/connectors/oauth/approve',
        {
          method: 'POST',
          body: JSON.stringify({
            transactionId: tx.transactionId,
            clientId: tx.clientId,
            clientName: tx.clientName,
            requestedScopes: tx.requestedScopes,
            grantedScopes: selectedScopes,
            allowedMemoryScopes,
            moduleAccess,
            approvalChallenge: tx.approvalChallenge,
            mcpIngressPk: tx.mcpIngressPk,
          }),
        },
        ownerDid,
      );
      const body = await consentApiFetch<{ redirectUrl?: string }>(
        `/oauth/authorize/${encodeURIComponent(tx.transactionId)}/approve`,
        pending.consentToken,
        'Could not complete authorization.',
        { method: 'POST', body: { approval: workerRes.approval, evidence: workerRes.evidence } },
      );
      if (!body.redirectUrl) throw new Error('Could not complete authorization.');
      if (!isSafeOAuthRedirectUrl(body.redirectUrl, tx.redirectUri)) {
        throw new Error('Blocked unsafe OAuth callback URL.');
      }
      clearPendingConfidentialOAuthConsent();
      window.location.assign(body.redirectUrl);
    } catch (err) {
      if (err instanceof ConsentApiError && (err.status === 401 || err.status === 404)) {
        clearPendingConfidentialOAuthConsent();
        setTx(null);
      }
      setError(errorText(err));
      setSubmitting(null);
    }
  }

  async function handleDecline() {
    if (submitting) return;
    setSubmitting('decline');
    try {
      const body = await consentApiFetch<{ redirectUrl?: string }>(
        `/oauth/authorize/${encodeURIComponent(pending.txId)}/decline`,
        pending.consentToken,
        'Could not decline authorization.',
        { method: 'POST' },
      );
      clearPendingConfidentialOAuthConsent();
      if (tx && body.redirectUrl && isSafeOAuthRedirectUrl(body.redirectUrl, tx.redirectUri)) {
        window.location.assign(body.redirectUrl);
        return;
      }
      onDone();
    } catch {
      clearPendingConfidentialOAuthConsent();
      onDone();
    }
  }

  const host = tx ? clientHostBadge(tx) : null;

  return (
    <section className="page narrow confidential-oauth-consent" aria-label="Connect tool to Private Briand">
      <div className="card confidential-oauth-card" data-testid="confidential-oauth-consent-card">
        <div className="confidential-oauth-header">
          <Plug size={20} />
          <div>
            <h1>{tx ? `Connect ${tx.clientName}` : 'Connect tool to Private Briand'}</h1>
            {host && (
              <p className="field-hint">
                <span className={`trust-badge ${host.verified ? 'verified' : 'unverified'}`}>
                  {host.verified ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />}
                  {host.verified ? ` Verified domain: ${host.label}` : ` ${host.label}`}
                </span>
              </p>
            )}
          </div>
        </div>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        {loading ? (
          <div className="loading-state" role="status">
            <LoaderCircle className="spin" size={20} />
            <p>Loading connection request…</p>
          </div>
        ) : !tx ? (
          <div className="card-actions">
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                clearPendingConfidentialOAuthConsent();
                onDone();
              }}
            >
              Return to Private Briand
            </button>
          </div>
        ) : (
          <>
            <div className="confidential-oauth-section">
              <h2>Requested permissions</h2>
              {scopeOptions.map(opt => (
                <label key={opt.scope} className="confidential-oauth-check">
                  <input
                    type="checkbox"
                    checked={selectedScopes.includes(opt.scope)}
                    disabled={submitting !== null}
                    onChange={e => toggleScope(opt.scope, e.target.checked)}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
            {hasMemory && (
              <div className="confidential-oauth-section">
                <h2>Memory access</h2>
                <label className="confidential-oauth-check">
                  <input
                    type="checkbox"
                    checked={allowGeneralMemory}
                    disabled={submitting !== null}
                    onChange={e => setAllowGeneralMemory(e.target.checked)}
                  />
                  <span>General memories (facts, preferences, decisions &amp; rules)</span>
                </label>
                {missingGeneralMemory && (
                  <p className="field-hint" role="alert">
                    Select general memories or uncheck memory permissions above to continue.
                  </p>
                )}
              </div>
            )}
            {canRead && (
              <div className="confidential-oauth-section">
                <h2>Approved collections</h2>
                {collections.length === 0 ? (
                  <p className="field-hint">
                    No collections installed yet. You can grant collections later in Connected tools.
                  </p>
                ) : (
                  collections.map(col => {
                    const access = selectedModules[col.uri];
                    return (
                      <div key={col.uri} className="confidential-oauth-collection-row">
                        <label className="confidential-oauth-check">
                          <input
                            type="checkbox"
                            checked={access !== undefined}
                            disabled={submitting !== null}
                            onChange={e =>
                              setSelectedModules(prev => {
                                const next = { ...prev };
                                if (!e.target.checked) delete next[col.uri];
                                else {
                                  next[col.uri] =
                                    !selectedScopes.includes('module:read') && canWrite ? 'write' : 'read';
                                }
                                return next;
                              })
                            }
                          />
                          <span>{col.label}</span>
                        </label>
                        {access !== undefined && canWrite && selectedScopes.includes('module:read') && (
                          <select
                            aria-label={`Access level for ${col.label}`}
                            value={access}
                            disabled={submitting !== null}
                            onChange={e =>
                              setSelectedModules(prev => ({
                                ...prev,
                                [col.uri]: e.target.value === 'write' ? 'write' : 'read',
                              }))
                            }
                          >
                            <option value="read">Read</option>
                            <option value="write">Read &amp; save</option>
                          </select>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
            {showMcpWakeNotice && (
              <div className="confidential-oauth-key-locker" data-testid="oauth-consent-key-locker-notice">
                <span>
                  <LockKeyhole size={15} />{' '}
                  {klOptOut
                    ? `Background wakes are turned off — ${tx.clientName} will work while this tab is open.`
                    : `Enable 24/7 wakes so ${tx.clientName} works while closed, or approve now for while-open access.`}
                </span>
                {!klOptOut && (
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={enrollingKl || submitting !== null}
                    onClick={() => {
                      setEnrollingKl(true);
                      setError('');
                      setKlNote('');
                      void browserBackground
                        .ensureReady()
                        .then(() => enrollKeyLocker(ownerDid))
                        .then(() => setKlNote('24/7 background wakes enabled for connected tools.'))
                        .catch(err => setError(errorText(err)))
                        .finally(() => setEnrollingKl(false));
                    }}
                  >
                    {enrollingKl ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />} Enable 24/7
                    wakes
                  </button>
                )}
              </div>
            )}
            {klNote && (
              <p className="inline-notice" role="status">
                {klNote}
              </p>
            )}
            <div className="card-actions confidential-oauth-actions">
              <button
                type="button"
                className="button primary"
                disabled={submitting !== null || !hasDataScope || missingGeneralMemory}
                onClick={() => void handleApprove()}
              >
                {submitting === 'approve' ? (
                  <>
                    <LoaderCircle size={14} className="spin" /> Approving…
                  </>
                ) : (
                  'Approve connection'
                )}
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={submitting !== null}
                onClick={() => void handleDecline()}
              >
                {submitting === 'decline' ? 'Declining…' : 'Decline'}
              </button>
            </div>
            <p className="field-hint">
              <ShieldCheck size={13} /> Approval is hardware-attested inside your isolated Intel TDX worker. You can
              revoke access anytime under Connected tools.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

export default ConfidentialOAuthConsentView;
