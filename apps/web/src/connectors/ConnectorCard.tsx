import { useState } from 'react';
import { ToolIcon } from './ToolIcon';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { Check, Copy, LoaderCircle, Plus, ShieldAlert, ShieldCheck, ShieldOff, X } from 'lucide-react';
import {
  GRANTABLE_COLLECTIONS,
  formatGrantedScopeLabel,
  formatProtocolLabel,
  formatScopeLabel,
  verifiedDomainLabel,
} from './connector-helpers';

interface ConnectorScopeDetailsProps {
  conn: ConnectorRegistrationEntry;
  revokingModuleKey: string | null;
  isGranting: boolean;
  isGrantBusy: boolean;
  onStartGrant: (entryId: string) => void;
  onCancelGrant: () => void;
  onGrantModule: (conn: ConnectorRegistrationEntry, moduleUri: string, access: 'read' | 'write') => void;
  onRevokeModule: (entryId: string, moduleUri: string) => void;
}

function ConnectorScopeDetails({
  conn,
  revokingModuleKey,
  isGranting,
  isGrantBusy,
  onStartGrant,
  onCancelGrant,
  onGrantModule,
  onRevokeModule,
}: ConnectorScopeDetailsProps) {
  const [grantModuleUri, setGrantModuleUri] = useState<string>('');
  const [grantAccess, setGrantAccess] = useState<'read' | 'write'>('read');

  const accessEntries = Object.entries(conn.moduleAccess ?? {});
  const extraProtocols = conn.allowedProtocols.filter(uri => !conn.moduleAccess?.[uri]);
  const canReadCollections = !conn.grantedScopes || conn.grantedScopes.includes('module:read');
  const canWriteCollections = !conn.grantedScopes || conn.grantedScopes.includes('module:prepare');
  const grantable = GRANTABLE_COLLECTIONS.filter(item => {
    const cur = conn.moduleAccess?.[item.definition.module];
    return canWriteCollections ? cur !== 'write' : !cur;
  });
  const selectedUri = grantable.some(item => item.definition.module === grantModuleUri)
    ? grantModuleUri
    : (grantable[0]?.definition.module ?? '');
  const selectedExisting = selectedUri ? conn.moduleAccess?.[selectedUri] : undefined;
  const effectiveAccess: 'read' | 'write' =
    selectedExisting === 'read' || (!canReadCollections && canWriteCollections)
      ? 'write'
      : !canWriteCollections
        ? 'read'
        : grantAccess;

  function openGrantPicker() {
    const first = grantable[0]?.definition.module ?? '';
    const existing = first ? conn.moduleAccess?.[first] : undefined;
    setGrantModuleUri(first);
    setGrantAccess(existing === 'read' || (!canReadCollections && canWriteCollections) ? 'write' : 'read');
    onStartGrant(conn.entryId);
  }

  return (
    <div className="connection-scope">
      <div>
        <strong>Memory kinds:</strong> {conn.allowedMemoryScopes.map(formatScopeLabel).join(', ')}
      </div>
      {conn.grantedScopes && conn.grantedScopes.length > 0 && (
        <div>
          <strong>Permissions:</strong> {conn.grantedScopes.map(formatGrantedScopeLabel).join(', ')}
        </div>
      )}
      <div className="connection-modules">
        <strong>Collection access:</strong>{' '}
        {accessEntries.length > 0 ? (
          accessEntries.map(([uri, access]) => {
            const busyKey = `${conn.entryId}:${uri}`;
            const isBusy = revokingModuleKey === busyKey;
            const label =
              PROTOCOL_CATALOG.find(item => item.definition.module === uri)?.label ?? formatProtocolLabel(uri);
            return (
              <span key={uri} className="pill" data-testid={`connector-module-${conn.clientId}-${uri}`}>
                {label} ({access === 'write' ? 'Read & save' : 'Read'})
                <button
                  type="button"
                  className="pill-remove"
                  aria-label={`Revoke ${label} access for ${conn.displayName}`}
                  disabled={isBusy}
                  onClick={() => onRevokeModule(conn.entryId, uri)}
                >
                  {isBusy ? <LoaderCircle size={11} className="spin" /> : <X size={11} />}
                </button>
              </span>
            );
          })
        ) : (
          <span className="connection-grant-empty">None yet</span>
        )}
        {(canReadCollections || canWriteCollections) && grantable.length > 0 && !isGranting && (
          <button
            type="button"
            className="button secondary small"
            data-testid={`connector-grant-open-${conn.clientId}`}
            onClick={openGrantPicker}
          >
            <Plus size={13} /> Allow collection
          </button>
        )}
      </div>
      {(canReadCollections || canWriteCollections) && grantable.length > 0 && isGranting && (
        <form
          className="connection-grant-form"
          data-testid={`connector-grant-form-${conn.clientId}`}
          onSubmit={event => {
            event.preventDefault();
            onGrantModule(conn, selectedUri, effectiveAccess);
          }}
        >
          <select
            aria-label="Collection"
            value={selectedUri}
            disabled={isGrantBusy}
            onChange={event => {
              const nextUri = event.target.value;
              setGrantModuleUri(nextUri);
              if (conn.moduleAccess?.[nextUri] === 'read') setGrantAccess('write');
              else if (!canReadCollections && canWriteCollections) setGrantAccess('write');
              else if (!canWriteCollections) setGrantAccess('read');
            }}
          >
            {grantable.map(item => {
              const uri = item.definition.module;
              const suffix = conn.moduleAccess?.[uri] === 'read' ? ' (upgrade to Read & save)' : '';
              return (
                <option key={uri} value={uri}>
                  {item.label}
                  {suffix}
                </option>
              );
            })}
          </select>
          {canReadCollections && canWriteCollections && selectedExisting !== 'read' && (
            <select
              aria-label="Access level"
              value={effectiveAccess}
              disabled={isGrantBusy}
              onChange={event => setGrantAccess(event.target.value === 'write' ? 'write' : 'read')}
            >
              <option value="read">Read</option>
              <option value="write">Read & save</option>
            </select>
          )}
          <button type="submit" className="button primary small" disabled={isGrantBusy || !selectedUri}>
            {isGrantBusy ? (
              <>
                <LoaderCircle size={13} className="spin" /> Allowing…
              </>
            ) : (
              'Allow'
            )}
          </button>
          <button type="button" className="button secondary small" disabled={isGrantBusy} onClick={onCancelGrant}>
            Cancel
          </button>
        </form>
      )}
      {!canReadCollections && !canWriteCollections && (
        <p className="connection-grant-hint" data-testid={`connector-grant-scope-hint-${conn.clientId}`}>
          Reconnect {conn.displayName} with “Read approved collections” enabled to grant collection access.
        </p>
      )}
      {extraProtocols.length > 0 && (
        <div>
          <strong>Data it can use:</strong> {extraProtocols.map(formatProtocolLabel).join(', ')}
        </div>
      )}
    </div>
  );
}

interface ConnectorCardProps {
  conn: ConnectorRegistrationEntry;
  revoked?: boolean;
  isRevoking: boolean;
  revokingModuleKey: string | null;
  isGranting: boolean;
  isGrantBusy: boolean;
  isCopied: boolean;
  onStartGrant: (entryId: string) => void;
  onCancelGrant: () => void;
  onGrantModule: (conn: ConnectorRegistrationEntry, moduleUri: string, access: 'read' | 'write') => void;
  onRevokeModule: (entryId: string, moduleUri: string) => void;
  onOpenSetup?: (conn: ConnectorRegistrationEntry) => void;
  onRevoke: (entryId: string) => void;
}

export function ConnectorCard({
  conn,
  revoked = false,
  isRevoking,
  revokingModuleKey,
  isGranting,
  isGrantBusy,
  isCopied,
  onStartGrant,
  onCancelGrant,
  onGrantModule,
  onRevokeModule,
  onOpenSetup,
  onRevoke,
}: ConnectorCardProps) {
  const domain = verifiedDomainLabel(conn.verifiedOrigin);

  return (
    <article
      className={`card connection-row ${revoked ? 'revoked' : ''}`}
      data-testid={`connector-card-${conn.clientId}`}
    >
      <div>
        <h3>
          <ToolIcon tool={conn} /> {conn.displayName}
          {revoked ? (
            <span className="pill muted">
              <ShieldOff size={12} /> Access revoked
            </span>
          ) : domain ? (
            <span className="trust-badge verified">
              <ShieldCheck size={12} /> Verified domain: {domain}
            </span>
          ) : (
            <span className="trust-badge unverified">
              <ShieldAlert size={12} /> Unverified tool name (self-registered)
            </span>
          )}
        </h3>
        {!revoked && (
          <ConnectorScopeDetails
            conn={conn}
            revokingModuleKey={revokingModuleKey}
            isGranting={isGranting}
            isGrantBusy={isGrantBusy}
            onStartGrant={onStartGrant}
            onCancelGrant={onCancelGrant}
            onGrantModule={onGrantModule}
            onRevokeModule={onRevokeModule}
          />
        )}
      </div>
      {!revoked && (
        <div className="card-actions">
          {onOpenSetup && (
            <button type="button" className="button secondary small" onClick={() => onOpenSetup(conn)}>
              {isCopied ? (
                <>
                  <Check size={14} /> Copied
                </>
              ) : (
                <>
                  <Copy size={14} /> Setup link
                </>
              )}
            </button>
          )}
          <button
            type="button"
            className="button secondary small"
            disabled={isRevoking}
            onClick={() => onRevoke(conn.entryId)}
          >
            {isRevoking ? (
              <>
                <LoaderCircle size={14} className="spin" /> Revoking…
              </>
            ) : (
              <>
                <ShieldOff size={14} /> Revoke access
              </>
            )}
          </button>
        </div>
      )}
    </article>
  );
}
