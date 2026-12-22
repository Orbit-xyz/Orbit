const { z } = require('zod');
const { createRateLimiter, MemoryStore } = require('./rateLimit');

/**
 * Public Soroban RPC proxy (POST /rpc/proxy).
 *
 * Hardening (#496):
 * - Only real server problems (network errors, timeouts, HTTP 5xx, HTTP 429) count
 *   against an endpoint's circuit breaker and fail over to the next endpoint. A
 *   JSON-RPC error or any other 4xx is the caller's problem: it is returned to the
 *   caller as is, without trying other endpoints or marking the server unhealthy,
 *   so invalid requests can never take the proxy offline for everyone.
 * - Every upstream request has a timeout (RPC_PROXY_TIMEOUT_MS, default 10s).
 * - The params of each allowed method are validated strictly, and getLedgerEntries
 *   accepts at most RPC_PROXY_MAX_LEDGER_KEYS keys (default 50).
 * - The response cache is a bounded LRU (RPC_PROXY_CACHE_MAX_ENTRIES, default 1000)
 *   that also drops expired entries, so callers cannot grow memory by varying params.
 * - Only successful, non-empty responses are cached: a ledger lookup that found
 *   nothing may be satisfied by the very next ledger, so it is not cached.
 * - The rate limiter is the shared (Redis-backed when REDIS_URL is set) limiter from
 *   rateLimit.js, whose memory store sweeps idle IPs.
 */

const ALLOWED_METHODS = new Set(['getLedgerEntries', 'simulateTransaction', 'getLatestLedger']);
const CACHE_TTLS = Object.freeze({ getLedgerEntries: 30_000, getLatestLedger: 10_000 });
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_LEDGER_KEYS = 50;
const DEFAULT_CACHE_MAX_ENTRIES = 1000;
// A ledger key XDR is a few hundred bytes; a Soroban transaction envelope is capped at 128 KiB
const MAX_LEDGER_KEY_LENGTH = 4096;
const MAX_TRANSACTION_LENGTH = 180_000; // base64 of 128 KiB plus slack

const base64 = (max) => z.string().min(1).max(max).regex(/^[A-Za-z0-9+/]+={0,2}$/, 'must be base64 XDR');

const rpcRequestSchema = z.object({
    jsonrpc: z.literal('2.0').optional(),
    id: z.union([z.string().max(128), z.number(), z.null()]).optional(),
    method: z.string().max(64),
    params: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]).default([]),
});

const emptyParams = z.union([z.array(z.unknown()).length(0), z.object({}).strict()]);

function paramSchemas({ maxLedgerKeys }) {
    const keys = z.array(base64(MAX_LEDGER_KEY_LENGTH)).min(1).max(maxLedgerKeys);
    const simulate = z.object({
        transaction: base64(MAX_TRANSACTION_LENGTH),
        resourceConfig: z.object({ instructionLeeway: z.number().int().min(0).max(1e9) }).strict().optional(),
        authMode: z.enum(['enforce', 'record', 'record_allow_nonroot']).optional(),
    }).strict();
    return {
        getLatestLedger: emptyParams,
        getLedgerEntries: z.union([
            z.object({ keys, xdrFormat: z.enum(['base64']).optional() }).strict(),
            z.tuple([keys]),
        ]),
        simulateTransaction: z.union([simulate, z.tuple([simulate.shape.transaction])]),
    };
}

class CircuitBreaker {
    constructor({ failureThreshold = 3, cooldownMs = 30_000 } = {}) {
        this.failureThreshold = failureThreshold;
        this.cooldownMs = cooldownMs;
        this.states = new Map();
    }
    available(url, now = Date.now()) { return (this.states.get(url)?.openUntil || 0) <= now; }
    success(url) { this.states.delete(url); }
    failure(url, now = Date.now()) {
        const current = this.states.get(url) || { failures: 0, openUntil: 0 };
        const failures = current.failures + 1;
        this.states.set(url, { failures, openUntil: failures >= this.failureThreshold ? now + this.cooldownMs : 0 });
    }
}

/** Map-based LRU with per-entry expiry and a hard size limit. */
class BoundedTtlCache {
    constructor({ maxEntries = DEFAULT_CACHE_MAX_ENTRIES, now = () => Date.now() } = {}) {
        this.maxEntries = maxEntries;
        this.now = now;
        this.entries = new Map();
    }
    get size() { return this.entries.size; }
    get(key) {
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt <= this.now()) {
            this.entries.delete(key);
            return undefined;
        }
        // Move to the most recently used position
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry;
    }
    set(key, body, ttlMs) {
        this.entries.delete(key);
        this.entries.set(key, { body, expiresAt: this.now() + ttlMs });
        this.prune();
    }
    prune() {
        const at = this.now();
        for (const [key, entry] of this.entries) {
            if (entry.expiresAt <= at) this.entries.delete(key);
        }
        while (this.entries.size > this.maxEntries) {
            this.entries.delete(this.entries.keys().next().value);
        }
    }
    clear() { this.entries.clear(); }
}

const cacheKey = (method, params) => `${method}:${JSON.stringify(params)}`;

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode }, extra);

// A response the caller caused: return it, do not fail over, do not blame the server
class RpcCallerError extends Error {
    constructor(message, { statusCode = 400, rpcError } = {}) {
        super(message);
        this.statusCode = statusCode;
        this.rpcError = rpcError;
    }
}

// Server-side problems that justify trying the next endpoint and tripping the breaker
const isServerStatus = (status) => status >= 500 || status === 429;

// Successful responses that are worth caching
function isCacheable(method, body) {
    if (!body || body.error || body.result === undefined || body.result === null) return false;
    if (method === 'getLedgerEntries') return Array.isArray(body.result.entries) && body.result.entries.length > 0;
    return true;
}

function createRpcProxy({
    urls,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    cache = new BoundedTtlCache({ maxEntries: Number(process.env.RPC_PROXY_CACHE_MAX_ENTRIES) || DEFAULT_CACHE_MAX_ENTRIES, now }),
    breaker = new CircuitBreaker(),
    timeoutMs = Number(process.env.RPC_PROXY_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
    maxLedgerKeys = Number(process.env.RPC_PROXY_MAX_LEDGER_KEYS) || DEFAULT_MAX_LEDGER_KEYS,
}) {
    const endpoints = [...new Set((urls || []).filter(Boolean))];
    if (!endpoints.length) throw new Error('At least one Soroban RPC URL is required');
    const schemas = paramSchemas({ maxLedgerKeys });

    async function fetchWithTimeout(url, init) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`RPC endpoint timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
        try {
            const response = await fetchImpl(url, { ...init, signal: controller.signal });
            // Read the body under the same deadline: a server can stall after the headers
            const text = await response.text();
            return { response, text };
        } catch (error) {
            if (controller.signal.aborted) throw controller.signal.reason;
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    async function call({ method, params = [], id = null }) {
        if (!ALLOWED_METHODS.has(method)) throw httpError(400, `RPC method ${method} is not permitted`);
        const checked = schemas[method].safeParse(params);
        if (!checked.success) {
            const issue = checked.error.issues[0];
            throw httpError(400, `Invalid params for ${method}: ${issue.path.join('.') || 'params'} ${issue.message}`);
        }

        const key = cacheKey(method, params);
        const ttl = CACHE_TTLS[method];
        const cached = ttl && cache.get(key);
        if (cached) return { ...cached.body, id, cached: true };

        let lastError;
        for (const url of endpoints) {
            if (!breaker.available(url, now())) continue;
            let response;
            let text;
            try {
                ({ response, text } = await fetchWithTimeout(url, {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
                }));
            } catch (error) {
                // Network error or timeout
                breaker.failure(url, now());
                lastError = error;
                continue;
            }
            if (isServerStatus(response.status)) {
                breaker.failure(url, now());
                lastError = new Error(`RPC endpoint returned ${response.status}`);
                continue;
            }
            let body;
            try { body = JSON.parse(text); } catch { body = null; }
            if (!response.ok) {
                // Any other 4xx: the server is up and rejected this request
                breaker.success(url);
                throw new RpcCallerError(body?.error?.message || `RPC endpoint rejected the request (${response.status})`, { rpcError: body?.error });
            }
            if (!body || typeof body !== 'object') {
                // A 2xx without a JSON body is a broken server, not a bad request
                breaker.failure(url, now());
                lastError = new Error('RPC endpoint returned an invalid response');
                continue;
            }
            breaker.success(url);
            if (body.error) {
                throw new RpcCallerError(body.error.message || 'RPC request failed', { rpcError: body.error });
            }
            if (ttl && isCacheable(method, body)) cache.set(key, { ...body, id: null }, ttl);
            return body;
        }
        throw httpError(503, `Soroban RPC unavailable: ${lastError?.message || 'all endpoints are unhealthy'}`);
    }
    return { call, cache, breaker };
}

/**
 * Per-IP limiter for the public RPC routes, built on the shared limiter so it uses
 * Redis when configured and never keeps entries for idle IPs.
 */
function createIpWindowLimiter({ limit = 60, windowMs = 60_000, now = Date.now, store, name = 'rpc' } = {}) {
    return createRateLimiter({
        name,
        store: store || new MemoryStore({ now }),
        windowMs,
        limit,
        now,
        keyGenerator: (req) => req.ip || req.socket?.remoteAddress || 'unknown',
        message: 'RPC proxy rate limit exceeded',
    });
}

function registerRpcProxyRoute(app, { urls, fetchImpl, proxy, store, limiter } = {}) {
    const endpoints = urls || (process.env.SOROBAN_RPC_URLS || process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org').split(',').map((url) => url.trim());
    const service = proxy || createRpcProxy({ urls: endpoints, fetchImpl: fetchImpl || app.locals.fetchImpl || globalThis.fetch });
    const rateLimit = limiter || createIpWindowLimiter({ limit: Number(process.env.RPC_PROXY_RATE_LIMIT_MAX) || 60, store });
    app.locals.rpcProxy = service;
    app.locals.rpcProxyRateLimit = rateLimit;
    app.post('/rpc/proxy', rateLimit, async (req, res) => {
        const parsed = rpcRequestSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
        try {
            const body = await service.call(parsed.data);
            res.json(body);
        } catch (error) {
            if (error instanceof RpcCallerError && error.rpcError) {
                return res.status(error.statusCode).json({ jsonrpc: '2.0', id: parsed.data.id ?? null, error: error.rpcError });
            }
            res.status(error.statusCode || 502).json({ error: error.message });
        }
    });
    return rateLimit;
}

module.exports = {
    ALLOWED_METHODS,
    CACHE_TTLS,
    BoundedTtlCache,
    CircuitBreaker,
    RpcCallerError,
    createRpcProxy,
    createIpWindowLimiter,
    registerRpcProxyRoute,
};
