import { type Dispatch, type FormEvent, type SetStateAction, useCallback, useEffect, useState } from 'react';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { isPlatformModule } from '@briand/shared/module-directory';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { Check, ExternalLink, LoaderCircle, Wallet } from 'lucide-react';
import { gatewayApi } from '../approval-service.js';
import { errorText } from '../shared/ui';
import {
  CONNECTOR_CAPABILITY_OPTIONS,
  CONNECTOR_MEMORY_KIND_OPTIONS,
  type ConnectorConnectionBundle,
  type ConnectorReplacementImpact,
  type WalletEnrollChallenge,
  type WalletEnrollSymbol,
} from './connector-helpers';

interface EnrollChallengeViewProps {
  challenge: WalletEnrollChallenge;
  symbols: WalletEnrollSymbol[] | null;
  ready: boolean;
  busy: boolean;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
}

function EnrollChallengeView({ challenge, symbols, ready, busy, onSubmit, onCancel }: EnrollChallengeViewProps) {
  return (
    <form onSubmit={onSubmit} className="form-stack">
      <h3>Approve in your Enbox Wallet</h3>
      <p>
        {symbols
          ? 'Match these 3 verification symbols in your Enbox Wallet, then approve. Briand will finish connecting automatically.'
          : 'Open your Enbox Wallet to start approval. Three verification symbols will appear here once your wallet loads the request.'}
      </p>
      <a href={challenge.walletUri} target="_blank" rel="noopener noreferrer" className="button secondary">
        <ExternalLink size={14} /> Open Enbox Wallet
      </a>
      {symbols && (
        <ul
          className="verify-symbols"
          aria-label="Verification symbols"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, minmax(84px, 1fr))',
            gap: '0.6rem',
            listStyle: 'none',
            padding: 0,
            margin: '0.25rem 0',
          }}
        >
          {symbols.map(symbol => (
            <li
              key={symbol.id}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '0.2rem',
                padding: '0.65rem 0.5rem',
                borderRadius: '10px',
                border: '1px solid var(--line-strong, #dcd2c0)',
                background: 'var(--surface-2, #f6f1e7)',
              }}
            >
              <span aria-hidden="true" style={{ fontSize: '1.6rem', lineHeight: 1.1 }}>
                {symbol.emoji}
              </span>
              <span style={{ fontSize: '0.82rem', fontWeight: 650 }}>{symbol.label}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="card-actions">
        <button type="submit" className="button primary" disabled={busy || !ready}>
          {busy ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />} Complete connection
        </button>
        <button type="button" className="text-button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ReplacementImpactWarning({
  existingSameClient,
  impact,
  replaceConfirmed,
  onChangeConfirmed,
  onUseParallelId,
}: {
  existingSameClient: ConnectorRegistrationEntry;
  impact?: ConnectorReplacementImpact;
  replaceConfirmed: boolean;
  onChangeConfirmed: (checked: boolean) => void;
  onUseParallelId: () => void;
}) {
  return (
    <div className="inline-warning" role="alert" data-testid="connector-replacement-impact">
      <strong>
        Replacing active connection “{existingSameClient.displayName}” (generation v{existingSameClient.grantGeneration}{' '}
        → v{existingSameClient.grantGeneration + 1})
      </strong>
      <p className="field-hint">
        Normal OAuth token refresh keeps the same generation without disrupting running work. Re-enrolling the same Tool
        ID changes its generation:{' '}
        {impact
          ? `${impact.pendingJobs} pending job(s), ${impact.ownedApps} tool-owned app(s), and ${impact.collectionCount} approved collection(s)`
          : 'existing pending jobs and collection approvals'}{' '}
        will belong to the previous generation. You keep full access to all prior apps in Briand, and the replacement
        cannot claim earlier generation work.
      </p>
      <div className="card-actions">
        <label className="checkbox-field">
          <input type="checkbox" checked={replaceConfirmed} onChange={e => onChangeConfirmed(e.target.checked)} />
          <span>I understand and want to replace {existingSameClient.displayName}</span>
        </label>
        <button type="button" className="text-button" onClick={onUseParallelId}>
          Use a separate parallel Tool ID instead
        </button>
      </div>
    </div>
  );
}

function EnrollScopeChecklists({
  enrollScopes,
  enrollMemoryScopes,
  enrollModules,
  onChangeScopes,
  onChangeMemoryScopes,
  onChangeModules,
}: {
  enrollScopes: string[];
  enrollMemoryScopes: string[];
  enrollModules: string[];
  onChangeScopes: Dispatch<SetStateAction<string[]>>;
  onChangeMemoryScopes: Dispatch<SetStateAction<string[]>>;
  onChangeModules: Dispatch<SetStateAction<string[]>>;
}) {
  return (
    <>
      <details>
        <summary className="text-button">Permissions &amp; memory kinds</summary>
        <div className="module-checklist" data-testid="enroll-scope-checklist">
          {CONNECTOR_CAPABILITY_OPTIONS.map(opt => {
            const checked = enrollScopes.includes(opt.scope);
            return (
              <label key={opt.scope} className="checkbox-field">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() =>
                    onChangeScopes(prev => {
                      if (checked) {
                        const next = prev.filter(
                          s => s !== opt.scope && !(opt.scope === 'apps:manage' && s === 'apps:publish'),
                        );
                        return next.some(s => s !== 'offline_access') ? next : prev;
                      }
                      const next = [...prev, opt.scope];
                      if (opt.scope === 'apps:publish' && !next.includes('apps:manage')) next.push('apps:manage');
                      return next;
                    })
                  }
                />
                <span>{opt.label}</span>
              </label>
            );
          })}
        </div>
        <div className="module-checklist" data-testid="enroll-memory-kind-checklist">
          {CONNECTOR_MEMORY_KIND_OPTIONS.map(opt => {
            const checked = enrollMemoryScopes.includes(opt.scope);
            return (
              <label key={opt.scope} className="checkbox-field">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() =>
                    onChangeMemoryScopes(prev => {
                      if (checked) {
                        const next = prev.filter(s => s !== opt.scope);
                        return next.length > 0 ? next : prev;
                      }
                      return [...prev, opt.scope];
                    })
                  }
                />
                <span>{opt.label}</span>
              </label>
            );
          })}
        </div>
      </details>
      <details>
        <summary className="text-button">Also allow these data modules</summary>
        <div className="module-checklist">
          {PROTOCOL_CATALOG.filter(pack => !isPlatformModule(pack.definition.module)).map(pack => {
            const checked = enrollModules.includes(pack.definition.module);
            return (
              <label key={pack.definition.module} className="checkbox-field">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() =>
                    onChangeModules(prev =>
                      checked ? prev.filter(u => u !== pack.definition.module) : [...prev, pack.definition.module],
                    )
                  }
                />
                <span>{pack.label}</span>
              </label>
            );
          })}
        </div>
      </details>
    </>
  );
}

interface ConnectorEnrollFormProps {
  activeConnectors: ConnectorRegistrationEntry[];
  impactsByClient: Record<string, ConnectorReplacementImpact>;
  enrollScopes: string[];
  enrollMemoryScopes: string[];
  onChangeScopes: Dispatch<SetStateAction<string[]>>;
  onChangeMemoryScopes: Dispatch<SetStateAction<string[]>>;
  onEnrolled: (connector: ConnectorRegistrationEntry, connection?: ConnectorConnectionBundle) => void;
  onError: (message: string) => void;
}

export function ConnectorEnrollForm({
  activeConnectors,
  impactsByClient,
  enrollScopes,
  enrollMemoryScopes,
  onChangeScopes,
  onChangeMemoryScopes,
  onEnrolled,
  onError,
}: ConnectorEnrollFormProps) {
  const [showEnrollForm, setShowEnrollForm] = useState(false);
  const [enrollClientId, setEnrollClientId] = useState('claude-code');
  const [enrollDisplayName, setEnrollDisplayName] = useState('Claude Code');
  const [enrollModules, setEnrollModules] = useState<string[]>([]);
  const [enrollChallenge, setEnrollChallenge] = useState<WalletEnrollChallenge | null>(null);
  const [enrollSymbols, setEnrollSymbols] = useState<WalletEnrollSymbol[] | null>(null);
  const [enrollReady, setEnrollReady] = useState(false);
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [replaceConfirmed, setReplaceConfirmed] = useState(false);

  const resetChallenge = useCallback(() => {
    setEnrollChallenge(null);
    setEnrollSymbols(null);
    setEnrollReady(false);
  }, []);

  async function handleStartWalletEnroll(e: FormEvent) {
    e.preventDefault();
    setEnrollBusy(true);
    onError('');
    try {
      const started = await gatewayApi<WalletEnrollChallenge>('/connectors/enroll/start', {
        method: 'POST',
        body: JSON.stringify({
          clientId: enrollClientId.trim(),
          displayName: enrollDisplayName.trim() || enrollClientId.trim(),
          allowedProtocols: [ASSISTANT_PROTOCOL_URI, ...enrollModules],
          allowedMemoryScopes: enrollMemoryScopes,
          grantedScopes: enrollScopes,
        }),
      });
      setEnrollChallenge(started);
      setEnrollSymbols(null);
      setEnrollReady(false);
    } catch (err) {
      onError(errorText(err));
    } finally {
      setEnrollBusy(false);
    }
  }

  const completeWalletEnroll = useCallback(
    async (transactionId: string) => {
      setEnrollBusy(true);
      onError('');
      try {
        const res = await gatewayApi<{
          connector: ConnectorRegistrationEntry;
          connection?: ConnectorConnectionBundle;
        }>('/connectors/enroll/verify', {
          method: 'POST',
          body: JSON.stringify({ transactionId }),
        });
        onEnrolled(res.connector, res.connection);
        resetChallenge();
        setShowEnrollForm(false);
      } catch (err) {
        onError(errorText(err));
      } finally {
        setEnrollBusy(false);
      }
    },
    [onEnrolled, onError, resetChallenge],
  );

  async function handleVerifyWalletEnroll(e: FormEvent) {
    e.preventDefault();
    if (!enrollChallenge) return;
    await completeWalletEnroll(enrollChallenge.transactionId);
  }

  useEffect(() => {
    if (!enrollChallenge) return;
    let active = true;
    let finishing = false;
    const poll = async () => {
      try {
        const status = await gatewayApi<{
          status: string;
          hasWalletResponse: boolean;
          verificationSymbols?: WalletEnrollSymbol[] | null;
        }>(`/connectors/enroll/${encodeURIComponent(enrollChallenge.transactionId)}/status`);
        if (!active) return;
        if (Array.isArray(status.verificationSymbols) && status.verificationSymbols.length === 3) {
          setEnrollSymbols(status.verificationSymbols);
        }
        if (status.hasWalletResponse && !finishing) {
          finishing = true;
          setEnrollReady(true);
          void completeWalletEnroll(enrollChallenge.transactionId);
        } else if (status.status === 'cancelled' || status.status === 'failed' || status.status === 'expired') {
          onError(
            status.status === 'expired'
              ? 'Wallet approval request expired. Start again.'
              : 'Wallet approval was cancelled. Start again.',
          );
          resetChallenge();
        }
      } catch {
        // Ignore transient poll errors while waiting for wallet
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 1200);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [enrollChallenge, completeWalletEnroll, onError, resetChallenge]);

  if (!showEnrollForm) {
    return (
      <button type="button" className="button secondary" onClick={() => setShowEnrollForm(true)}>
        <Wallet size={14} /> Approve new tool with Enbox Wallet
      </button>
    );
  }

  if (enrollChallenge) {
    return (
      <EnrollChallengeView
        challenge={enrollChallenge}
        symbols={enrollSymbols}
        ready={enrollReady}
        busy={enrollBusy}
        onSubmit={e => void handleVerifyWalletEnroll(e)}
        onCancel={resetChallenge}
      />
    );
  }

  const normalizedClientId = enrollClientId.trim();
  const existingSameClient = activeConnectors.find(c => c.clientId === normalizedClientId);
  const impact = existingSameClient ? impactsByClient[existingSameClient.clientId] : undefined;

  return (
    <form onSubmit={e => void handleStartWalletEnroll(e)} className="form-stack">
      <h3>Approve a tool with your wallet</h3>
      <div className="form-row">
        <label className="field">
          Tool ID
          <input
            aria-label="Tool client ID"
            placeholder="claude-code"
            value={enrollClientId}
            onChange={e => {
              setEnrollClientId(e.target.value);
              setReplaceConfirmed(false);
            }}
            maxLength={64}
          />
        </label>
        <label className="field">
          Display name
          <input
            aria-label="Tool display name"
            placeholder="Claude Code"
            value={enrollDisplayName}
            onChange={e => setEnrollDisplayName(e.target.value)}
            maxLength={120}
          />
        </label>
      </div>
      {existingSameClient && (
        <ReplacementImpactWarning
          existingSameClient={existingSameClient}
          impact={impact}
          replaceConfirmed={replaceConfirmed}
          onChangeConfirmed={setReplaceConfirmed}
          onUseParallelId={() => {
            setEnrollClientId(`${normalizedClientId}-2`.slice(0, 64));
            setEnrollDisplayName(`${enrollDisplayName.trim() || normalizedClientId} (2)`.slice(0, 120));
            setReplaceConfirmed(false);
          }}
        />
      )}
      <EnrollScopeChecklists
        enrollScopes={enrollScopes}
        enrollMemoryScopes={enrollMemoryScopes}
        enrollModules={enrollModules}
        onChangeScopes={onChangeScopes}
        onChangeMemoryScopes={onChangeMemoryScopes}
        onChangeModules={setEnrollModules}
      />
      <div className="card-actions">
        <button
          type="submit"
          className="button primary"
          disabled={enrollBusy || (Boolean(existingSameClient) && !replaceConfirmed)}
        >
          {enrollBusy ? <LoaderCircle size={14} className="spin" /> : <Wallet size={14} />} Start wallet approval
        </button>
        <button type="button" className="text-button" onClick={() => setShowEnrollForm(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}
