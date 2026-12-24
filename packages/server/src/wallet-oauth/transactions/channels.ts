import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  assertConnectPermissionRequests,
  assertConnectRequestAuthentication,
  assertX25519PublicJwk,
  connectAuthenticationRequestDigest,
  deriveConnectVerificationSymbols,
  randomToken,
  sealRequest,
  type ConnectRequest,
  type ConnectVerificationSymbol,
} from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';
import { DidJwk } from '@enbox/dids';
import type { WalletTransactionStore } from '../wallet-transactions.js';
import {
  assertValidCompactResponse,
  CONNECT_TOKEN_RE,
  WalletConnectError,
  type EncryptedTransactionPayload,
} from './types.js';

function checkExistingWalletEpk(existing: Jwk | undefined, normalizedWalletEpk: Jwk): boolean {
  if (!existing) return false;
  const existingBuf = Buffer.from(String(existing.x ?? ''), 'utf8');
  const actualBuf = Buffer.from(String(normalizedWalletEpk.x ?? ''), 'utf8');
  if (existingBuf.length === actualBuf.length && timingSafeEqual(existingBuf, actualBuf)) return true;
  throw new WalletConnectError(
    'handshake-already-submitted',
    409,
    'A conflicting wallet handshake key was already submitted for this state.',
  );
}

/** Public pre-approval SAS handshake (`POST /wallet/connect/handshake`). */
export async function acceptWalletHandshake(
  txDb: WalletTransactionStore,
  input: { state: string; walletEpk: Jwk },
): Promise<{ received: true; created: boolean }> {
  if (!CONNECT_TOKEN_RE.test(input.state)) {
    throw new WalletConnectError('invalid-input', 400, 'Invalid state parameter.');
  }
  try {
    assertX25519PublicJwk(input.walletEpk);
  } catch {
    throw new WalletConnectError('invalid-input', 400, 'walletEpk must be a valid X25519 public JWK.');
  }
  const normalizedWalletEpk: Jwk = { kty: 'OKP', crv: 'X25519', x: String(input.walletEpk.x) };
  const stateHash = txDb.blindIndex('callback-state', input.state);

  const lookup = txDb.runTransaction((decisionTime, markExpired) => {
    const { transactionId, payload, secrets } = txDb.loadAwaitingPayload(
      { column: 'callback_state_hash', hash: stateHash },
      decisionTime,
      markExpired,
      { notFoundMessage: 'Unknown handshake state.' },
    );
    if (checkExistingWalletEpk(secrets.walletEpk, normalizedWalletEpk)) {
      return { alreadyStored: true as const };
    }
    return {
      alreadyStored: false as const,
      transactionId,
      privateKey: secrets.responsePrivateKey,
      requestJwe: secrets.requestJwe,
      state: payload.request.state,
      nonce: payload.request.nonce,
      responseKey: payload.request.responseKey,
    };
  });
  if (lookup.alreadyStored) return { received: true, created: false };

  let symbols: readonly [ConnectVerificationSymbol, ConnectVerificationSymbol, ConnectVerificationSymbol];
  try {
    symbols = await deriveConnectVerificationSymbols({
      privateKey: lookup.privateKey,
      requestJwe: lookup.requestJwe,
      state: lookup.state,
      nonce: lookup.nonce,
      responseKey: lookup.responseKey,
      walletEpk: normalizedWalletEpk,
    });
  } catch {
    throw new WalletConnectError('invalid-input', 400, 'Invalid walletEpk for verification handshake.');
  }

  return txDb.runTransaction((decisionTime, markExpired) => {
    const { payload, secrets } = txDb.loadAwaitingPayload(
      { transactionId: lookup.transactionId },
      decisionTime,
      markExpired,
      { notFoundCode: 'request-not-found', notFoundMessage: 'Unknown handshake state.' },
    );
    if (checkExistingWalletEpk(secrets.walletEpk, normalizedWalletEpk)) {
      return { received: true as const, created: false };
    }
    const nextPayload: EncryptedTransactionPayload = {
      ...payload,
      secrets: { ...secrets, walletEpk: normalizedWalletEpk, verificationSymbols: [...symbols] },
    };
    txDb.db
      .prepare(`UPDATE wallet_transactions SET encrypted_payload = ?, updated_at = ? WHERE transaction_id = ?`)
      .run(txDb.encryptPayload(lookup.transactionId, nextPayload), decisionTime, lookup.transactionId);
    return { received: true as const, created: true };
  });
}

/** Seals a fresh `post_message` connect request to the wallet popup's ephemeral X25519 key. */
export async function issuePopupRequest(
  txDb: WalletTransactionStore,
  input: { transactionId: string; walletEpk: Jwk; walletOrigin: string },
): Promise<{ jwe: string; walletOrigin: string }> {
  const walletOrigin = txDb.walletOrigin;
  if (typeof input.walletOrigin !== 'string' || input.walletOrigin !== walletOrigin) {
    throw new WalletConnectError('wallet-origin-mismatch', 400, 'Wallet origin does not match configured wallet.');
  }
  let normalizedWalletEpk: Jwk;
  try {
    assertX25519PublicJwk(input.walletEpk);
    normalizedWalletEpk = { kty: 'OKP', crv: 'X25519', x: input.walletEpk.x };
  } catch {
    throw new WalletConnectError('invalid-input', 400, 'Invalid wallet public key.');
  }

  const snapshot = txDb.runTransaction((decisionTime, markExpired) => {
    const { payload, secrets } = txDb.loadAwaitingPayload(
      { transactionId: input.transactionId },
      decisionTime,
      markExpired,
    );
    if (!secrets.responsePrivateKey || !payload.request) {
      throw new WalletConnectError('integrity-failed', 500, 'Missing transport secrets.');
    }
    return payload;
  });

  const popupSigner = await DidJwk.create();
  const popupRequest: ConnectRequest = {
    ...snapshot.request,
    clientDid: popupSigner.uri,
    nonce: randomToken(),
    state: randomBytes(24).toString('base64url'),
    reply: { mode: 'post_message' },
  };
  assertConnectRequestAuthentication(popupRequest);
  assertConnectPermissionRequests(popupRequest.permissionRequests);
  const popupRequestDigest = await connectAuthenticationRequestDigest(popupRequest);
  const jwe = await sealRequest({
    request: popupRequest,
    signer: popupSigner,
    encryption: { mode: 'ecdh-es', walletEpk: normalizedWalletEpk, walletOrigin },
  });

  txDb.runTransaction((decisionTime, markExpired) => {
    const { payload, secrets } = txDb.loadAwaitingPayload(
      { transactionId: input.transactionId },
      decisionTime,
      markExpired,
    );
    const nextPayload: EncryptedTransactionPayload = {
      ...payload,
      secrets: { ...secrets, popupRequest, popupRequestDigest },
    };
    txDb.db
      .prepare(`UPDATE wallet_transactions SET encrypted_payload = ?, updated_at = ? WHERE transaction_id = ?`)
      .run(txDb.encryptPayload(input.transactionId, nextPayload), decisionTime, input.transactionId);
  });

  return { jwe, walletOrigin };
}

function recordWalletResponse(
  txDb: WalletTransactionStore,
  params: {
    resolveTransactionId: () => string;
    idToken: string;
    channel: 'popup' | 'relay';
    notFoundCode?: string;
    notFoundMessage?: string;
    conflictMessage: string;
    assertChannelPrerequisite: (payload: EncryptedTransactionPayload) => void;
  },
): { received: true; denied: boolean } {
  const responseHash = txDb.blindIndex('callback-response', params.idToken);
  return txDb.runTransaction((decisionTime, markExpired) => {
    const transactionId = params.resolveTransactionId();
    const { row, status } = txDb.loadActiveTx(transactionId, decisionTime, markExpired, {
      notFoundCode: params.notFoundCode,
      notFoundMessage: params.notFoundMessage,
      expiredMessage: 'Connect request has expired.',
    });

    const existingResponseHash =
      typeof row.callback_response_hash === 'string' ? row.callback_response_hash : undefined;
    if (existingResponseHash !== undefined) {
      if (status === 'completed' || status === 'failed' || status === 'wallet_verified_pending_consent') {
        throw new WalletConnectError('request-unavailable', 410, 'Transaction is already terminal.');
      }
      const expectedBuf = Buffer.from(existingResponseHash, 'hex');
      const actualBuf = Buffer.from(responseHash, 'hex');
      if (expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf)) {
        return { received: true, denied: params.idToken === 'DENIED' };
      }
      throw new WalletConnectError('callback-already-submitted', 409, params.conflictMessage);
    }

    if (status !== 'awaiting_wallet') {
      throw new WalletConnectError('request-unavailable', 410, 'Transaction is no longer awaiting wallet.');
    }
    if (params.idToken === 'DENIED') {
      txDb.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'cancelled', callback_response_hash = ?, encrypted_payload = NULL, updated_at = ?
           WHERE transaction_id = ?`,
        )
        .run(responseHash, decisionTime, transactionId);
      return { received: true, denied: true };
    }

    const payload = txDb.decryptPayload(transactionId, row.encrypted_payload as Uint8Array | null);
    params.assertChannelPrerequisite(payload);
    const nextPayload: EncryptedTransactionPayload = {
      ...payload,
      secrets: { ...payload.secrets!, responseChannel: params.channel, responseJwe: params.idToken },
    };
    txDb.db
      .prepare(
        `UPDATE wallet_transactions
         SET status = 'callback_received', callback_response_hash = ?, encrypted_payload = ?, updated_at = ?
         WHERE transaction_id = ?`,
      )
      .run(responseHash, txDb.encryptPayload(transactionId, nextPayload), decisionTime, transactionId);
    return { received: true, denied: false };
  });
}

export function acceptPopupResponse(
  txDb: WalletTransactionStore,
  input: { transactionId: string; payload: string },
): { received: true; denied: boolean } {
  assertValidCompactResponse(input.payload, {
    missingMessage: 'Missing wallet response payload.',
    tooLargeMessage: 'Wallet response exceeds maximum size.',
    formatMessage: 'Wallet response must be DENIED or 5-part compact JWE.',
  });
  return recordWalletResponse(txDb, {
    resolveTransactionId: () => input.transactionId,
    idToken: input.payload,
    channel: 'popup',
    conflictMessage: 'A conflicting callback response was already submitted for this transaction.',
    assertChannelPrerequisite: payload => {
      if (!payload.secrets?.popupRequest || !payload.secrets?.popupRequestDigest) {
        throw new WalletConnectError(
          'handshake-required',
          409,
          'Popup handshake must be initialized before submitting a popup response.',
        );
      }
    },
  });
}

export function acceptWalletCallback(
  txDb: WalletTransactionStore,
  input: { state: string; idToken: string },
): { received: true; denied: boolean } {
  if (!CONNECT_TOKEN_RE.test(input.state)) {
    throw new WalletConnectError('invalid-input', 400, 'Invalid state parameter.');
  }
  assertValidCompactResponse(input.idToken, {
    missingMessage: 'Missing id_token.',
    tooLargeMessage: 'id_token exceeds maximum size.',
    formatMessage: 'id_token must be DENIED or 5-part compact JWE.',
  });
  const stateHash = txDb.blindIndex('callback-state', input.state);
  return recordWalletResponse(txDb, {
    resolveTransactionId: () => {
      const found = txDb.db
        .prepare(`SELECT transaction_id FROM wallet_transactions WHERE callback_state_hash = ?`)
        .get(stateHash) as { transaction_id: string } | undefined;
      if (!found) throw new WalletConnectError('request-not-found', 404, 'Unknown callback state.');
      return found.transaction_id;
    },
    idToken: input.idToken,
    channel: 'relay',
    notFoundCode: 'request-not-found',
    notFoundMessage: 'Unknown callback state.',
    conflictMessage: 'A conflicting callback response was already submitted for this state.',
    assertChannelPrerequisite: payload => {
      if (!payload.secrets) throw new WalletConnectError('integrity-failed', 500, 'Missing transport secrets.');
      if (!payload.secrets.walletEpk) {
        throw new WalletConnectError(
          'handshake-required',
          409,
          'Wallet handshake must be completed before submitting a callback response.',
        );
      }
    },
  });
}
