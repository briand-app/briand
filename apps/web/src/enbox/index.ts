import { setApiOwnerProvider } from '../api';
import { BrowserProtocolService } from '../browser-protocols';
import { BrowserDataClient, registerDefaultBrowserData } from './client';

export {
  BrowserDataError,
  isTenantInactiveStatusDetail,
  type BrowserRecordEvent,
  type BrowserSnapshot,
  type CoreAccessStatus,
  type CoreDefinitionStatus,
} from './types';
export { BrowserDataClient } from './client';

export const browserData = new BrowserDataClient();
registerDefaultBrowserData(browserData);
setApiOwnerProvider(() => browserData.getSnapshot().did);

export const browserProtocols = new BrowserProtocolService({
  getEnbox: () => browserData.access(),
  getLocalEnbox: () => browserData.localAccess(),
  approvedProtocols: async () => (await browserData.approvedBundles()).map(bundle => bundle.definition.module),
  authorizeProtocol: (bundle, access) => browserData.authorizeProtocol(bundle, access),
  isAuthorized: (protocol, access) => browserData.isAuthorized(protocol, access),
});
