import { elapsedAtLeast, elapsedAtMost, type HaClock, type Moment } from './clock';

/**
 * 值班权: who may act. The rules that keep two machines from acting at once,
 * whatever the network does between them:
 *
 *  1. The holder may act for {@link HaTimings.leaseMs} counted from the moment
 *     it *sent* its last successful renewal — not from when the answer came.
 *  2. A renewal through the board or the witness only counts if the lease was
 *     still valid both when it was sent and when it returned. Once run out, a
 *     lease is never revived that way: the next term has to be won.
 *  3. The other machine tries for the next term only if it looked at every
 *     channel and the last sign of life was {@link HaTimings.takeoverMs}
 *     before that look began. `takeoverMs > leaseMs`, so by the time it may
 *     try, the holder has already stopped by rule 1.
 *  4. A term is won by creating its record on the board, which Feishu lets
 *     succeed once per term. The next term after `n` is always `n + 1`, also
 *     when an attempt has to be repeated: two machines trying for different
 *     numbers could both succeed.
 *  5. A promise from the other machine not to try (given over the direct
 *     link) renews the lease even after it ran out: that machine is the only
 *     other contender. It never promises while trying, nor for any term below
 *     the highest one it ever tried for — a creation whose answer got lost may
 *     still take effect later, even after a restart (`HaMemory.claim`).
 *  6. A machine may take up its own latest term again without waiting, but
 *     only one it knows to have claimed; by rule 5 it cannot have let the
 *     other machine continue an earlier one since.
 *
 * No step asks the two machines to reach each other: both online but cut off
 * from one another, they still read the same board.
 */
export interface HaTimings {
  /** How long the holder may act after a renewal was sent. */
  leaseMs: number;
  /** How long the holder must have been silent before the other may take over. */
  takeoverMs: number;
}

export const DEFAULT_TIMINGS: HaTimings = { leaseMs: 90_000, takeoverMs: 150_000 };

export interface Term {
  epoch: number;
  recordId: string;
}

/** The holder's side: a term plus how long it is good for. */
export class Lease {
  private held: Term | undefined;
  private validFrom: Moment | undefined;

  constructor(
    private readonly clock: HaClock,
    private readonly timings: HaTimings,
  ) {}

  get term(): Term | undefined {
    return this.held;
  }

  /** May this machine act right now? */
  valid(): boolean {
    return this.remainingMs() > 0;
  }

  remainingMs(): number {
    if (!this.held || !this.validFrom) return 0;
    return Math.max(0, this.timings.leaseMs - elapsedAtMost(this.clock, this.validFrom));
  }

  /** A new term was won; the request that won it went out at `sentAt`. */
  win(term: Term, sentAt: Moment): void {
    this.held = term;
    this.validFrom = sentAt;
  }

  /** What a renewal must be started with (rule 2: valid when sent). `undefined` = too late to renew. */
  startRenewal(): Moment | undefined {
    return this.valid() ? this.clock.now() : undefined;
  }

  /** A renewal through the board or the witness came back; `false` when it came too late to count. */
  renewed(sentAt: Moment): boolean {
    if (!this.valid()) return false;
    this.extend(sentAt);
    return true;
  }

  /** The other machine promised to stay out; the promise was asked for at `sentAt`. */
  promised(epoch: number, sentAt: Moment): boolean {
    if (!this.held || this.held.epoch !== epoch) return false;
    this.extend(sentAt);
    return true;
  }

  /** The same holder's later record (a creation that took effect late) stands for the lease from now on. */
  adopt(term: Term): void {
    if (this.held) this.held = term;
  }

  /** The record behind the term is gone: stop acting now, win the next one. */
  expire(): void {
    this.validFrom = undefined;
  }

  drop(): void {
    this.held = undefined;
    this.validFrom = undefined;
  }

  private extend(sentAt: Moment): void {
    if (this.validFrom && sentAt.wall < this.validFrom.wall && sentAt.mono < this.validFrom.mono) return;
    this.validFrom = sentAt;
  }
}

/** The other side: how long the holder has shown no sign of life. */
export class Silence {
  private since: Moment;
  private readonly seen = new Map<string, string>();

  constructor(private readonly clock: HaClock) {
    this.since = clock.now();
  }

  /**
   * How long it lasted when the look that started at `lookedAt` found nothing
   * new. Not simply "until now": the machine may have slept since that look,
   * and time nobody was watching proves nothing.
   */
  ms(lookedAt: Moment = this.clock.now()): number {
    return elapsedAtLeast(this.since, lookedAt);
  }

  /** A sign of life that needs no comparison, e.g. a call over the direct link. */
  heard(): void {
    this.since = this.clock.now();
  }

  /**
   * What `channel` shows now. Anything different from last time is a sign of
   * life; so is the first look, since nothing is known about the time before.
   */
  observe(channel: string, value: string): boolean {
    if (this.seen.get(channel) === value) return false;
    this.seen.set(channel, value);
    this.heard();
    return true;
  }

  /** What `channel` will show, learned elsewhere: finding it there is no news. */
  expect(channel: string, value: string): void {
    this.seen.set(channel, value);
  }
}
