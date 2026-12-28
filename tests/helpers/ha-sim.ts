import { TermRowGoneError, type Board, type NewTerm, type TermPatch, type TermRecord } from '../../src/ha/board';
import type { HaClock } from '../../src/ha/clock';
import {
  HaController,
  type DutyService,
  type HaEvent,
  type HaIntervals,
  type HaMemory,
  type HaRole,
  type TakeoverInfo,
} from '../../src/ha/controller';
import type { PeerClient } from '../../src/ha/peer';
import type { StopMode } from '../../src/runtime/duty';
import type { Witness } from '../../src/ha/witness';

/**
 * Two machines, a board, a witness message and a direct link, all in virtual
 * time: every call takes a while, may be lost before or after it took
 * effect, and a machine can go offline, sleep (its timers stop, its wall
 * clock does not) or crash at any moment.
 */

export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Scheduled {
  at: number;
  seq: number;
  fn: () => void;
}

export class World {
  now = 0;
  private seq = 0;
  private readonly heap: Scheduled[] = [];
  readonly rows: TermRecord[] = [];
  private readonly takenEpochs = new Set<number>();
  witnessValue = 0;
  boardUp = true;
  witnessUp = true;
  linkUp = true;
  /** Chance that a call is slow, and how slow. */
  slowChance = 0;
  slowMs = 60_000;
  /** One way over the direct link; as slow as everything else unless set. */
  linkLegMs: number | undefined;
  readonly machines: Machine[] = [];
  readonly violations: string[] = [];
  /** Everything that happened, both machines interleaved; `failure()` shows the part that matters. */
  readonly trace: string[] = [];
  /** The next creations take effect this much later than the caller is ready to wait. */
  readonly lateCreations: number[] = [];

  constructor(readonly random: () => number) {}

  schedule(delay: number, fn: () => void): void {
    const item = { at: this.now + Math.max(0, delay), seq: this.seq++, fn };
    // Binary heap by (at, seq).
    const heap = this.heap;
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(heap[i]!, heap[parent]!)) break;
      [heap[i], heap[parent]] = [heap[parent]!, heap[i]!];
      i = parent;
    }
  }

  private pop(): Scheduled | undefined {
    const heap = this.heap;
    const top = heap[0];
    const last = heap.pop();
    if (!top || !last || heap.length === 0) return top;
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let small = i;
      if (l < heap.length && before(heap[l]!, heap[small]!)) small = l;
      if (r < heap.length && before(heap[r]!, heap[small]!)) small = r;
      if (small === i) return top;
      [heap[i], heap[small]] = [heap[small]!, heap[i]!];
      i = small;
    }
  }

  async run(ms: number): Promise<void> {
    const until = this.now + ms;
    while (this.heap.length > 0 && this.heap[0]!.at <= until) {
      const item = this.pop()!;
      this.now = item.at;
      item.fn();
      this.check();
      for (let i = 0; i < 14; i++) await null;
      this.check();
    }
    this.now = until;
    this.check();
  }

  check(): void {
    const on = this.machines.filter((m) => m.acting());
    if (on.length > 1) this.violation(`${on.map((m) => m.name).join(' and ')} both on duty`);
  }

  violation(what: string): void {
    if (this.violations.length === 0) this.note(`*** ${what}`);
    this.violations.push(`t=${Math.round(this.now / 1000)}s: ${what}`);
  }

  note(line: string): void {
    this.trace.push(`${(this.now / 1000).toFixed(1)}s ${line}`);
  }

  /** What led to the first violation, or how it ended. */
  failure(lines = 45): string {
    const at = this.trace.findIndex((line) => line.includes('***'));
    return (at < 0 ? this.trace.slice(-lines) : this.trace.slice(Math.max(0, at - lines), at + 4)).join('\n');
  }

  /** One request: the way there, its effect, the way back; `timeoutMs` is the caller's patience. */
  call<T>(from: Machine, up: () => boolean, effect: () => T, timeoutMs = 10_000, legMs?: number): Promise<T> {
    const life = from.life;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        // Answers reach a sleeping machine when it wakes, a crashed one never.
        from.whenAwake(life, fn);
      };
      const leg = (): number =>
        legMs ?? (this.random() < this.slowChance ? this.random() * this.slowMs : 50 + this.random() * 1200);
      this.schedule(timeoutMs, () => settle(() => reject(new Error('timeout'))));
      this.schedule(leg(), () => {
        if (!from.online || !up()) {
          this.schedule(100, () => settle(() => reject(new Error('unreachable'))));
          return;
        }
        let value: T;
        try {
          value = effect();
        } catch (err) {
          this.schedule(leg(), () => settle(() => reject(err as Error)));
          return;
        }
        this.schedule(leg(), () => {
          if (from.online) settle(() => resolve(value));
        });
      });
    });
  }

  create(term: NewTerm): 'created' | 'taken' {
    const taken = this.takenEpochs.has(term.epoch);
    this.note(`board: term ${term.epoch} for ${term.holder} ${taken ? 'refused' : 'created'}`);
    if (taken) return 'taken';
    this.takenEpochs.add(term.epoch);
    this.rows.push({ ...term, recordId: `rec${this.rows.length + 1}`, createdAt: this.now });
    return 'created';
  }

  update(recordId: string, patch: TermPatch): void {
    const row = this.rows.find((r) => r.recordId === recordId);
    if (!row) throw new TermRowGoneError(recordId);
    Object.assign(row, patch);
  }

  onDuty(): string[] {
    return this.machines.filter((m) => m.acting()).map((m) => m.name);
  }
}

const before = (a: Scheduled, b: Scheduled): boolean => a.at < b.at || (a.at === b.at && a.seq < b.seq);

export class FakeService implements DutyService {
  running = false;
  frozen = false;
  kills = 0;
  fit = true;
  active = 0;
  waiting = 0;
  held = false;
  failStarts = 0;
  prepareMs = 2_000;
  startMs = 4_000;
  stopMs = 2_000;
  readonly starts: TakeoverInfo[] = [];
  readonly stops: StopMode[] = [];
  /** Whether new work was held back when it was asked to stop. */
  readonly heldAtStop: boolean[] = [];
  readonly events: HaEvent[] = [];

  constructor(
    private readonly world: World,
    private readonly machine: Machine,
  ) {}

  private wait(ms: number): Promise<void> {
    const life = this.machine.life;
    return new Promise((resolve) => this.world.schedule(ms, () => this.machine.whenAwake(life, resolve)));
  }

  async prepare(): Promise<void> {
    await this.wait(this.prepareMs);
  }
  async start(info: TakeoverInfo): Promise<void> {
    await this.wait(this.startMs);
    if (this.failStarts > 0) {
      this.failStarts--;
      throw new Error('cannot start');
    }
    if (this.running) this.world.violation(`${this.machine.name} started twice`);
    this.running = true;
    this.frozen = false;
    this.starts.push(info);
  }
  async stop(mode: StopMode): Promise<void> {
    this.heldAtStop.push(this.held);
    await this.wait(this.stopMs);
    this.running = false;
    this.frozen = false;
    this.stops.push(mode);
    if (mode !== 'handover') this.active = 0;
  }
  async handOff(): Promise<void> {
    await this.wait(500);
  }
  freeze(): void {
    this.frozen = true;
  }
  thaw(): void {
    this.frozen = false;
  }
  kill(): void {
    this.frozen = false;
    this.kills++;
  }
  activity(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.waiting };
  }
  hold(): () => void {
    this.held = true;
    return () => {
      this.held = false;
    };
  }
  summary(): string {
    return '{}';
  }
  health(): { ok: boolean; reason?: string } {
    return this.fit ? { ok: true } : { ok: false, reason: 'sick' };
  }
  notify(event: HaEvent): void {
    this.events.push(event);
  }
}

export class Machine {
  online = true;
  asleep = false;
  /** Goes up with every crash: whatever belongs to an earlier life is dead. */
  life = 0;
  up = false;
  controller!: HaController;
  service!: FakeService;
  other?: Machine;
  readonly memory: HaMemory = { keepAway: false, lostAt: [], save: () => {} };
  private sleptMs = 0;
  private sleptAt = 0;
  private wakeUps: Array<{ life: number; fn: () => void }> = [];
  private readonly skew: number;
  private readonly monoRunsInSleep: boolean;

  constructor(
    readonly world: World,
    readonly name: string,
    readonly role: HaRole,
    private readonly intervals: Partial<HaIntervals> = {},
  ) {
    this.skew = Math.floor(world.random() * 600_000) - 300_000;
    this.monoRunsInSleep = world.random() < 0.5;
    world.machines.push(this);
  }

  get clock(): HaClock {
    return {
      now: () => ({
        wall: 1_800_000_000_000 + this.world.now + this.skew,
        mono: this.world.now - (this.monoRunsInSleep ? 0 : this.sleptMs),
      }),
    };
  }

  /** Awake, running, and allowed to act this very moment. */
  acting(): boolean {
    return this.up && !this.asleep && this.controller.state() === 'on';
  }

  whenAwake(life: number, fn: () => void): void {
    if (life !== this.life) return;
    if (this.asleep) this.wakeUps.push({ life, fn });
    else fn();
  }

  boot(): void {
    if (this.up) return;
    this.up = true;
    this.world.note(`${this.name}: --- booted`);
    const life = this.life;
    const { world } = this;
    this.service = new FakeService(world, this);
    const board: Board = {
      read: () => world.call(this, () => world.boardUp, () => world.rows.map((r) => ({ ...r }))),
      create: (term) => {
        const late = world.lateCreations.shift();
        if (late === undefined) return world.call(this, () => world.boardUp, () => world.create(term));
        world.schedule(late, () => void world.create(term));
        return world.call(this, () => false, () => 'taken' as const);
      },
      update: (id, patch) => world.call(this, () => world.boardUp, () => world.update(id, patch)),
    };
    const witness: Witness = {
      read: () => world.call(this, () => world.witnessUp, () => String(world.witnessValue)),
      touch: () => world.call(this, () => world.witnessUp, () => void world.witnessValue++),
    };
    const reachable = (): boolean => {
      const other = this.other;
      return world.linkUp && other !== undefined && other.up && other.online && !other.asleep;
    };
    const ask = <T>(effect: (c: HaController) => T): Promise<T> =>
      world.call(this, reachable, () => effect(this.other!.controller), 8_000, world.linkLegMs);
    const peer: PeerClient = {
      beat: (r) => ask((c) => c.onBeat(r)),
      status: () => ask((c) => c.status()),
      requestHandover: (r) => ask((c) => c.onHandoverRequest(r)),
      offer: (r) => ask((c) => c.onOffer(r)),
    };
    this.controller = new HaController({
      machine: this.name,
      role: this.role,
      clock: this.clock,
      board,
      witness,
      ...(this.role === 'primary' ? { peer } : {}),
      service: this.service,
      intervals: this.intervals,
      memory: this.memory,
      version: 'test',
      log: (_level, event, fields) => world.note(`${this.name}: ${event} ${JSON.stringify(fields ?? {})}`),
    });
    const loop = (): void => {
      if (this.life !== life || !this.up) return;
      if (this.asleep) {
        this.wakeUps.push({ life, fn: loop });
        return;
      }
      this.controller.tick();
      world.schedule(1_000, loop);
    };
    loop();
  }

  crash(): void {
    if (!this.up) return;
    this.up = false;
    this.life++;
    this.wakeUps = [];
    this.world.note(`${this.name}: --- crashed`);
  }

  sleep(): void {
    if (this.asleep) return;
    this.asleep = true;
    this.sleptAt = this.world.now;
    this.world.note(`${this.name}: --- asleep`);
  }

  wake(): void {
    if (!this.asleep) return;
    this.asleep = false;
    this.world.note(`${this.name}: --- awake`);
    this.sleptMs += this.world.now - this.sleptAt;
    // Whatever runs first after waking up sees the gate as it is right now.
    this.world.check();
    const due = this.wakeUps;
    this.wakeUps = [];
    for (const { life, fn } of due) {
      if (life !== this.life) continue;
      this.world.schedule(this.world.random() * 300, () => this.whenAwake(life, fn));
    }
  }
}

export function pair(world: World, intervals: Partial<HaIntervals> = {}): { host: Machine; standby: Machine } {
  // What `ha setup` leaves behind: a first term, given back.
  world.create({ epoch: 1, holder: 'setup', status: 'released', startedAt: 0, beat: 0, nonce: 'setup', reason: 'setup', summary: '' });
  const host = new Machine(world, 'host', 'primary', intervals);
  const standby = new Machine(world, 'standby', 'standby', intervals);
  host.other = standby;
  standby.other = host;
  return { host, standby };
}
