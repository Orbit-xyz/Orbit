'use strict';

const crypto = require('crypto');
const client = require('prom-client');
const Redis = require('ioredis');

const FIVE_MINUTES_MS = 5 * 60 * 1000;
// Accepted lateness and clock skew of occurred_at (#497). Events outside these limits
// get a 400. The idempotency key is kept longer than the oldest accepted event, so a
// retry of an accepted event is always recognised.
const DEFAULT_MAX_EVENT_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const EVENT_TTL_SECONDS = 48 * 60 * 60;

const { businessRegistry } = require('./health-metrics');
const lateEventsTotal = new client.Counter({
    name: 'orbit_usage_events_late_total',
    help: 'Usage events accepted for a window that had already closed; they are saved as a new batch',
    registers: [businessRegistry],
});
const rejectedEventsTotal = new client.Counter({
    name: 'orbit_usage_events_rejected_total',
    help: 'Usage events rejected with a 400, by reason',
    labelNames: ['reason'],
    registers: [businessRegistry],
});
const batchesCommittedTotal = new client.Counter({
    name: 'orbit_usage_batches_committed_total',
    help: 'Usage batches saved by the rollup; replayed batches were already saved before a crash',
    labelNames: ['outcome'],
    registers: [businessRegistry],
});

// KEYS: event dedupe key, window hash, window index. Counts an event exactly once.
const INGEST_LUA = `
if redis.call('SET', KEYS[1], '1', 'EX', ARGV[1], 'NX') == false then return 0 end
redis.call('HINCRBY', KEYS[2], 'quantity', ARGV[2])
redis.call('HINCRBY', KEYS[2], 'events', 1)
redis.call('HSETNX', KEYS[2], 'merchant_id', ARGV[3])
redis.call('HSETNX', KEYS[2], 'subscription_id', ARGV[4])
redis.call('HSETNX', KEYS[2], 'metric', ARGV[5])
redis.call('HSETNX', KEYS[2], 'window_start', ARGV[6])
redis.call('ZADD', KEYS[3], ARGV[6], KEYS[2])
redis.call('EXPIRE', KEYS[2], ARGV[1])
redis.call('EXPIRE', KEYS[3], ARGV[1])
return 1`;

// KEYS: window hash, window index, batch hash, batch index. ARGV: batch id.
// Moves a closed window to its own batch in one atomic step (#497). An event that
// arrives afterwards creates a fresh window hash, which becomes the next batch,
// so nothing written between reading a window and deleting it can be lost.
const CLAIM_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('ZREM', KEYS[2], KEYS[1])
  return 0
end
redis.call('RENAME', KEYS[1], KEYS[3])
redis.call('HSET', KEYS[3], 'batch_id', ARGV[1])
redis.call('PERSIST', KEYS[3])
redis.call('ZREM', KEYS[2], KEYS[1])
redis.call('ZADD', KEYS[4], redis.call('HGET', KEYS[3], 'window_start'), KEYS[3])
return 1`;

const windowStart = (at) => Math.floor(new Date(at).getTime() / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
const safePart = (value) => encodeURIComponent(String(value));
const newBatchId = (windowKey) => `${windowKey}#${crypto.randomUUID()}`;

// Validates occurred_at against the accepted window. Returns null or a reason code.
function checkOccurredAt(occurredAt, {
    now = Date.now(),
    maxAgeMs = Number(process.env.USAGE_MAX_EVENT_AGE_MS) || DEFAULT_MAX_EVENT_AGE_MS,
    maxFutureSkewMs = Number(process.env.USAGE_MAX_FUTURE_SKEW_MS) || DEFAULT_MAX_FUTURE_SKEW_MS,
} = {}) {
    const at = Date.parse(occurredAt);
    if (!Number.isFinite(at)) return 'invalid_occurred_at';
    if (at < now - maxAgeMs) return 'too_old';
    if (at > now + maxFutureSkewMs) return 'in_future';
    return null;
}

const isLate = (occurredAt, now = Date.now()) => windowStart(occurredAt) < windowStart(now);

class RedisUsageBuffer {
    constructor(client, { prefix = 'orbit:usage:', eventTtlSeconds = EVENT_TTL_SECONDS } = {}) {
        this.client = client;
        this.prefix = prefix || 'orbit:usage:';
        this.eventTtlSeconds = eventTtlSeconds;
        if (typeof client.orbitUsageIngest !== 'function') {
            client.defineCommand('orbitUsageIngest', { numberOfKeys: 3, lua: INGEST_LUA });
        }
        if (typeof client.orbitUsageClaim !== 'function') {
            client.defineCommand('orbitUsageClaim', { numberOfKeys: 4, lua: CLAIM_LUA });
        }
    }
    get windowIndex() { return `${this.prefix}windows`; }
    get batchIndex() { return `${this.prefix}batches`; }
    async ingest({ merchantId, subscriptionId, metric, quantity, idempotencyKey, occurredAt }) {
        const bucket = windowStart(occurredAt);
        const aggregateKey = `${this.prefix}window:${bucket}:${safePart(merchantId)}:${safePart(subscriptionId)}:${safePart(metric)}`;
        const accepted = await this.client.orbitUsageIngest(
            `${this.prefix}event:${safePart(merchantId)}:${safePart(idempotencyKey)}`,
            aggregateKey,
            this.windowIndex,
            this.eventTtlSeconds, quantity, merchantId, subscriptionId, metric, bucket,
        );
        return { accepted: Number(accepted) === 1, windowStart: new Date(bucket).toISOString() };
    }
    toRow(key, value) {
        return {
            key,
            batch_id: value.batch_id ?? null,
            merchant_id: value.merchant_id,
            subscription_id: value.subscription_id,
            metric: value.metric,
            quantity: value.quantity,
            events: Number(value.events),
            window_start: new Date(Number(value.window_start)).toISOString(),
        };
    }
    // Read-only view of the open windows that have closed (not yet claimed)
    async closedWindows(before) {
        const keys = await this.client.zrangebyscore(this.windowIndex, '-inf', windowStart(before) - 1);
        const rows = [];
        for (const key of keys) {
            const value = await this.client.hgetall(key);
            if (value?.merchant_id) rows.push(this.toRow(key, value));
        }
        return rows;
    }
    // Claims every closed window as a new batch, then returns all unsaved batches,
    // including ones claimed by a rollup that stopped before acknowledging them.
    async claimBatches(before) {
        const keys = await this.client.zrangebyscore(this.windowIndex, '-inf', windowStart(before) - 1);
        for (const key of keys) {
            const batchId = newBatchId(key.slice(this.prefix.length));
            await this.client.orbitUsageClaim(key, this.windowIndex, `${this.prefix}batch:${batchId}`, this.batchIndex, batchId);
        }
        const batchKeys = await this.client.zrange(this.batchIndex, 0, -1);
        const batches = [];
        for (const key of batchKeys) {
            const value = await this.client.hgetall(key);
            if (value?.merchant_id && value.batch_id) batches.push(this.toRow(key, value));
            else await this.client.zrem(this.batchIndex, key);
        }
        return batches;
    }
    async acknowledge(key) {
        await this.client.multi().del(key).zrem(this.batchIndex, key).zrem(this.windowIndex, key).exec();
    }
}

class MemoryUsageBuffer {
    constructor() { this.events = new Set(); this.windows = new Map(); this.batches = new Map(); }
    async ingest(input) {
        const eventKey = `${input.merchantId}:${input.idempotencyKey}`;
        const bucket = windowStart(input.occurredAt);
        if (this.events.has(eventKey)) return { accepted: false, windowStart: new Date(bucket).toISOString() };
        this.events.add(eventKey);
        const key = `memory:${bucket}:${input.merchantId}:${input.subscriptionId}:${input.metric}`;
        const row = this.windows.get(key) || { key, merchant_id: input.merchantId, subscription_id: input.subscriptionId, metric: input.metric, window_start: new Date(bucket).toISOString(), quantity: 0, events: 0 };
        row.quantity += input.quantity; row.events += 1; this.windows.set(key, row);
        return { accepted: true, windowStart: row.window_start };
    }
    async closedWindows(before) { const cutoff = windowStart(before); return [...this.windows.values()].filter((row) => Date.parse(row.window_start) < cutoff); }
    async claimBatches(before) {
        for (const row of await this.closedWindows(before)) {
            this.windows.delete(row.key);
            const batchId = newBatchId(row.key);
            this.batches.set(batchId, { ...row, key: batchId, batch_id: batchId });
        }
        return [...this.batches.values()];
    }
    async acknowledge(key) { this.batches.delete(key); this.windows.delete(key); }
}

// Saves every closed window (#497). Each claimed batch has its own id, which
// commit_usage_window records once and adds to the hourly total, so a late batch
// for an hour that was already saved is added rather than dropped, and replaying a
// batch after a crash (saved but not yet acknowledged) does not count it twice.
async function rollupUsage({ buffer, supabase, now = new Date() }) {
    const batches = buffer.claimBatches ? await buffer.claimBatches(now) : await buffer.closedWindows(now);
    let committed = 0;
    let duplicates = 0;
    for (const row of batches) {
        const { data, error } = await supabase.rpc('commit_usage_window', {
            p_window_key: row.batch_id || row.key, p_merchant_id: row.merchant_id, p_subscription_id: row.subscription_id,
            p_metric: row.metric, p_window_start: row.window_start, p_quantity: row.quantity, p_event_count: row.events,
        });
        // Leave the batch in place: the next rollup retries it with the same id
        if (error) throw error;
        if (data === false) {
            duplicates += 1;
            batchesCommittedTotal.inc({ outcome: 'replayed' });
        } else {
            committed += 1;
            batchesCommittedTotal.inc({ outcome: 'committed' });
        }
        await buffer.acknowledge(row.key);
    }
    return { scanned: batches.length, committed, duplicates };
}

function reconcileUsage(quantity, limit) {
    const consumed = BigInt(quantity);
    const allowance = limit == null ? null : BigInt(limit);
    const remaining = allowance == null ? null : (allowance > consumed ? allowance - consumed : 0n);
    const overage = allowance == null || allowance >= consumed ? 0n : consumed - allowance;
    return { quantity: consumed.toString(), limit: allowance?.toString() ?? null, remaining: remaining?.toString() ?? null, overage: overage.toString(), status: allowance != null && consumed > allowance ? 'over_limit' : 'within_limit' };
}

function createUsageBufferFromEnv(env = process.env) {
    if (!env.REDIS_URL) return null;
    // Remember idempotency keys for at least an hour longer than the oldest accepted event
    const maxAgeSeconds = Math.ceil((Number(env.USAGE_MAX_EVENT_AGE_MS) || DEFAULT_MAX_EVENT_AGE_MS) / 1000);
    return new RedisUsageBuffer(new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1 }), {
        prefix: env.USAGE_REDIS_PREFIX,
        eventTtlSeconds: Math.max(EVENT_TTL_SECONDS, maxAgeSeconds + 3600),
    });
}

const OCCURRED_AT_ERRORS = Object.freeze({
    invalid_occurred_at: 'occurred_at must be an ISO 8601 timestamp',
    too_old: 'occurred_at is older than the accepted usage window (USAGE_MAX_EVENT_AGE_MS, default 24 hours)',
    in_future: 'occurred_at is in the future (USAGE_MAX_FUTURE_SKEW_MS, default 5 minutes)',
});

function registerUsageRoutes(app, { getSupabase, authenticateMerchant, getBuffer, now = Date.now, maxAgeMs, maxFutureSkewMs }) {
    const limits = () => ({ now: now(), maxAgeMs, maxFutureSkewMs });
    const ownershipCache = new Map();
    app.post('/usage-records', authenticateMerchant, async (req, res) => {
        const { subscription_id, metric, quantity, idempotency_key, occurred_at } = req.body || {};
        if (typeof subscription_id !== 'string' || typeof metric !== 'string' || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(metric)
            || !Number.isSafeInteger(quantity) || quantity <= 0 || typeof idempotency_key !== 'string' || idempotency_key.length < 8 || idempotency_key.length > 128
            || (occurred_at !== undefined && occurred_at !== null && typeof occurred_at !== 'string')) {
            rejectedEventsTotal.inc({ reason: 'invalid_body' });
            return res.status(400).json({ error: 'subscription_id, metric, positive integer quantity and idempotency_key are required' });
        }
        const occurredAt = occurred_at || new Date(now()).toISOString();
        const timeProblem = checkOccurredAt(occurredAt, limits());
        if (timeProblem) {
            rejectedEventsTotal.inc({ reason: timeProblem });
            return res.status(400).json({ error: OCCURRED_AT_ERRORS[timeProblem], code: timeProblem });
        }
        const supabase = getSupabase();
        const buffer = getBuffer();
        if (!supabase || !buffer) return res.status(503).json({ error: 'Usage ingestion requires database and Redis configuration' });
        const ownershipKey = req.merchant.id + ':' + subscription_id;
        let owned = ownershipCache.get(ownershipKey);
        if (!owned || owned.expiresAt <= Date.now()) {
            const { data: subscription, error } = await supabase.from('subscriptions').select('id, plans!inner(merchant_id)').eq('id', subscription_id).eq('plans.merchant_id', req.merchant.id).maybeSingle();
            if (error) throw error;
            if (!subscription) return res.status(404).json({ error: 'Subscription not found' });
            if (ownershipCache.size > 10000) ownershipCache.clear();
            owned = { expiresAt: Date.now() + 300000 };
            ownershipCache.set(ownershipKey, owned);
        }
        const result = await buffer.ingest({ merchantId: req.merchant.id, subscriptionId: subscription_id, metric, quantity, idempotencyKey: idempotency_key, occurredAt });
        const late = result.accepted && isLate(occurredAt, now());
        if (late) lateEventsTotal.inc();
        return res.status(result.accepted ? 202 : 200).json({ accepted: result.accepted, duplicate: !result.accepted, late, window_start: result.windowStart });
    });
    app.get('/usage-reconciliation/:subscriptionId', authenticateMerchant, async (req, res) => {
        const supabase = getSupabase();
        if (!supabase) return res.status(503).json({ error: 'Database not configured' });
        const { data: subscription, error } = await supabase.from('subscriptions').select('id,next_billing_date,plans!inner(merchant_id,usage_metric,usage_limit,interval_seconds)').eq('id', req.params.subscriptionId).eq('plans.merchant_id', req.merchant.id).maybeSingle();
        if (error) throw error;
        if (!subscription) return res.status(404).json({ error: 'Subscription not found' });
        const end = new Date(subscription.next_billing_date);
        const start = new Date(end.getTime() - Number(subscription.plans.interval_seconds) * 1000);
        const { data: rollups, error: rollupError } = await supabase.from('usage_rollups').select('quantity').eq('merchant_id', req.merchant.id).eq('subscription_id', subscription.id).eq('metric', subscription.plans.usage_metric).gte('hour_start', start.toISOString()).lt('hour_start', end.toISOString());
        if (rollupError) throw rollupError;
        const quantity = (rollups || []).reduce((sum, row) => sum + BigInt(row.quantity), 0n);
        res.json({ subscription_id: subscription.id, metric: subscription.plans.usage_metric, period_start: start.toISOString(), period_end: end.toISOString(), ...reconcileUsage(quantity, subscription.plans.usage_limit) });
    });
    app.post('/usage-rollups/run', authenticateMerchant, async (req, res) => {
        const buffer = getBuffer(), supabase = getSupabase();
        if (!buffer || !supabase) return res.status(503).json({ error: 'Usage rollup is not configured' });
        res.json(await rollupUsage({ buffer, supabase }));
    });
}

module.exports = {
    FIVE_MINUTES_MS,
    DEFAULT_MAX_EVENT_AGE_MS,
    DEFAULT_MAX_FUTURE_SKEW_MS,
    reconcileUsage,
    windowStart,
    checkOccurredAt,
    isLate,
    RedisUsageBuffer,
    MemoryUsageBuffer,
    rollupUsage,
    createUsageBufferFromEnv,
    registerUsageRoutes,
};
