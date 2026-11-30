/** Default Enbox Wallet URL used for wallet connection, approvals, and Enbox Node storage top-ups. */
export const DEFAULT_WALLET_URL = (import.meta.env?.VITE_WALLET_URL || 'https://wallet.enbox.id')
  .trim()
  .replace(/\/+$/, '');
