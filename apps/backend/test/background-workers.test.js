import { afterEach, describe, expect, it, vi } from 'vitest';
import { createScheduledWorker, startBackgroundWorkers } from '../background-workers.js';

const lockedSupabase = (acquired = true) => ({
  rpc: vi.fn(async (name) => ({
    data: name === 'acquire_background_worker_lock' ? acquired : true,
    error: null,
  })),
});

describe('scheduled background workers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts enabled workers and reports successful runs', async () => {
    vi.useFakeTimers();
    const supabase = lockedSupabase();
    const run = vi.fn(async () => ({ processed: 1 }));
    const recordSuccess = vi.fn();
    const manager = startBackgroundWorkers({
      supabase,
      env: {
        BACKGROUND_WORKERS_ENABLED: 'true',
        TEST_WORKER_ENABLED: 'true',
        DISABLED_WORKER_ENABLED: 'false',
        TEST_WORKER_INTERVAL_MS: '1000',
      },
      recordSuccess,
      definitions: {
        test_worker: {
          enabledEnv: 'TEST_WORKER_ENABLED',
          intervalEnv: 'TEST_WORKER_INTERVAL_MS',
          intervalMs: 2000,
          run,
        },
        disabled_worker: {
          enabledEnv: 'DISABLED_WORKER_ENABLED',
          intervalMs: 1000,
          run: vi.fn(),
        },
      },
    });

    expect([...manager.workers.keys()]).toEqual(['test_worker']);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();
    expect(recordSuccess).toHaveBeenCalledWith('test_worker');
    await manager.stop();
  });

  it('skips the run when another instance owns the worker lease', async () => {
    const run = vi.fn();
    const recordSuccess = vi.fn();
    const worker = createScheduledWorker({
      name: 'test_worker',
      run,
      supabase: lockedSupabase(false),
      intervalMs: 1000,
      recordSuccess,
    });

    await expect(worker.runOnce()).resolves.toEqual({ workerLockSkipped: true });
    expect(run).not.toHaveBeenCalled();
    expect(recordSuccess).not.toHaveBeenCalled();
    await worker.stop();
  });

  it('waits for an in-flight run to finish during shutdown', async () => {
    let finishRun;
    const worker = createScheduledWorker({
      name: 'test_worker',
      run: () => new Promise((resolve) => { finishRun = resolve; }),
      supabase: lockedSupabase(),
      intervalMs: 1000,
      recordSuccess: vi.fn(),
    });

    const running = worker.runOnce();
    const stopping = worker.stop();
    let stopped = false;
    stopping.then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finishRun();
    await Promise.all([running, stopping]);
    expect(stopped).toBe(true);
  });

  it('does not start any workers when the global switch is off', () => {
    const manager = startBackgroundWorkers({
      supabase: lockedSupabase(),
      env: { BACKGROUND_WORKERS_ENABLED: 'false' },
      definitions: { test_worker: { intervalMs: 1000, run: vi.fn() } },
    });
    expect(manager.workers.size).toBe(0);
  });
});
