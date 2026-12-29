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

/** Why the bridge stops serving on this machine. */
export type StopMode =
  /** Finished up on purpose: leave everything on disk, the other machine continues it. */
  | 'handover'
  /** The other machine is already acting: kill, say nothing, register nothing. */
  | 'lost'
  /**
   * The process is going away while it is unclear who is on duty: end
   * everything and say nothing, but leave the records on disk as they are.
   * The next start goes on from them, or the other machine's copy replaces them.
   */
  | 'suspended'
  /** The process is going away. */
  | 'shutdown';

export interface DutySource {
  state(): DutyState;
  /** This machine's name in the pair. */
  machine: string;
  /** On duty only while the other machine cannot be: what can wait for it, waits. */
  standIn: boolean;
  /** What this machine cannot do. */
  limits?: DutyLimits;
}

export interface DutyLimits {
  /** Scheduled jobs that need something only the other machine reaches: left for it. */
  jobs: ReadonlySet<string>;
  /** Told to every agent run on this machine, so that it says so instead of trying around it. */
  note?: string;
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

/** This machine's name in the pair; undefined on a single machine. */
export function dutyMachine(): string | undefined {
  return source?.machine;
}

/** 从机代班: housekeeping (课堂精练, jobs this machine cannot do) is left for the primary. */
export function standingIn(): boolean {
  return source?.standIn ?? false;
}

/** What this machine cannot do; nothing is off limits on a single machine. */
export function dutyLimits(): DutyLimits {
  return source?.limits ?? { jobs: new Set() };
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

const holds = new Set<symbol>();

/** 交班收尾: what is running goes on, nothing new starts until the returned function is called. */
export function holdNewWork(): () => void {
  const hold = Symbol('hold');
  holds.add(hold);
  return () => void holds.delete(hold);
}

/** Whether a turn, a scheduled job or a resume may start right now. */
export function mayStartWork(): boolean {
  return holds.size === 0 && onDuty();
}

/** 换班中: still on duty and taking messages in, but what they ask for is started by the other machine. */
export function handingOver(): boolean {
  return holds.size > 0 && onDuty();
}

/** Thrown by outbound calls of a machine that is no longer on duty. */
export class NotOnDutyError extends Error {
  constructor(what: string) {
    super(`not on duty: ${what}`);
    this.name = 'NotOnDutyError';
  }
}
