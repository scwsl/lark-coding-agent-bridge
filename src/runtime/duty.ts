/**
 * 值班闸门. With two machines hosting the same bot (`src/ha/`), only the one
 * holding the lease may act; the other must not answer, start runs or send.
 * Everything that acts asks here first.
 *
 * Without a source — every ordinary, single-machine bridge — the gate is
 * always open and costs one property read.
 *
 * `state()` is evaluated at the moment of use, never cached: a laptop that
 * slept through a takeover resumes mid-function, before any timer had a
 * chance to run, and must read `suspended` right there.
 */
export type DutyState =
  /** Holding a valid lease. */
  | 'on'
  /** The lease ran out and nobody else is known to have it: hold still, it is usually won back within seconds. */
  | 'suspended'
  /** The other machine is on duty: whatever was in progress here is void. */
  | 'off';

export interface DutySource {
  state(): DutyState;
}

let source: DutySource | undefined;
const waiters = new Set<() => void>();

/** Puts the gate under the control of `next` (dual host), or removes it (`undefined`). */
export function installDuty(next: DutySource | undefined): void {
  source = next;
  dutyChanged();
}

export function dutyState(): DutyState {
  return source ? source.state() : 'on';
}

export function onDuty(): boolean {
  return dutyState() === 'on';
}

/** Whether two machines share this bot at all. */
export function dutyShared(): boolean {
  return source !== undefined;
}

/** To be called by the source whenever `state()` starts to answer differently. */
export function dutyChanged(): void {
  if (dutyState() === 'suspended') return;
  const pending = [...waiters];
  waiters.clear();
  for (const wake of pending) wake();
}

/**
 * Resolves once it is clear who is on duty: `true` to go ahead, `false` to
 * drop what one was doing. Immediate unless the state is `suspended`.
 */
export async function dutySettled(): Promise<boolean> {
  for (;;) {
    const state = dutyState();
    if (state !== 'suspended') return state === 'on';
    await new Promise<void>((resolve) => waiters.add(resolve));
  }
}

/** Thrown by outbound calls of a machine that is no longer on duty. */
export class NotOnDutyError extends Error {
  constructor(what: string) {
    super(`not on duty: ${what}`);
    this.name = 'NotOnDutyError';
  }
}
