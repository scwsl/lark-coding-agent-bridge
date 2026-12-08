import { log, reportMetric } from '../core/logger';

/**
 * FIFO concurrency cap for claude runs. Especially useful in topic-group
 * scenarios where each topic spawns its own run — without a cap, a single
 * busy group could trivially explode to dozens of concurrent claude
 * subprocesses, drowning RAM and Anthropic API rate limit.
 *
 * Use:
 *   const pool = new ProcessPool();
 *   const release = await pool.acquire();
 *   try { ... } finally { release(); }
 *
 * The cap is read fresh each `acquire()`, so `/config maxConcurrentRuns`
 * takes effect for the next run that asks for a slot.
 */
/** Where a caller stands when it has to wait for a slot. */
export interface PoolWait {
  /** Waiters queued before it. */
  ahead: number;
  active: number;
  cap: number;
}

export class ProcessPool {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  /** Snapshot of the cap captured at the moment acquire() decided to wait. */
  private cap: () => number;

  constructor(cap: () => number) {
    this.cap = cap;
  }

  /**
   * `onWait` is told, synchronously, when the caller has to queue: how many
   * waiters are ahead of it, and how full the pool is.
   */
  async acquire(onWait?: (wait: PoolWait) => void): Promise<() => void> {
    if (this.active < this.cap()) {
      this.active++;
      log.info('pool', 'acquired', { active: this.active, cap: this.cap() });
      reportMetric('pool_active', this.active);
      return () => this.release();
    }
    log.info('pool', 'wait', { active: this.active, cap: this.cap(), waiting: this.waiters.length + 1 });
    reportMetric('pool_waiting', this.waiters.length + 1);
    const wait: PoolWait = { ahead: this.waiters.length, active: this.active, cap: this.cap() };
    const queued = new Promise<void>((resolve) => this.waiters.push(resolve));
    try {
      onWait?.(wait);
    } catch (err) {
      log.warn('pool', 'on-wait-failed', { err: String(err) });
    }
    await queued;
    this.active++;
    log.info('pool', 'acquired', { active: this.active, cap: this.cap() });
    reportMetric('pool_active', this.active);
    return () => this.release();
  }

  tryAcquire(): (() => void) | undefined {
    if (this.active >= this.cap()) {
      log.info('pool', 'full', { active: this.active, cap: this.cap() });
      return undefined;
    }
    this.active++;
    log.info('pool', 'acquired', { active: this.active, cap: this.cap() });
    return () => this.release();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    log.info('pool', 'released', { active: this.active });
    reportMetric('pool_active', this.active);
    // Wake the next waiter if there's headroom. If cap was just lowered
    // via /config, this naturally throttles by not waking.
    if (this.active < this.cap() && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  snapshot(): { active: number; waiting: number; cap: number } {
    return { active: this.active, waiting: this.waiters.length, cap: this.cap() };
  }
}
