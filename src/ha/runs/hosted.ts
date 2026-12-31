import { Readable } from 'node:stream';
import type { AgentBotIdentity, AgentEvent, AgentRun, AgentRunOptions } from '../../agent/types';
import { log } from '../../core/logger';
import type { RunContext } from '../../core/run-context';
import { elapsedAtMost, systemClock, type HaClock, type Moment } from '../clock';
import { Freezer } from '../freeze';
import type { PeerRoutes } from '../peer-link';
import { KnowledgeRelay } from './knowledge';
import {
  FRESH_MS,
  HOSTED_MS,
  RUNS_PROTOCOL,
  type Asked,
  type EventsAsked,
  type InputAnswered,
  type InputAsked,
  type KeepAnswered,
  type KeepAsked,
  type KnowledgeAsked,
  type RunLine,
  type StartAsked,
  type Stamped,
} from './wire';

export interface HostedRunsDeps {
  /** `moved`: the conversation has to be told that it is on this machine now. */
  spawn(opts: AgentRunOptions, account: string, identity: AgentBotIdentity | undefined, moved: boolean): Promise<AgentRun>;
  /** Ids of the accounts this machine is logged in to. */
  accounts(): Promise<string[]>;
  /** Branches checked out on it. */
  trees?(): Promise<string[]>;
  /** Why this machine takes no runs right now. */
  why(): string | undefined;
  /** Why it takes no new conversations, while those it has go on. */
  full?(): string | undefined;
  /** Returns where the run's tools find it. */
  writeContext(context: RunContext): string | undefined;
  /** Where the runs' tools look for the knowledge search of the bridge. */
  knowledgeSocket?: string;
  clock?: HaClock;
  times?: Partial<HostedTimes>;
}

export interface HostedTimes {
  hostedMs: number;
  freshMs: number;
  /** How often an event stream with nothing to say shows that it is alive. */
  aliveMs: number;
  tickMs: number;
  /** How long processes that were killed may take to be gone. */
  goneMs: number;
}

const TIMES: HostedTimes = { hostedMs: HOSTED_MS, freshMs: FRESH_MS, aliveMs: 5_000, tickMs: 1_000, goneMs: 5_000 };

/**
 * The agent processes this machine runs for the one on duty. Everything about
 * them is decided over there; this side starts them, passes on what they say
 * and what they are told, and ends them by itself as soon as the other machine
 * may have given them up: after {@link HOSTED_MS} without contact, when a new
 * process asks over there, when this machine goes on duty or its bridge ends.
 */
export class HostedRuns {
  private readonly runs = new Map<string, HostedRun>();
  private readonly clock: HaClock;
  private readonly times: HostedTimes;
  private readonly timer: NodeJS.Timeout;
  private owner = 0;
  /** The latest of this machine's answers that is known to have arrived. */
  private contact: Moment | undefined;
  private lastKeep: { seq: number; runs: ReadonlySet<string> } | undefined;
  private closed: string | undefined;
  private readonly knowledge: KnowledgeRelay | undefined;

  constructor(private readonly deps: HostedRunsDeps) {
    if (deps.knowledgeSocket) this.knowledge = new KnowledgeRelay(deps.knowledgeSocket, (n, line) => this.askOver({ ask: n, line }));
    this.clock = deps.clock ?? systemClock;
    this.times = { ...TIMES, ...deps.times };
    this.timer = setInterval(() => this.tick(), this.times.tickMs);
    this.timer.unref();
  }

  readonly routes: PeerRoutes = {
    'runs/start': (body) => this.start(body as unknown as StartAsked),
    'runs/keep': (body) => this.keep(body as unknown as KeepAsked),
    'runs/input': (body) => this.input(body as unknown as InputAsked),
    'runs/events': (body) => this.events(body as unknown as EventsAsked),
    'runs/knowledge': (body) => this.answered(body as unknown as KnowledgeAsked),
    'runs/stop': (body) => this.stop(body as unknown as Asked & { id: string }),
  };

  /** Processes at work for the other machine. */
  get count(): number {
    return [...this.runs.values()].filter((run) => !run.over).length;
  }

  /** End them all, and wait until they are gone. */
  async endAll(why: string): Promise<void> {
    const ending = [...this.runs.values()].filter((run) => !run.over);
    if (ending.length > 0) log.warn('ha', 'hosted-runs-end', { why, runs: ending.map((run) => run.id) });
    for (const run of ending) run.cut(why);
    await Promise.race([Promise.all(ending.map((run) => run.gone)), sleep(this.times.goneMs)]);
  }

  /** This machine is going on duty, or its bridge is ending: from now on nothing is taken. */
  async close(why: string): Promise<void> {
    this.closed = why;
    await this.endAll(why);
    await this.knowledge?.close();
  }

  /** The other machine is on duty again. */
  open(): void {
    this.closed = undefined;
  }

  stopTimer(): void {
    clearInterval(this.timer);
  }

  private tick(): void {
    if (this.count > 0 && this.silentMs() > this.times.hostedMs) void this.endAll('和主机失去联系');
  }

  private silentMs(): number {
    return this.contact ? elapsedAtMost(this.clock, this.contact) : Number.POSITIVE_INFINITY;
  }

  private stamped<T extends object>(answer: T): T & Stamped {
    return { ...answer, stamp: this.clock.now() };
  }

  /** What every request tells: who is asking, and which answer reached it last. */
  private async hear(asked: Asked): Promise<void> {
    if (asked.v !== RUNS_PROTOCOL) throw new Error(`两台版本不一致（派活协议 ${asked.v} / ${RUNS_PROTOCOL}）`);
    if (asked.owner < this.owner) throw new Error('superseded by a newer process');
    if (asked.owner > this.owner) {
      this.owner = asked.owner;
      this.contact = undefined;
      this.lastKeep = undefined;
      // Whoever started them is gone, and with it everything that listened.
      await this.endAll('主机上的 bridge 重启了');
    }
    if (asked.echo && elapsedAtMost(this.clock, asked.echo) < this.silentMs()) this.contact = asked.echo;
  }

  private async start(asked: StartAsked): Promise<Stamped> {
    await this.hear(asked);
    // Before the process: it only gets its tool hook if there is something to ask.
    // From here on nothing is waited for until the run is known.
    if (!(this.closed ?? this.deps.why())) await this.knowledge?.open();
    const known = this.runs.get(asked.id);
    if (known) {
      await known.started;
      return this.stamped({});
    }
    const why = this.closed ?? this.deps.why();
    if (why) throw new Error(why);
    if (this.lastKeep && asked.seq < this.lastKeep.seq && !this.lastKeep.runs.has(asked.id)) throw new Error('not wanted any more');
    if (this.silentMs() > this.times.freshMs) throw new Error('out of touch for too long');
    const contextFile = asked.context ? this.deps.writeContext(asked.context) : undefined;
    const run = new HostedRun(asked.id, asked.seq, this.times.aliveMs, () =>
      this.deps.spawn(
        { ...asked.opts, runId: asked.id, ...(contextFile ? { runContextFile: contextFile } : {}) },
        asked.account,
        asked.identity,
        asked.moved ?? false,
      ),
    );
    this.runs.set(asked.id, run);
    try {
      await run.started;
    } catch (err) {
      this.runs.delete(asked.id);
      throw err;
    }
    log.info('ha', 'hosted-run', { id: asked.id, account: asked.account, cwd: asked.opts.cwd, hasSession: Boolean(asked.opts.sessionId) });
    return this.stamped({});
  }

  private async keep(asked: KeepAsked): Promise<KeepAnswered> {
    await this.hear(asked);
    this.lastKeep = { seq: asked.seq, runs: new Set(Object.keys(asked.runs)) };
    for (const [id, run] of this.runs) {
      const arrived = asked.runs[id];
      if (arrived !== undefined) run.arrived(arrived);
      // Started after this was asked: not known over there yet.
      else if (run.seq > asked.seq) continue;
      else {
        if (!run.over) log.info('ha', 'hosted-run-unwanted', { id });
        run.cut('主机不要了');
        if (run.over) this.runs.delete(id);
      }
    }
    const why = this.closed ?? this.deps.why();
    const full = this.deps.full?.();
    const trees = await this.deps.trees?.();
    return this.stamped({
      ...(why ? { why } : {}),
      ...(full ? { full } : {}),
      accounts: await this.deps.accounts(),
      ...(trees ? { trees } : {}),
      runs: [...this.runs.values()].filter((run) => !run.over).map((run) => run.id),
    });
  }

  private async input(asked: InputAsked): Promise<InputAnswered> {
    await this.hear(asked);
    const run = this.find(asked.id);
    if (asked.context) this.deps.writeContext(asked.context);
    return this.stamped({ taken: run.input(asked) });
  }

  /** Every run's answers come from the same place: any that is being followed will do. */
  private askOver(question: Extract<RunLine, { ask: number }>): boolean {
    const run = [...this.runs.values()].reverse().find((r) => !r.over);
    run?.ask(question);
    return run !== undefined;
  }

  private async answered(asked: KnowledgeAsked): Promise<Stamped> {
    await this.hear(asked);
    this.knowledge?.answer(asked.n, asked.answer);
    return this.stamped({});
  }

  private events(asked: EventsAsked): Readable {
    if (asked.owner !== this.owner) throw new Error('superseded by a newer process');
    return Readable.from(this.find(asked.id).lines(asked.from));
  }

  private async stop(asked: Asked & { id: string }): Promise<Stamped> {
    await this.hear(asked);
    void this.runs.get(asked.id)?.stop();
    return this.stamped({});
  }

  private find(id: string): HostedRun {
    const run = this.runs.get(id);
    if (!run) throw new Error('no such run');
    return run;
  }
}

/** One process and what it said, kept until the other machine has it. */
class HostedRun {
  readonly started: Promise<void>;
  /** The process is gone. */
  readonly gone: Promise<void>;
  private run: AgentRun | undefined;
  /** Events `dropped + 1 … dropped + buffer.length`. */
  private buffer: AgentEvent[] = [];
  private dropped = 0;
  private questions: Array<Extract<RunLine, { ask: number }>> = [];
  private readonly answers: boolean[] = [];
  private ended: Extract<RunLine, { end: string }> | undefined;
  private cutWhy: string | undefined;
  private isGone = false;
  private wake: Array<() => void> = [];

  constructor(
    readonly id: string,
    readonly seq: number,
    private readonly aliveMs: number,
    spawn: () => Promise<AgentRun>,
  ) {
    const spawning = spawn();
    this.started = spawning.then((run) => {
      this.run = run;
      if (this.cutWhy !== undefined) {
        this.kill();
        throw new Error(this.cutWhy);
      }
    });
    this.gone = this.started
      .then(() => this.pump())
      .catch(() => {})
      .finally(() => {
        this.isGone = true;
      });
  }

  get over(): boolean {
    return this.isGone;
  }

  /** End it at once: the other machine may already be doing its work. */
  cut(why: string): void {
    if (this.isGone || this.cutWhy !== undefined) return;
    this.cutWhy = why;
    this.kill();
  }

  async stop(): Promise<void> {
    await this.started.catch(() => {});
    await this.run?.stop();
  }

  ask(question: Extract<RunLine, { ask: number }>): void {
    this.questions.push(question);
    this.tell();
  }

  /** The first `n` events have arrived over there. */
  arrived(n: number): void {
    const done = Math.min(Math.max(0, n - this.dropped), this.buffer.length);
    this.buffer.splice(0, done);
    this.dropped += done;
  }

  input({ n, prompt, preview }: InputAsked): boolean {
    const answered = this.answers[n - 1];
    if (answered !== undefined) return answered;
    if (n !== this.answers.length + 1) throw new Error('messages out of order');
    const taken =
      this.cutWhy === undefined && !this.ended
        ? ((preview !== undefined ? this.run?.inject?.(prompt, preview) : this.run?.send?.(prompt)) ?? false)
        : false;
    this.answers.push(taken);
    return taken;
  }

  async *lines(from: number): AsyncGenerator<string> {
    let sent = from;
    for (;;) {
      const question = this.questions.shift();
      if (question) {
        yield line(question);
        continue;
      }
      if (sent < this.dropped) throw new Error(`events before ${this.dropped} are gone`);
      const next = this.buffer[sent - this.dropped];
      if (next) {
        yield line({ n: ++sent, event: next });
        continue;
      }
      if (this.ended) {
        yield line(this.ended);
        return;
      }
      if (!(await this.news())) yield '\n';
    }
  }

  private async pump(): Promise<void> {
    let end: Extract<RunLine, { end: string }> = { end: 'exit' };
    try {
      for await (const event of this.run!.events) {
        // Dying of the cut is not something the run has to say.
        if (this.cutWhy !== undefined) continue;
        this.buffer.push(event);
        this.tell();
      }
    } catch (err) {
      end = { end: 'cut', why: String(err) };
    }
    this.ended = this.cutWhy !== undefined ? { end: 'cut', why: this.cutWhy } : end;
    this.isGone = true;
    this.tell();
  }

  private kill(): void {
    const pid = this.run?.pid;
    if (pid) new Freezer(() => [], () => [pid], pid).kill();
    // Nothing to signal (yet): the adapter knows how to end it.
    else void this.run?.stop();
  }

  private tell(): void {
    for (const wake of this.wake.splice(0)) wake();
  }

  /** Resolves with false when nothing happened for a while. */
  private news(): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), this.aliveMs);
      this.wake.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

const line = (value: RunLine): string => `${JSON.stringify(value)}\n`;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
