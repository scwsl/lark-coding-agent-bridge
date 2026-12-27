import { performance } from 'node:perf_hooks';

/**
 * Two clocks, because either one alone lies in a way that matters here. The
 * monotonic clock may stand still while the machine sleeps; the wall clock
 * jumps when it is set. A reading holds both.
 */
export interface Moment {
  wall: number;
  mono: number;
}

export interface HaClock {
  now(): Moment;
}

export const systemClock: HaClock = {
  now: () => ({ wall: Date.now(), mono: performance.now() }),
};

/**
 * Time since `from`, never less than what really passed: what the machine on
 * duty measures its own lease with. Expiring early costs a pause, expiring
 * late costs two machines answering at once.
 */
export function elapsedAtMost(clock: HaClock, from: Moment): number {
  const now = clock.now();
  return Math.max(now.wall - from.wall, now.mono - from.mono);
}

/**
 * Time from `from` to `to`, never more than what really passed: what the
 * waiting machine measures the other one's silence with.
 */
export function elapsedAtLeast(from: Moment, to: Moment): number {
  return Math.max(0, Math.min(to.wall - from.wall, to.mono - from.mono));
}
