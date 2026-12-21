/**
 * The checkout's one transaction recovery system (#265, #502).
 *
 * When a wallet submits a transaction, the checkout saves its hash with the RPC
 * URL and network it was sent to. After a reload, or on return from a mobile
 * wallet app in a new tab, the checkout resumes waiting for that transaction on
 * the same RPC and network, whatever the widget is configured with now.
 *
 * It lives in localStorage, so it survives a new tab on the same origin. Entries
 * older than PENDING_MAX_AGE_MS are dropped: RPC servers keep transaction history
 * for about a day, after which a hash can no longer be looked up.
 *
 * Only a FAILED result clears an entry with an error. Running out of time or an
 * RPC error keeps the entry, so a confirmed payment is never shown as failed.
 */
import { PendingTransactionError, pollTransaction as defaultPoll } from './soroban.js';

export const PENDING_KEY = 'orbit:pending-transaction';
export const PENDING_SUBSCRIPTION_KEY = 'orbit:pending-subscription';
export const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Written by earlier versions in sessionStorage; read once and moved
const LEGACY_SESSION_KEY = 'orbit:pending-session';

const storageOf = (name) => {
  try {
    return globalThis[name] ?? null;
  } catch {
    return null; // access denied (sandboxed iframe, disabled storage)
  }
};

/**
 * Save a submitted transaction.
 * @param {{ hash: string, stage: string, planId?: string, sponsored?: boolean, rpcUrl: string, networkPassphrase: string }} data
 */
export function savePendingTransaction(data, storage = storageOf('localStorage')) {
  try {
    storage?.setItem(PENDING_KEY, JSON.stringify({ ...data, savedAt: Date.now() }));
  } catch {
    // Storage full or unavailable: the live flow still works, only reload recovery is lost
  }
}

export function clearPendingTransaction(storage = storageOf('localStorage')) {
  try {
    storage?.removeItem(PENDING_KEY);
    storage?.removeItem(PENDING_SUBSCRIPTION_KEY);
  } catch {
    // ignore
  }
}

/** Save non-secret data needed to finish /subscriptions after a vault confirms. */
export function savePendingSubscription(context, storage = storageOf('localStorage')) {
  try {
    storage?.setItem(PENDING_SUBSCRIPTION_KEY, JSON.stringify({ ...context, savedAt: Date.now() }));
  } catch {
    // The live flow remains usable if storage is unavailable.
  }
}

export function loadPendingSubscription(storage = storageOf('localStorage')) {
  try {
    const raw = storage?.getItem(PENDING_SUBSCRIPTION_KEY);
    if (!raw) return null;
    const context = JSON.parse(raw);
    if (!context?.planId || !context?.customerWalletAddress || !context?.idempotencyKey) return null;
    return context;
  } catch {
    return null;
  }
}

/**
 * The saved transaction, or null when there is none, it is unreadable or too old.
 * Entries from before #502 carry no RPC URL or network: they get the given defaults.
 */
export function loadPendingTransaction({
  storage = storageOf('localStorage'),
  legacyStorage = storageOf('sessionStorage'),
  defaults = {},
  now = Date.now(),
} = {}) {
  try {
    let raw = storage?.getItem(PENDING_KEY);
    const legacy = legacyStorage?.getItem(LEGACY_SESSION_KEY);
    if (legacy) {
      legacyStorage.removeItem(LEGACY_SESSION_KEY);
      if (!raw) raw = legacy;
    }
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data?.hash || typeof data.hash !== 'string') {
      clearPendingTransaction(storage);
      return null;
    }
    if (data.savedAt && now - data.savedAt > PENDING_MAX_AGE_MS) {
      clearPendingTransaction(storage);
      return null;
    }
    const subscription = loadPendingSubscription(storage);
    return {
      ...data,
      subscription: data.subscription || subscription || undefined,
      stage: data.stage || 'transaction',
      rpcUrl: data.rpcUrl || defaults.rpcUrl,
      networkPassphrase: data.networkPassphrase || defaults.networkPassphrase,
    };
  } catch {
    clearPendingTransaction(storage);
    return null;
  }
}

/**
 * Wait for a saved transaction on the RPC it was sent to.
 * Resolves to { status: 'confirmed' | 'pending' | 'failed' | 'none', transaction, error? }.
 * 'pending' keeps the entry for the next attempt; 'confirmed' and 'failed' clear it.
 */
export async function resumePendingTransaction({
  createServer,
  transaction = loadPendingTransaction(),
  storage = storageOf('localStorage'),
  poll = defaultPoll,
  onProgress,
  timeoutMs,
  wait,
  clearOnConfirmed = true,
} = {}) {
  if (!transaction) return { status: 'none', transaction: null };
  try {
    const result = await poll(createServer(transaction.rpcUrl), transaction.hash, { onProgress, timeoutMs, wait });
    if (clearOnConfirmed) clearPendingTransaction(storage);
    return { status: 'confirmed', transaction, result };
  } catch (error) {
    if (error instanceof PendingTransactionError) return { status: 'pending', transaction };
    clearPendingTransaction(storage);
    return { status: 'failed', transaction, error };
  }
}
