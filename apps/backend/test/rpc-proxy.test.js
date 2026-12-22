import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { BoundedTtlCache, CircuitBreaker, createIpWindowLimiter, createRpcProxy, registerRpcProxyRoute } from '../rpc-proxy.js';
import { RedisStore } from '../rateLimit.js';
import { createFakeRedis } from './fakeRedis.js';

const KEY = 'AAAABgAAAAHz'; // any base64 ledger key
const jsonResponse = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const entries = (n = 1) => jsonResponse({ jsonrpc: '2.0', id: 1, result: { entries: Array.from({ length: n }, () => ({ xdr: 'AA==' })), latestLedger: 10 } });

// A fake RPC server that behaves like Soroban RPC: invalid params get a JSON-RPC error
function fakeRpcServer() {
    return vi.fn(async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        if (method === 'getLatestLedger') return jsonResponse({ jsonrpc: '2.0', id: 1, result: { sequence: 42 } });
        if (method === 'getLedgerEntries' && params.keys?.[0] === 'AAAA') {
            return jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'invalid ledger key' } });
        }
        return entries();
    });
}

describe('Soroban RPC proxy', () => {
    it('allows only the explicitly supported read methods', async () => {
        const proxy = createRpcProxy({ urls: ['https://rpc.example'], fetchImpl: vi.fn() });
        await expect(proxy.call({ method: 'sendTransaction', params: [] })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('caches successful lookups while preserving each caller id', async () => {
        let time = 1;
        const fetchImpl = vi.fn().mockImplementation(async () => entries());
        const proxy = createRpcProxy({ urls: ['https://rpc.example'], fetchImpl, now: () => time });
        expect((await proxy.call({ method: 'getLedgerEntries', params: { keys: [KEY] }, id: 1 })).id).toBe(1);
        expect((await proxy.call({ method: 'getLedgerEntries', params: { keys: [KEY] }, id: 2 })).id).toBe(2);
        expect(fetchImpl).toHaveBeenCalledOnce();
        time += 31_000;
        await proxy.call({ method: 'getLedgerEntries', params: { keys: [KEY] }, id: 3 });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('opens failed endpoints and fails over to the next configured RPC', async () => {
        const fetchImpl = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(jsonResponse({ result: { sequence: 1 } }));
        const proxy = createRpcProxy({ urls: ['https://bad.example', 'https://good.example'], fetchImpl, breaker: new CircuitBreaker({ failureThreshold: 1 }) });
        expect((await proxy.call({ method: 'getLatestLedger', params: [] })).result.sequence).toBe(1);
        expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(['https://bad.example', 'https://good.example']);
    });
});

describe('RPC proxy hardening (#496)', () => {
    it('does not let JSON-RPC errors from bad requests take the proxy offline', async () => {
        const fetchImpl = fakeRpcServer();
        const proxy = createRpcProxy({ urls: ['https://a.example', 'https://b.example'], fetchImpl });
        for (let i = 0; i < 10; i += 1) {
            await expect(proxy.call({ method: 'getLedgerEntries', params: { keys: ['AAAA'] } }))
                .rejects.toMatchObject({ statusCode: 400, rpcError: { code: -32602 } });
        }
        // The error was returned straight away: never retried on the second server
        expect(fetchImpl.mock.calls.every(([url]) => url === 'https://a.example')).toBe(true);
        expect(fetchImpl).toHaveBeenCalledTimes(10);
        expect(proxy.breaker.available('https://a.example')).toBe(true);
        expect((await proxy.call({ method: 'getLatestLedger', params: [] })).result.sequence).toBe(42);
    });

    it('treats other 4xx answers as caller errors and 5xx/429 as server failures', async () => {
        const fetchImpl = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ error: { code: -32600, message: 'bad request' } }, 400))
            .mockResolvedValueOnce(jsonResponse({}, 429))
            .mockResolvedValueOnce(jsonResponse({ result: { sequence: 7 } }));
        const breaker = new CircuitBreaker({ failureThreshold: 1 });
        const proxy = createRpcProxy({ urls: ['https://a.example', 'https://b.example'], fetchImpl, breaker });
        await expect(proxy.call({ method: 'getLatestLedger', params: [] })).rejects.toMatchObject({ statusCode: 400 });
        expect(breaker.available('https://a.example')).toBe(true);
        expect((await proxy.call({ method: 'getLatestLedger', params: [] })).result.sequence).toBe(7);
        expect(breaker.available('https://a.example')).toBe(false); // 429 counted
    });

    it('still skips a server that is really down', async () => {
        const fetchImpl = vi.fn(async (url) => {
            if (url === 'https://down.example') throw new TypeError('fetch failed');
            return jsonResponse({ result: { sequence: 9 } });
        });
        let time = 0;
        const proxy = createRpcProxy({ urls: ['https://down.example', 'https://up.example'], fetchImpl, now: () => time });
        // Step past the 10s getLatestLedger cache, but stay inside the 30s breaker cooldown
        for (let i = 0; i < 5; i += 1) { await proxy.call({ method: 'getLatestLedger', params: [] }); time += 11_000; }
        const downCalls = fetchImpl.mock.calls.filter(([url]) => url === 'https://down.example');
        expect(downCalls).toHaveLength(3); // breaker opened after three failures
        expect(proxy.breaker.available('https://down.example', 30_000)).toBe(false); // opened at 22s for 30s
    });

    it('times out a stalled upstream and fails over', async () => {
        const fetchImpl = vi.fn((url, { signal }) => {
            if (url === 'https://slow.example') {
                return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
            }
            return Promise.resolve(jsonResponse({ result: { sequence: 3 } }));
        });
        const breaker = new CircuitBreaker({ failureThreshold: 1 });
        const proxy = createRpcProxy({ urls: ['https://slow.example', 'https://fast.example'], fetchImpl, timeoutMs: 20, breaker });
        expect((await proxy.call({ method: 'getLatestLedger', params: [] })).result.sequence).toBe(3);
        expect(breaker.available('https://slow.example')).toBe(false);
    });

    it('reports 503 with the timeout when every endpoint stalls', async () => {
        const fetchImpl = vi.fn((url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
        const proxy = createRpcProxy({ urls: ['https://slow.example'], fetchImpl, timeoutMs: 10 });
        await expect(proxy.call({ method: 'getLatestLedger', params: [] })).rejects.toMatchObject({ statusCode: 503, message: expect.stringMatching(/timed out/) });
    });

    it.each([
        ['getLatestLedger', ['extra']],
        ['getLatestLedger', { foo: 1 }],
        ['getLedgerEntries', ['x']],
        ['getLedgerEntries', { keys: [] }],
        ['getLedgerEntries', { keys: ['not base64!'] }],
        ['getLedgerEntries', { keys: [KEY], extra: true }],
        ['getLedgerEntries', { keys: Array.from({ length: 51 }, () => KEY) }],
        ['simulateTransaction', {}],
        ['simulateTransaction', [{ transaction: 'AAAA' }]],
        ['simulateTransaction', { transaction: 'AAAA', resourceConfig: { evil: 1 } }],
    ])('rejects invalid params for %s %j without calling upstream', async (method, params) => {
        const fetchImpl = vi.fn();
        const proxy = createRpcProxy({ urls: ['https://rpc.example'], fetchImpl });
        await expect(proxy.call({ method, params })).rejects.toMatchObject({ statusCode: 400 });
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('accepts the positional and object forms Soroban RPC documents', async () => {
        const fetchImpl = vi.fn(async () => entries());
        const proxy = createRpcProxy({ urls: ['https://rpc.example'], fetchImpl });
        await proxy.call({ method: 'getLedgerEntries', params: [[KEY]] });
        await proxy.call({ method: 'simulateTransaction', params: { transaction: 'AAAA', resourceConfig: { instructionLeeway: 1000 } } });
        await proxy.call({ method: 'simulateTransaction', params: ['AAAA'] });
        expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('does not cache empty ledger lookups or errors', async () => {
        const fetchImpl = vi.fn(async () => jsonResponse({ result: { entries: [], latestLedger: 5 } }));
        const proxy = createRpcProxy({ urls: ['https://rpc.example'], fetchImpl });
        await proxy.call({ method: 'getLedgerEntries', params: { keys: [KEY] } });
        await proxy.call({ method: 'getLedgerEntries', params: { keys: [KEY] } });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(proxy.cache.size).toBe(0);
    });

    it('keeps memory bounded with many different requests', async () => {
        let time = 0;
        const fetchImpl = vi.fn(async () => entries());
        const cache = new BoundedTtlCache({ maxEntries: 100, now: () => time });
        const proxy = createRpcProxy({ urls: ['https://rpc.example'], fetchImpl, cache, now: () => time });
        for (let i = 0; i < 5000; i += 1) {
            await proxy.call({ method: 'getLedgerEntries', params: { keys: [`AAAA${i.toString(36).replace(/[^A-Za-z0-9]/g, '')}`] } });
            expect(cache.size).toBeLessThanOrEqual(100);
        }
        // Expired entries are dropped too, not only evicted by size
        time += 31_000;
        await proxy.call({ method: 'getLedgerEntries', params: { keys: ['BBBB'] } });
        expect(cache.size).toBe(1);
    });

    it('evicts the least recently used entry first', () => {
        const cache = new BoundedTtlCache({ maxEntries: 2, now: () => 0 });
        cache.set('a', 1, 1000);
        cache.set('b', 2, 1000);
        cache.get('a');
        cache.set('c', 3, 1000);
        expect(cache.get('b')).toBeUndefined();
        expect(cache.get('a').body).toBe(1);
        expect(cache.get('c').body).toBe(3);
    });
});

describe('POST /rpc/proxy route (#496)', () => {
    const makeApp = (options = {}) => {
        const app = express();
        app.set('trust proxy', true);
        app.use(express.json());
        const limiter = registerRpcProxyRoute(app, { urls: ['https://rpc.example'], ...options });
        limiter.stop();
        return app;
    };

    it('returns JSON-RPC errors to the caller and keeps serving other callers', async () => {
        const app = makeApp({ fetchImpl: fakeRpcServer() });
        for (let i = 0; i < 3; i += 1) {
            const bad = await request(app).post('/rpc/proxy').set('X-Forwarded-For', '198.51.100.1')
                .send({ jsonrpc: '2.0', id: 5, method: 'getLedgerEntries', params: { keys: ['AAAA'] } });
            expect(bad.status).toBe(400);
            expect(bad.body).toEqual({ jsonrpc: '2.0', id: 5, error: { code: -32602, message: 'invalid ledger key' } });
        }
        const good = await request(app).post('/rpc/proxy').set('X-Forwarded-For', '198.51.100.2')
            .send({ jsonrpc: '2.0', id: 1, method: 'getLatestLedger' });
        expect(good.status).toBe(200);
        expect(good.body.result.sequence).toBe(42);
    });

    it('rate limits through the shared Redis store', async () => {
        const redis = createFakeRedis();
        const limiterA = createIpWindowLimiter({ limit: 2, store: new RedisStore(redis) });
        const limiterB = createIpWindowLimiter({ limit: 2, store: new RedisStore(redis) });
        const nodeA = makeApp({ fetchImpl: fakeRpcServer(), limiter: limiterA });
        const nodeB = makeApp({ fetchImpl: fakeRpcServer(), limiter: limiterB });
        limiterA.stop(); limiterB.stop();
        const send = (node) => request(node).post('/rpc/proxy').set('X-Forwarded-For', '198.51.100.9').send({ method: 'getLatestLedger' });
        expect((await send(nodeA)).status).toBe(200);
        expect((await send(nodeB)).status).toBe(200);
        expect((await send(nodeA)).status).toBe(429);
    });

    it('does not keep limiter entries for idle IPs', async () => {
        let time = 0;
        const limiter = createIpWindowLimiter({ limit: 5, windowMs: 1000, now: () => time });
        limiter.stop();
        const app = makeApp({ fetchImpl: fakeRpcServer(), limiter });
        for (let i = 0; i < 50; i += 1) {
            await request(app).post('/rpc/proxy').set('X-Forwarded-For', `10.0.0.${i}`).send({ method: 'getLatestLedger' });
        }
        expect(limiter.store.logs.size).toBe(50);
        time += 2000;
        limiter.sweep();
        expect(limiter.store.logs.size).toBe(0);
    });
});
