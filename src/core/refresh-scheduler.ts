import { MAX_BACKOFF_MS } from './constants';
import { GitLabApiError } from './types';

export interface ScheduledTaskOptions {
  key: string;
  getIntervalMs: () => number;
  run: (signal: AbortSignal, epoch: number) => Promise<void>;
  maxBackoffMs?: number;
}

interface TaskState {
  options: ScheduledTaskOptions;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  controller: AbortController | null;
  consecutiveErrors: number;
  enabled: boolean;
  disposed: boolean;
}

/**
 * Non-reentrant, deduped refresh scheduler with exponential backoff and workspace epoch isolation.
 * - Uses chained `setTimeout` instead of `setInterval` so slow ticks never overlap.
 * - Deduplicates concurrent triggers for the same key.
 * - Supports `bumpEpoch()` on workspace switch to abort all in-flight requests and prevent stale writes.
 * - Supports `setPaused(true)` when panels are hidden to halt unnecessary background polling.
 */
export class RefreshScheduler {
  private readonly tasks = new Map<string, TaskState>();
  private epoch = 0;
  private paused = false;
  private disposed = false;

  getEpoch(): number {
    return this.epoch;
  }

  isPaused(): boolean {
    return this.paused;
  }

  isActive(key: string): boolean {
    const task = this.tasks.get(key);
    return Boolean(task && task.enabled && !task.disposed);
  }

  register(options: ScheduledTaskOptions): void {
    if (this.disposed) {return;}
    this.unregister(options.key);
    this.tasks.set(options.key, {
      options,
      timer: null,
      inFlight: null,
      controller: null,
      consecutiveErrors: 0,
      enabled: false,
      disposed: false
    });
  }

  unregister(key: string): void {
    const task = this.tasks.get(key);
    if (!task) {return;}
    task.disposed = true;
    task.enabled = false;
    if (task.timer !== null) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    task.controller?.abort();
    task.controller = null;
    this.tasks.delete(key);
  }

  start(key: string, runImmediately = false): void {
    if (this.disposed) {return;}
    const task = this.tasks.get(key);
    if (!task || task.disposed) {return;}
    task.enabled = true;
    task.consecutiveErrors = 0;

    if (this.paused) {
      return;
    }

    if (runImmediately) {
      void this.triggerNow(key);
    } else if (task.timer === null && task.inFlight === null) {
      this.scheduleNext(task);
    }
  }

  stop(key: string): void {
    const task = this.tasks.get(key);
    if (!task) {return;}
    task.enabled = false;
    task.consecutiveErrors = 0;
    if (task.timer !== null) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    task.controller?.abort();
    task.controller = null;
    task.inFlight = null;
  }

  /**
   * Executes a task immediately, deduplicating if an execution for the same key is already in flight.
   */
  triggerNow(key: string, options?: { resetBackoff?: boolean }): Promise<void> {
    const task = this.tasks.get(key);
    if (!task || task.disposed || this.disposed) {
      return Promise.resolve();
    }
    if (options?.resetBackoff) {
      task.consecutiveErrors = 0;
    }
    if (task.inFlight) {
      return task.inFlight;
    }
    if (task.timer !== null) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    return this.executeTask(task);
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) {return;}
    this.paused = paused;
    for (const task of this.tasks.values()) {
      if (paused) {
        if (task.timer !== null) {
          clearTimeout(task.timer);
          task.timer = null;
        }
      } else if (task.enabled && !task.disposed && task.inFlight === null && task.timer === null) {
        this.scheduleNext(task);
      }
    }
  }

  /**
   * Called on workspace switch: increments epoch and aborts all in-flight work.
   */
  bumpEpoch(): number {
    this.epoch += 1;
    for (const task of this.tasks.values()) {
      task.consecutiveErrors = 0;
      if (task.timer !== null) {
        clearTimeout(task.timer);
        task.timer = null;
      }
      task.controller?.abort();
      task.controller = null;
      task.inFlight = null;
    }
    return this.epoch;
  }

  dispose(): void {
    this.disposed = true;
    for (const key of Array.from(this.tasks.keys())) {
      this.unregister(key);
    }
  }

  private executeTask(task: TaskState): Promise<void> {
    const runEpoch = this.epoch;
    const controller = new AbortController();
    task.controller = controller;

    let promise!: Promise<void>;
    promise = (async () => {
      let retryAfterMs: number | undefined;
      let failed = false;
      try {
        await task.options.run(controller.signal, runEpoch);
        if (runEpoch === this.epoch) {
          task.consecutiveErrors = 0;
        }
      } catch (err) {
        if (controller.signal.aborted || runEpoch !== this.epoch) {
          return;
        }
        failed = true;
        if (err instanceof GitLabApiError) {
          retryAfterMs = err.retryAfterMs;
        }
        task.consecutiveErrors += 1;
      } finally {
        if (task.controller === controller) {
          task.controller = null;
        }
        if (task.inFlight === promise) {
          task.inFlight = null;
        }
        if (!this.disposed && !task.disposed && task.enabled && !this.paused && runEpoch === this.epoch) {
          this.scheduleNext(task, failed ? retryAfterMs : undefined);
        }
      }
    })();

    task.inFlight = promise;
    return promise;
  }

  private scheduleNext(task: TaskState, explicitRetryAfterMs?: number): void {
    if (task.timer !== null) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    const baseMs = Math.max(1000, task.options.getIntervalMs());
    const maxBackoff = task.options.maxBackoffMs ?? MAX_BACKOFF_MS;
    let delayMs = baseMs;

    if (explicitRetryAfterMs !== undefined && explicitRetryAfterMs > 0) {
      delayMs = Math.min(Math.max(baseMs, explicitRetryAfterMs), maxBackoff);
    } else if (task.consecutiveErrors > 0) {
      const multiplier = Math.min(2 ** task.consecutiveErrors, 16);
      delayMs = Math.min(baseMs * multiplier, maxBackoff);
    }

    task.timer = setTimeout(() => {
      task.timer = null;
      if (!this.disposed && !task.disposed && task.enabled && !this.paused) {
        void this.executeTask(task);
      }
    }, delayMs);
  }
}
