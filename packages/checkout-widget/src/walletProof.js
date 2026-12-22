import { TransactionBuilder } from '@stellar/stellar-sdk';

/**
 * Asks the backend for a wallet challenge. Nothing is signed yet: the backend
 * refuses here when the subscription would be refused anyway, for example when
 * the wallet already has an open subscription to the plan (#499). The error then
 * carries `code` and `portalUrl` so the checkout can link to the customer portal.
 */
export async function requestWalletChallenge({ apiUrl, address, planId, recovery = false, fetchImpl = globalThis.fetch }) {
  const response = await fetchImpl(`${apiUrl}/subscriptions/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ plan_id: planId, customer_wallet_address: address, ...(recovery ? { recovery: true } : {}) }),
  });
  const challenge = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(challenge.error || 'Could not start wallet verification.');
    error.code = challenge.code;
    error.status = response.status;
    error.portalUrl = challenge.portal_url;
    throw error;
  }
  return challenge;
}

/**
 * Signs a challenge from requestWalletChallenge, proving to POST /subscriptions
 * that the subscriber controls the wallet (#411). Returns the `wallet_proof`.
 */
export async function signWalletChallenge({ wallet, address, challenge, networkPassphrase }) {
  // Sequence 0 can never be submitted. Passkeys sign without showing the transaction,
  // so refuse anything that could move funds.
  if (TransactionBuilder.fromXDR(challenge.transaction, networkPassphrase).sequence !== '0') {
    throw new Error('The wallet verification request is not safe to sign.');
  }
  const { signedTxXdr } = await wallet.signTransaction(challenge.transaction, { address, networkPassphrase });
  return { challenge_id: challenge.challenge_id, signed_transaction: signedTxXdr };
}

/** Requests and signs a challenge in one step. */
export async function proveWallet({ apiUrl, wallet, address, planId, networkPassphrase, recovery = false, fetchImpl = globalThis.fetch }) {
  const challenge = await requestWalletChallenge({ apiUrl, address, planId, recovery, fetchImpl });
  return signWalletChallenge({ wallet, address, challenge, networkPassphrase });
}
