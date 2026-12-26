import { useSyncExternalStore } from 'react';
import { AlertTriangle, ExternalLink } from 'lucide-react';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { isConfidentialMode } from './config';
import {
  getKnownStandardGrantedModules,
  isCollectionAccessibleToStandardApp,
  subscribeSharedCollectionWarnings,
} from './vault';
import './confidential.css';

export function useStandardSharedModules(moduleUris: readonly string[]): string[] {
  const signature = useSyncExternalStore(
    subscribeSharedCollectionWarnings,
    () =>
      isConfidentialMode()
        ? moduleUris
            .filter(uri => isCollectionAccessibleToStandardApp(uri))
            .sort()
            .join('\0')
        : '',
    () => '',
  );
  return signature ? signature.split('\0') : [];
}

export function SharedCollectionWarning({
  moduleUris,
  labels = {},
}: {
  moduleUris: readonly string[];
  labels?: Record<string, string>;
}) {
  const shared = useStandardSharedModules(moduleUris);
  if (!isConfidentialMode() || !shared.length) return null;

  const names = shared.map(uri => labels[uri] || uri.split('/').slice(-2, -1)[0] || 'this collection');
  const formatted = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

  return (
    <div className="shared-collection-warning" role="alert" data-testid="shared-collection-warning">
      <AlertTriangle size={16} aria-hidden="true" />
      <div className="shared-collection-warning-body">
        <span>
          <strong>Shared with standard briand.app:</strong> Standard <code>briand.app</code> can still read {formatted}{' '}
          unless you revoke its access in Enbox Wallet.
        </span>
        <a href={DEFAULT_WALLET_URL} target="_blank" rel="noopener noreferrer">
          Manage access in Enbox Wallet <ExternalLink size={12} aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}

export { getKnownStandardGrantedModules };
