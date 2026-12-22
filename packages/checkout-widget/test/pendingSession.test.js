import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PENDING_KEY,
  PENDING_MAX_AGE_MS,
  clearPendingTransaction,
  loadPendingTransaction,
  resumePendingTransaction,
  savePendingTransaction,
} from '../src/pendingSession.js';
import { pollTransaction } from '../src/soroban.js';

const memoryStorage = (initial = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    has: (key) => data.has(key),
  };
};

const MAINNET_RPC = 'https://mainnet.example/rpc';
const MAINNET = 'Public Global Stellar Network ; September 2015';
const TESTNET_RPC = 'https://soroban-testnet.stellar.org';
const TESTNET = 'Test SDF Network ; September 2015';
const noWait = async () => {};

// An RPC whose getTransaction answers from a script, one answer per call (last one repeats)
const scriptedServer = (answers) => {
  let calls = 0;
  return {
    calls: () => calls,
    getTransaction: async () => {
      const answer = answers[Math.min(calls, answers.length - 1)];
      calls += 1;
      if (answer instanceof Error) throw answer;
      return { status: answer };
    },
  };
};

test('saves, loads and clears a submitted transaction with its RPC and network', () => {
  const storage = memoryStorage();
  savePendingTransaction({ hash: 'h1', stage: 'vault', planId: 'p', rpcUrl: MAINNET_RPC, networkPassphrase: MAINNET }, storage);
  const loaded = loadPendingTransaction({ storage, legacyStorage: memoryStorage() });
  assert.equal(loaded.hash, 'h1');
  assert.equal(loaded.rpcUrl, MAINNET_RPC);
  assert.equal(loaded.networkPassphrase, MAINNET);
  clearPendingTransaction(storage);
  assert.equal(loadPendingTransaction({ storage, legacyStorage: memoryStorage() }), null);
});

test('drops entries that are too old to look up, incomplete or corrupt', () => {
  const now = Date.now();
  const old = memoryStorage({ [PENDING_KEY]: JSON.stringify({ hash: 'h', savedAt: now - PENDING_MAX_AGE_MS - 1 }) });
  assert.equal(loadPendingTransaction({ storage: old, legacyStorage: memoryStorage(), now }), null);
  assert.equal(old.has(PENDING_KEY), false);
  assert.equal(loadPendingTransaction({ storage: memoryStorage({ [PENDING_KEY]: '{"stage":"vault"}' }), legacyStorage: memoryStorage() }), null);
  assert.equal(loadPendingTransaction({ storage: memoryStorage({ [PENDING_KEY]: '{oops' }), legacyStorage: memoryStorage() }), null);
  const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } };
  assert.equal(loadPendingTransaction({ storage: broken, legacyStorage: broken }), null);
  assert.doesNotThrow(() => savePendingTransaction({ hash: 'h' }, broken));
});

test('an entry saved before #502 gets the current RPC and network, and the old sessionStorage copy is moved', () => {
  const storage = memoryStorage();
  const legacyStorage = memoryStorage({ 'orbit:pending-session': JSON.stringify({ hash: 'old', stage: 'vault', savedAt: Date.now() }) });
  const loaded = loadPendingTransaction({ storage, legacyStorage, defaults: { rpcUrl: TESTNET_RPC, networkPassphrase: TESTNET } });
  assert.equal(loaded.hash, 'old');
  assert.equal(loaded.rpcUrl, TESTNET_RPC);
  assert.equal(legacyStorage.has('orbit:pending-session'), false);
});

test('a reload during confirmation resumes on the network the payment was sent to (#502)', async () => {
  const storage = memoryStorage();
  // The wallet submitted a mainnet payment, then the page reloaded
  savePendingTransaction({ hash: 'abc', stage: 'vault', rpcUrl: MAINNET_RPC, networkPassphrase: MAINNET }, storage);

  // The reloaded widget is configured for testnet; recovery must still ask mainnet
  const transaction = loadPendingTransaction({ storage, legacyStorage: memoryStorage(), defaults: { rpcUrl: TESTNET_RPC, networkPassphrase: TESTNET } });
  const servers = [];
  const server = scriptedServer(['NOT_FOUND', 'NOT_FOUND', 'SUCCESS']);
  const outcome = await resumePendingTransaction({
    transaction,
    storage,
    createServer: (url) => { servers.push(url); return server; },
    wait: noWait,
  });

  assert.deepEqual(servers, [MAINNET_RPC]);
  assert.equal(outcome.status, 'confirmed');
  assert.equal(outcome.transaction.networkPassphrase, MAINNET);
  assert.equal(storage.has(PENDING_KEY), false);
});

test('running out of time or an RPC outage is never reported as a failure, and the entry is kept', async () => {
  const storage = memoryStorage();
  savePendingTransaction({ hash: 'abc', stage: 'vault', rpcUrl: MAINNET_RPC, networkPassphrase: MAINNET }, storage);
  const transaction = loadPendingTransaction({ storage, legacyStorage: memoryStorage() });

  const outage = await resumePendingTransaction({
    transaction, storage, timeoutMs: 0, wait: noWait,
    createServer: () => scriptedServer([new Error('fetch failed')]),
  });
  assert.equal(outage.status, 'pending');
  assert.equal(storage.has(PENDING_KEY), true);

  const failed = await resumePendingTransaction({
    transaction, storage, wait: noWait,
    createServer: () => scriptedServer(['FAILED']),
  });
  assert.equal(failed.status, 'failed');
  assert.match(failed.error.message, /rejected/);
  assert.equal(storage.has(PENDING_KEY), false);
});

test('the ledger is checked once more before giving up', async () => {
  // Every check during the wait says NOT_FOUND; the final one finds it confirmed
  const server = scriptedServer(['NOT_FOUND', 'SUCCESS']);
  let clock = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const result = await pollTransaction(server, 'h', { timeoutMs: 1000, wait: async () => { clock += 5000; } });
    assert.equal(result.status, 'SUCCESS');
    assert.equal(server.calls(), 2);
  } finally {
    Date.now = realNow;
  }
});

test('an RPC error while waiting does not end the wait', async () => {
  const server = scriptedServer([new Error('503'), 'NOT_FOUND', 'SUCCESS']);
  assert.equal((await pollTransaction(server, 'h', { wait: noWait })).status, 'SUCCESS');
});
