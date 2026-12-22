import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'module';
import express from 'express';
import request from 'supertest';
import {
  TESTNET_USDC_ISSUER,
  fundTestnetAccount,
  prepareUsdcTrustline,
  registerDevFundingRoutes,
} from '../dev-faucet.js';

// Same SDK copy as dev-faucet.js (CommonJS build), so XDR classes match
const { Keypair, Networks, TransactionBuilder } = createRequire(import.meta.url)('@stellar/stellar-sdk');

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

// Minimal Horizon.Server stand-in
const mockHorizon = ({ assetExists = true, balances = [], accountExists = true } = {}) => {
  const server = {
    assets: vi.fn(() => ({ forCode: () => ({ forIssuer: () => ({ call: async () => ({ records: assetExists ? [{ asset_code: 'USDC' }] : [] }) }) }) })),
    loadAccount: vi.fn(async (accountId) => {
      if (!accountExists) throw Object.assign(new Error('Not Found'), { name: 'NotFoundError' });
      const { Account } = createRequire(import.meta.url)('@stellar/stellar-sdk');
      return Object.assign(new Account(accountId, '100'), { balances });
    }),
    submitTransaction: vi.fn(async () => ({ hash: 'trustline-hash' })),
  };
  return server;
};

describe('fundTestnetAccount (#232)', () => {
  const account = Keypair.random().publicKey();

  it('funds a new account through Friendbot', async () => {
    const fetchImpl = vi.fn(async () => reply(200, { hash: 'fund-hash' }));
    const result = await fundTestnetAccount(account, { fetchImpl, friendbotUrl: 'https://friendbot.test/' });
    expect(result).toEqual({ funded: true, alreadyFunded: false, hash: 'fund-hash', attempts: 1 });
    expect(fetchImpl).toHaveBeenCalledWith(`https://friendbot.test?addr=${account}`);
  });

  it('retries transient Friendbot failures with backoff', async () => {
    const sleep = vi.fn(async () => {});
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(reply(503, 'unavailable'))
      .mockResolvedValueOnce(reply(200, { hash: 'fund-hash' }));
    const result = await fundTestnetAccount(account, { fetchImpl, sleep, baseDelayMs: 100 });
    expect(result).toMatchObject({ funded: true, attempts: 3 });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([100, 200]);
  });

  it('treats an already funded account as success', async () => {
    const fetchImpl = vi.fn(async () => reply(400, { detail: 'createAccountAlreadyExist', extras: { result_codes: { operations: ['op_already_exists'] } } }));
    expect(await fundTestnetAccount(account, { fetchImpl })).toMatchObject({ funded: false, alreadyFunded: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('gives up after the maximum attempts and rejects invalid keys without calling Friendbot', async () => {
    const fetchImpl = vi.fn(async () => reply(500, 'boom'));
    await expect(fundTestnetAccount(account, { fetchImpl, maxAttempts: 3, sleep: async () => {} }))
      .rejects.toMatchObject({ status: 502, code: 'friendbot_unavailable' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    const neverCalled = vi.fn();
    await expect(fundTestnetAccount('not-a-key', { fetchImpl: neverCalled })).rejects.toMatchObject({ status: 400 });
    expect(neverCalled).not.toHaveBeenCalled();
  });
});

describe('prepareUsdcTrustline (#515)', () => {
  it('returns an unsigned ChangeTrust transaction for the testnet USDC asset', async () => {
    const keypair = Keypair.random();
    const server = mockHorizon();

    const result = await prepareUsdcTrustline(keypair.publicKey(), { server });

    expect(result).toMatchObject({ created: true, alreadyExists: false, asset: `USDC:${TESTNET_USDC_ISSUER}` });
    const decoded = TransactionBuilder.fromXDR(result.transaction_xdr, Networks.TESTNET);
    expect(decoded.source).toBe(keypair.publicKey());
    expect(decoded.operations).toHaveLength(1);
    expect(decoded.operations[0]).toMatchObject({ type: 'changeTrust', line: { code: 'USDC', issuer: TESTNET_USDC_ISSUER } });
    expect(decoded.signatures).toHaveLength(0);
    expect(server.submitTransaction).not.toHaveBeenCalled();
  });

  it('is idempotent when the trustline already exists', async () => {
    const server = mockHorizon({ balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: TESTNET_USDC_ISSUER, balance: '0' }] });
    expect(await prepareUsdcTrustline(Keypair.random().publicKey(), { server })).toMatchObject({ created: false, alreadyExists: true });
    expect(server.submitTransaction).not.toHaveBeenCalled();
  });

  it('verifies the asset exists and the account is funded before submitting', async () => {
    const missingAsset = mockHorizon({ assetExists: false });
    await expect(prepareUsdcTrustline(Keypair.random().publicKey(), { server: missingAsset })).rejects.toMatchObject({ status: 404, code: 'asset_not_found' });
    expect(missingAsset.loadAccount).not.toHaveBeenCalled();

    const unfunded = mockHorizon({ accountExists: false });
    await expect(prepareUsdcTrustline(Keypair.random().publicKey(), { server: unfunded })).rejects.toMatchObject({ status: 409, code: 'account_not_funded' });
    expect(unfunded.submitTransaction).not.toHaveBeenCalled();
  });
});

describe('POST /api/dev/fund (#232)', () => {
  const testnetEnv = {
    NODE_ENV: 'development',
    ORBIT_ENABLE_DEV_FAUCET: 'true',
    STELLAR_NETWORK_PASSPHRASE: Networks.TESTNET,
  };
  let apps = [];
  const makeApp = (env = testnetEnv, options = {}) => {
    const instance = express();
    instance.use(express.json());
    const registered = registerDevFundingRoutes(instance, { env, ...options });
    apps.push(instance);
    return { instance, registered };
  };

  afterEach(() => {
    for (const instance of apps) {
      instance.locals.devFaucetRateLimiters?.ip.stop();
      instance.locals.devFaucetRateLimiters?.address.stop();
    }
    apps = [];
  });

  it('is not registered unless explicitly enabled outside production on testnet', async () => {
    const disabled = makeApp({ NODE_ENV: 'development', STELLAR_NETWORK_PASSPHRASE: Networks.TESTNET });
    expect(disabled.registered).toBe(false);
    expect((await request(disabled.instance).post('/api/dev/fund').send({})).status).toBe(404);

    const prod = makeApp({ ...testnetEnv, NODE_ENV: 'production' });
    expect(prod.registered).toBe(false);
    expect((await request(prod.instance).post('/api/dev/fund').send({})).status).toBe(404);

    const publicNetwork = makeApp({ ...testnetEnv, STELLAR_NETWORK_PASSPHRASE: Networks.PUBLIC });
    expect(publicNetwork.registered).toBe(false);
    expect((await request(publicNetwork.instance).post('/api/dev/fund').send({})).status).toBe(404);

    const unspecifiedNetwork = makeApp({ NODE_ENV: 'development', ORBIT_ENABLE_DEV_FAUCET: 'true' });
    expect(unspecifiedNetwork.registered).toBe(false);
    expect((await request(unspecifiedNetwork.instance).post('/api/dev/fund').send({})).status).toBe(404);
  });

  it('refuses requests if NODE_ENV becomes production after startup', async () => {
    const fetchImpl = vi.fn();
    const { instance } = makeApp(testnetEnv, { getFetch: () => fetchImpl });
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect((await request(instance).post('/api/dev/fund').send({ public_key: Keypair.random().publicKey() })).status).toBe(404);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  it('funds the public address and returns an unsigned trustline transaction', async () => {
    const keypair = Keypair.random();
    const fetchImpl = vi.fn(async () => reply(200, { hash: 'fund-hash' }));
    const server = mockHorizon();
    const { instance } = makeApp(testnetEnv, { getFetch: () => fetchImpl, getHorizonServer: () => server });
    const res = await request(instance).post('/api/dev/fund').send({ public_key: keypair.publicKey() });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      public_key: keypair.publicKey(),
      funding: { funded: true, alreadyFunded: false, hash: 'fund-hash', attempts: 1 },
      trustline: { created: true, alreadyExists: false, asset: `USDC:${TESTNET_USDC_ISSUER}` },
    });
    const transaction = TransactionBuilder.fromXDR(res.body.trustline.transaction_xdr, Networks.TESTNET);
    expect(transaction.signatures).toHaveLength(0);
    expect(res.body.secret_key).toBeUndefined();
    expect(server.submitTransaction).not.toHaveBeenCalled();
  });

  it('rejects secret-key fields and invalid public addresses without calling Friendbot', async () => {
    const publicKey = Keypair.random().publicKey();
    const fetchImpl = vi.fn();
    const { instance } = makeApp(testnetEnv, { getFetch: () => fetchImpl });
    const secret = Keypair.random().secret();

    expect((await request(instance).post('/api/dev/fund').send({ public_key: publicKey, secret_key: secret })).status).toBe(400);
    expect((await request(instance).post('/api/dev/fund').send({ public_key: 'GBAD' })).status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('limits requests independently by IP and public address', async () => {
    const fetchImpl = vi.fn(async () => reply(200, { hash: 'fund-hash' }));
    const { instance: addressApp } = makeApp(testnetEnv, {
      getFetch: () => fetchImpl,
      addressLimit: 1,
    });
    const publicKey = Keypair.random().publicKey();
    expect((await request(addressApp).post('/api/dev/fund').send({ public_key: publicKey, trustline: false })).status).toBe(200);
    expect((await request(addressApp).post('/api/dev/fund').send({ public_key: publicKey, trustline: false })).status).toBe(429);

    const { instance: ipApp } = makeApp(testnetEnv, {
      getFetch: () => fetchImpl,
      ipLimit: 1,
    });
    expect((await request(ipApp).post('/api/dev/fund').send({ public_key: Keypair.random().publicKey(), trustline: false })).status).toBe(200);
    expect((await request(ipApp).post('/api/dev/fund').send({ public_key: Keypair.random().publicKey(), trustline: false })).status).toBe(429);
  });
});
