const crypto = require('crypto');
const { recordBackgroundWorkerSuccess } = require('./health-metrics');

const DEFAULT_LOCK_TTL_SECONDS = 300;
const DEFAULT_HEARTBEAT_MS = 60 * 1000;

const readInterval = (env, name, fallback) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive integer`);
    }
    return value;
};

const withBackgroundWorkerLock = async ({
    supabase,
    workerName,
    lockTtlSeconds = DEFAULT_LOCK_TTL_SECONDS,
    heartbeatMs = Math.max(1000, Math.min(DEFAULT_HEARTBEAT_MS, Math.floor(lockTtlSeconds * 1000 / 3))),
}, run) => {
    const lockToken = crypto.randomUUID();
    const { data: acquired, error: acquireError } = await supabase.rpc('acquire_background_worker_lock', {
        p_worker_name: workerName,
        p_lock_token: lockToken,
        p_ttl_seconds: lockTtlSeconds,
    });
    if (acquireError) throw acquireError;
    if (!acquired) return { workerLockSkipped: true };

    let heartbeatError = null;
    let heartbeatPending = false;
    const heartbeat = setInterval(async () => {
        if (heartbeatPending || heartbeatError) return;
        heartbeatPending = true;
        try {
            const { data: renewed, error } = await supabase.rpc('renew_background_worker_lock', {
                p_worker_name: workerName,
                p_lock_token: lockToken,
                p_ttl_seconds: lockTtlSeconds,
            });
            if (error) throw error;
            if (!renewed) throw new Error(`Lost lease for background worker "${workerName}"`);
        } catch (error) {
            heartbeatError = error;
        } finally {
            heartbeatPending = false;
        }
    }, heartbeatMs);
    heartbeat.unref?.();

    let result;
    let runError = null;
    try {
        result = await run();
    } catch (error) {
        runError = error;
    } finally {
        clearInterval(heartbeat);
    }

    let releaseError = null;
    try {
        const { data: released, error } = await supabase.rpc('release_background_worker_lock', {
            p_worker_name: workerName,
            p_lock_token: lockToken,
        });
        if (error) throw error;
        if (!released) throw new Error(`Could not release lease for background worker "${workerName}"`);
    } catch (error) {
        releaseError = error;
    }

    const errors = [runError, heartbeatError, releaseError].filter(Boolean);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
        throw new AggregateError(errors, `Background worker "${workerName}" failed while holding its lease`);
    }
    return result;
};

const createScheduledWorker = ({
    name,
    run,
    supabase,
    intervalMs,
    firstDelayMs = 0,
    lockTtlSeconds = DEFAULT_LOCK_TTL_SECONDS,
    logger = console,
    recordSuccess = recordBackgroundWorkerSuccess,
}) => {
    let stopped = false;
    let timer = null;
    let currentRun = null;

    const runOnce = () => {
        if (currentRun) return currentRun;
        currentRun = withBackgroundWorkerLock({ supabase, workerName: name, lockTtlSeconds }, run)
            .then((result) => {
                if (!result?.workerLockSkipped) recordSuccess(name);
                return result;
            })
            .finally(() => {
                currentRun = null;
            });
        return currentRun;
    };

    const tick = async () => {
        if (stopped) return;
        try {
            await runOnce();
        } catch (error) {
            logger.error?.(`Background worker "${name}" failed:`, error);
        }
        if (!stopped) {
            timer = setTimeout(tick, intervalMs);
            timer.unref?.();
        }
    };

    timer = setTimeout(tick, firstDelayMs);
    timer.unref?.();

    return {
        runOnce,
        async stop() {
            stopped = true;
            if (timer) clearTimeout(timer);
            await currentRun;
        },
    };
};

const startBackgroundWorkers = ({
    supabase,
    definitions,
    env = process.env,
    logger = console,
    recordSuccess = recordBackgroundWorkerSuccess,
}) => {
    const workers = new Map();
    if (!supabase) return { workers, async stop() {} };
    if (env.BACKGROUND_WORKERS_ENABLED === 'false') return { workers, async stop() {} };

    const lockTtlSeconds = readInterval(env, 'BACKGROUND_WORKER_LOCK_TTL_SECONDS', DEFAULT_LOCK_TTL_SECONDS);
    for (const [name, definition] of Object.entries(definitions)) {
        if (!definition || typeof definition.run !== 'function') continue;
        if (definition.enabledEnv && env[definition.enabledEnv] === 'false') continue;

        const intervalMs = readInterval(env, definition.intervalEnv, definition.intervalMs);
        const firstDelayMs = typeof definition.firstDelayMs === 'function'
            ? definition.firstDelayMs()
            : definition.firstDelayMs ?? 0;
        workers.set(name, createScheduledWorker({
            name,
            run: definition.run,
            supabase,
            intervalMs,
            firstDelayMs,
            lockTtlSeconds,
            logger,
            recordSuccess,
        }));
    }

    return {
        workers,
        async stop() {
            await Promise.all([...workers.values()].map((worker) => worker.stop()));
        },
    };
};

module.exports = {
    DEFAULT_LOCK_TTL_SECONDS,
    withBackgroundWorkerLock,
    createScheduledWorker,
    startBackgroundWorkers,
};
