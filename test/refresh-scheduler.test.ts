import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RefreshScheduler } from '../src/core/refresh-scheduler';
import { GitLabApiError } from '../src/core/types';

describe('RefreshScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('deduplicates concurrent triggers and avoids re-entrant timers', async () => {
    const scheduler = new RefreshScheduler();
    let resolveRun!: () => void;
    let runs = 0;

    scheduler.register({
      key: 'pipelines',
      getIntervalMs: () => 10_000,
      run: async () => {
        runs += 1;
        await new Promise<void>((r) => {
          resolveRun = r;
        });
      }
    });

    scheduler.start('pipelines', false);
    const p1 = scheduler.triggerNow('pipelines');
    const p2 = scheduler.triggerNow('pipelines');
    expect(runs).toBe(1);

    // Advancing timer while in flight must not spawn a second concurrent tick
    await vi.advanceTimersByTimeAsync(20_000);
    expect(runs).toBe(1);

    resolveRun();
    await Promise.all([p1, p2]);

    // After completion, next scheduled tick fires after 10s
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runs).toBe(2);

    scheduler.dispose();
  });

  it('backs off on errors and respects Retry-After on 429', async () => {
    const scheduler = new RefreshScheduler();
    let runs = 0;

    scheduler.register({
      key: 'pipelines',
      getIntervalMs: () => 5_000,
      run: async () => {
        runs += 1;
        if (runs === 1) {
          throw new GitLabApiError({
            code: 'rate_limited',
            status: 429,
            retryAfterMs: 15_000,
            message: 'Too many requests'
          });
        }
      }
    });

    scheduler.start('pipelines', true);
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);

    // Must not run at 5s or 10s because Retry-After was 15s
    await vi.advanceTimersByTimeAsync(14_000);
    expect(runs).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toBe(2);

    scheduler.dispose();
  });

  it('aborts in-flight requests and increments epoch on rapid workspace switches', async () => {
    const scheduler = new RefreshScheduler();
    const abortedSignals: boolean[] = [];
    const appliedEpochs: number[] = [];

    scheduler.register({
      key: 'pipelines',
      getIntervalMs: () => 10_000,
      run: async (signal, epoch) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            abortedSignals.push(true);
            resolve();
          });
          setTimeout(() => {
            if (!signal.aborted && epoch === scheduler.getEpoch()) {
              appliedEpochs.push(epoch);
            }
            resolve();
          }, 200);
        });
      }
    });

    scheduler.start('pipelines', true);
    await vi.advanceTimersByTimeAsync(50);

    // Switch workspace twice rapidly
    scheduler.bumpEpoch();
    const finalEpoch = scheduler.bumpEpoch();
    scheduler.start('pipelines', true);

    await vi.advanceTimersByTimeAsync(300);

    expect(abortedSignals.length).toBeGreaterThanOrEqual(1);
    expect(appliedEpochs).toEqual([finalEpoch]);

    scheduler.dispose();
  });

  it('stops all timers on pause and dispose', async () => {
    const scheduler = new RefreshScheduler();
    let runs = 0;
    scheduler.register({
      key: 'jobs',
      getIntervalMs: () => 5_000,
      run: async () => {
        runs += 1;
      }
    });

    scheduler.start('jobs', false);
    scheduler.setPaused(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(runs).toBe(0);

    scheduler.setPaused(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toBe(1);

    scheduler.dispose();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runs).toBe(1);
  });
});
