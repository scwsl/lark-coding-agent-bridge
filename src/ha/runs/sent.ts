import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { RemotePlace, RemoteSpawn } from '../../agent/claude/elsewhere';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../../agent/types';
import { log } from '../../core/logger';
import type { RunContext } from '../../core/run-context';
import { elapsedAtLeast, elapsedAtMost, systemClock, type HaClock, type Moment } from '../clock';
import { AnsweredError } from '../peer-link';
import { backgroundBackPrompt, backNote, backPrompt, homePrompt, TO_PRIMARY_MARKER, type BackReason, type Step } from './prompts';
import { refused } from './knowledge';
import {
  FRESH_MS,
  hostedOptions,
  KEEP_MS,
  LOST_MS,
  RUNS_PROTOCOL,
  type InputAnswered,
  type KeepAnswered,
  type RunLine,
  type Stamped,
} from './wire';

export interface SentRunsDeps {
  /** One request to the other machine. */
  call(route: string, body: object): Promise<Stamped>;
  stream(route: string, body: object): Promise<Readable>;
  /** Fetch what the other machine has changed of a conversation and its directory. */
  pull(sessionId: string, cwd: string): Promise<void>;
  onDuty(): boolean;
  dutySettled(): Promise<boolean>;
  /** The conversation can be gone on with on this machine. */
  resumable(sessionId: string, cwd: string): boolean;
  readContext(file: string): RunContext | undefined;
  /** The conversation has a process over there now. */
  onSession?(sessionId: string): void;
  /** From here on it is continued on this machine. */
  onHome?(sessionId: string): void;
  /** Added to what the agent is told when it goes on here. */
  note?: string;
  /** One question to this machine's knowledge search, as it came. */
  knowledge?(line: string): Promise<string>;
  clock?: HaClock;
  times?: Partial<SentTimes>;
  /** Greater in every later process than in all before. */
  owner?: number;
}

export interface SentTimes {
  keepMs: number;
  freshMs: number;
  lostMs: number;
  retryMs: number;
  /** How long a run may take to end once its grace period is over. */
  stopMs: number;
}

/** Told to whoever goes on with an unfinished turn; the copy of the conversation is seconds behind, not minutes. */
const STEPS = 20;

const TIMES: SentTimes = { keepMs: KEEP_MS, freshMs: FRESH_MS, lostMs: LOST_MS, retryMs: 1_000, stopMs: 5_000 };

/** What the processes of one run of the bridge have in common, whichever account each of them is on. */
export interface Trip {
  /** It goes on here, and so does every process that follows. */
  back: boolean;
  /** The conversation has yet to be told that it is over there. */
  moved: boolean;
  /** The conversation takes itself to be over there. */
  away: boolean;
}

/**
 * The agent processes this machine, being on duty, has running on the other
 * one. To the rest of the bridge they are ordinary runs; when the other
 * machine is lost, or says that it cannot do it, the same run goes on here.
 */
export class SentRuns {
  private readonly clock: HaClock;
  readonly times: SentTimes;
  private readonly owner: number;
  private readonly createdAt: Moment;
  private readonly wanted = new Map<string, SentRun>();
  /** Given up without having seen them end: which conversation they may still be writing to. */
  private readonly leftovers = new Map<string, string | undefined>();
  private seq = 0;
  private echo: Moment | undefined;
  private heardAt: Moment | undefined;
  private peer: { why?: string; full?: string; accounts: ReadonlySet<string> } | undefined;
  /** Branches checked out there when it was last heard of. */
  trees: readonly string[] = [];
  private timer: NodeJS.Timeout | undefined;
  private keeping = false;

  constructor(private readonly deps: SentRunsDeps) {
    this.clock = deps.clock ?? systemClock;
    this.times = { ...TIMES, ...deps.times };
    this.owner = deps.owner ?? Date.now();
    this.createdAt = this.clock.now();
  }

  start(): void {
    this.timer ??= setInterval(() => void this.keep(), this.times.keepMs);
    this.timer.unref();
    void this.keep();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Why no run can be sent right now. */
  why(): string | undefined {
    if (!this.heardAt || elapsedAtMost(this.clock, this.heardAt) > this.times.freshMs) return '联系不上从机';
    return this.peer?.why;
  }

  /** Why no new conversation should go there. */
  full(): string | undefined {
    return this.peer?.full;
  }

  /** The other machine is logged in to it. */
  hasAccount(id: string): boolean {
    return this.peer?.accounts.has(id) ?? false;
  }

  get count(): number {
    return this.wanted.size;
  }

  /** Resolves once no process this machine ever started over there can still be writing to the conversation. */
  async settled(sessionId: string): Promise<void> {
    const busy = (): boolean => {
      // The first answer is given after everything an earlier process here had started was ended.
      if (!this.heardAt) return elapsedAtLeast(this.createdAt, this.clock.now()) <= this.times.lostMs;
      return !this.lost() && [...this.leftovers.values()].includes(sessionId);
    };
    while (busy()) await sleep(Math.min(this.times.retryMs, 500));
  }

  /** So long out of touch that whatever ran over there has been ended. */
  lost(): boolean {
    return elapsedAtLeast(this.heardAt ?? this.createdAt, this.clock.now()) > this.times.lostMs;
  }

  async ask<T extends Stamped>(route: string, body: object): Promise<T> {
    const answer = (await this.deps.call(route, {
      v: RUNS_PROTOCOL,
      owner: this.owner,
      seq: ++this.seq,
      ...(this.echo ? { echo: this.echo } : {}),
      ...body,
    })) as T;
    this.heardAt = this.clock.now();
    if (!this.echo || answer.stamp.wall >= this.echo.wall) this.echo = answer.stamp;
    return answer;
  }

  stream(id: string, from: number): Promise<Readable> {
    return this.deps.stream('runs/events', { owner: this.owner, id, from });
  }

  /** For one run of the bridge, which may take several processes. */
  place(conversation: Pick<Trip, 'moved' | 'away'>): RemotePlace {
    const trip: Trip = { back: false, ...conversation };
    const accounts = this.peer?.accounts;
    return {
      without: () => new Set(trip.back || !accounts ? [] : this.missing(accounts)),
      suffix: () => (trip.back ? '' : ' · 从机'),
      spawn: (opts, on) => (trip.back ? on.local(opts) : new SentRun(this, this.deps, opts, on, trip)),
    };
  }

  /** Accounts of this machine that are not known over there; set by the wiring, which knows them. */
  private missing: (there: ReadonlySet<string>) => Iterable<string> = () => [];

  /** What accounts there are here: those missing over there are not picked for a run that goes there. */
  useAccounts(here: () => Iterable<string>): void {
    this.missing = (there) => [...here()].filter((id) => !there.has(id));
  }

  want(id: string, run: SentRun): void {
    this.wanted.set(id, run);
  }

  /** It has ended, or is not wanted any longer: then the next keep says so. */
  forget(id: string, sessionId: string | undefined, ended: boolean): void {
    if (this.wanted.delete(id) && !ended) this.leftovers.set(id, sessionId);
  }

  private async keep(): Promise<void> {
    if (this.keeping || !this.deps.onDuty()) return;
    this.keeping = true;
    const left = [...this.leftovers.keys()];
    try {
      const runs = Object.fromEntries([...this.wanted].map(([id, run]) => [id, run.arrived]));
      const answer = await this.ask<KeepAnswered>('runs/keep', { runs });
      const { why, full } = answer;
      if (!this.peer || this.peer.why !== why || !this.peer.full !== !full) {
        log.info('ha', 'runs-peer', { why: why ?? null, ...(full ? { full } : {}), accounts: answer.accounts.length });
      }
      this.peer = { ...(why ? { why } : {}), ...(full ? { full } : {}), accounts: new Set(answer.accounts) };
      this.trees = answer.trees ?? [];
      for (const id of left) if (!answer.runs.includes(id)) this.leftovers.delete(id);
    } catch (err) {
      // Reached, but not of use: an older version, or one that has seen a newer process of ours.
      if (err instanceof AnsweredError) {
        const why = err.message === 'HTTP 404' ? '从机版本太旧' : err.message;
        if (this.peer?.why !== why) log.warn('ha', 'runs-peer-refuses', { why });
        this.peer = { why, accounts: new Set() };
      } else if (this.lost()) {
        this.leftovers.clear();
      }
    } finally {
      this.keeping = false;
    }
  }
}

interface Input {
  prompt: string;
  /** Added to the turn at hand rather than the next turn. */
  preview?: string;
  state: 'asked' | 'taken' | 'refused';
}

/** Why one process over there is no longer followed. */
type Ending = { kind: 'exit' } | { kind: 'refused'; why: string } | BackReason;

/**
 * One run, on the other machine for as long as that works. A failure over
 * there is not the run's failure: it goes on here with the same conversation,
 * in the same stream of events.
 */
export class SentRun implements AgentRun {
  readonly runId: string;
  /** Events of the current process that have arrived. */
  arrived = 0;
  private id = '';
  private readonly out = new EventQueue();
  private readonly ended: Promise<void>;
  private finish: () => void = () => {};
  private local: AgentRun | undefined;
  private stopping = false;
  /** Stopped without an answer: whatever still arrives is of no interest. */
  private abandoned = false;
  /** The process over there does not listen any more. */
  private deaf = false;
  private startedThere: Promise<void> = Promise.resolve();
  private sessionId: string | undefined;
  /** The message being worked on, or worked on last. */
  private prompt: string;
  /** Said since, and not known to have been read. */
  private unread: Input[] = [];
  private answered: Promise<void> = Promise.resolve();
  private inputs = 0;
  /** The user has the answer; what follows are the process's own turns. */
  private own = false;
  /** In the middle of one of those. */
  private midOwn = false;
  private background = 0;
  private readonly inFlight = new Set<string>();
  /** The last things done since what there is of the conversation here was complete. */
  private readonly steps = new Map<string, Step>();
  private wantsBack: string | undefined;
  /** Waiting for the process that wants to be relieved to end. */
  private handingBack = false;

  constructor(
    private readonly sent: SentRuns,
    private readonly deps: SentRunsDeps,
    private readonly opts: AgentRunOptions,
    private readonly on: RemoteSpawn,
    private readonly trip: Trip,
  ) {
    this.runId = opts.runId;
    this.sessionId = opts.sessionId;
    this.prompt = opts.prompt;
    this.ended = new Promise((resolve) => {
      this.finish = () => {
        this.out.end();
        resolve();
      };
    });
    void this.drive()
      .catch((err: unknown) => {
        log.fail('ha', err, { step: 'sent-run', runId: this.runId });
        this.out.push({ type: 'error', message: String(err), terminationReason: 'failed' });
      })
      .finally(() => this.finish());
  }

  get events(): AsyncIterable<AgentEvent> {
    return this.out;
  }

  get pid(): number | undefined {
    return this.local?.pid;
  }

  there(): boolean {
    return !this.local;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.local) return this.local.stop();
    void this.sent.ask('runs/stop', { id: this.id }).catch(() => {});
    const graceMs = this.opts.stopGraceMs ?? 5_000;
    if (await this.within(graceMs + this.sent.times.stopMs)) return;
    // Out of reach: it ends over there by itself, and nothing follows on it before it must have.
    log.warn('ha', 'sent-run-abandoned', { runId: this.runId, id: this.id });
    this.abandoned = true;
    this.sent.forget(this.id, this.sessionId, false);
    this.interrupted();
    this.finish();
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    return this.local ? this.local.waitForExit(timeoutMs) : this.within(timeoutMs);
  }

  inject(prompt: string, preview: string): boolean {
    if (this.local) return this.local.inject?.(prompt, preview) ?? false;
    return this.tell({ prompt, preview, state: 'asked' });
  }

  send(prompt: string): boolean {
    if (this.local) return this.local.send?.(prompt) ?? false;
    if (!this.tell({ prompt, state: 'asked' })) return false;
    this.own = false;
    this.midOwn = false;
    return true;
  }

  private interrupted(): void {
    if (this.own && !this.midOwn) return;
    this.out.push({ type: 'done', ...(this.sessionId ? { sessionId: this.sessionId } : {}), terminationReason: 'interrupted' });
  }

  private within(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void this.ended.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Accepted unless the process is known to have stopped listening; what it does not take after all is not lost (see {@link again}). */
  private tell(input: Input): boolean {
    if (this.stopping || this.deaf) return false;
    this.unread.push(input);
    const id = this.id;
    const n = ++this.inputs;
    const context = this.opts.runContextFile ? this.deps.readContext(this.opts.runContextFile) : undefined;
    this.answered = this.answered.then(() => this.startedThere).then(async () => {
      while (this.id === id) {
        try {
          const { taken } = await this.sent.ask<InputAnswered>('runs/input', {
            id,
            n,
            prompt: input.prompt,
            ...(input.preview !== undefined ? { preview: input.preview } : {}),
            ...(context ? { context } : {}),
          });
          input.state = taken ? 'taken' : 'refused';
          return;
        } catch (err) {
          // The process is gone, or out of reach for good: following it finds out as well.
          if (err instanceof AnsweredError || this.sent.lost()) return;
          await sleep(this.sent.times.retryMs);
        }
      }
    });
    return true;
  }

  private async drive(): Promise<void> {
    let opts = this.opts;
    for (;;) {
      const ending = await this.process(opts);
      this.deaf = true;
      this.sent.forget(this.id, this.sessionId, ending.kind !== 'lost');
      this.id = '';
      if (ending.kind !== 'exit') return this.here(ending, opts);
      const next = this.again();
      if (!next) return;
      opts = { ...opts, ...(this.sessionId ? { sessionId: this.sessionId } : {}), prompt: next };
    }
  }

  /** Messages that came too late for the process that has just ended: the next one gets them. */
  private again(): string | undefined {
    const late = this.unread.filter((input) => input.state === 'refused');
    if (late.length === 0 || this.stopping) return undefined;
    this.unread = [];
    this.prompt = late.map((input) => input.prompt).join('\n\n');
    log.info('ha', 'sent-run-again', { runId: this.runId, messages: late.length });
    return this.prompt;
  }

  /** One process on the other machine, from start to end. */
  private async process(opts: AgentRunOptions): Promise<Ending> {
    const id = randomUUID();
    this.id = id;
    this.arrived = 0;
    this.inputs = 0;
    this.answered = Promise.resolve();
    let begun: () => void = () => {};
    this.startedThere = new Promise((resolve) => (begun = resolve));
    this.deaf = false;
    this.sent.want(id, this);
    try {
      if (opts.sessionId) await this.sent.settled(opts.sessionId);
      const context = opts.runContextFile ? this.deps.readContext(opts.runContextFile) : undefined;
      const request = { id, account: this.on.account.id, opts: hostedOptions(opts), identity: this.on.identity, moved: this.trip.moved, ...(context ? { context } : {}) };
      const refused = await this.reach(() => this.sent.ask('runs/start', request));
      if (refused) return refused.kind === 'answered' ? { kind: 'refused', why: refused.why } : refused;
      log.info('ha', 'sent-run', { runId: this.runId, id, account: this.on.account.id, hasSession: Boolean(opts.sessionId) });
      begun();
      // Asked to stop before there was anything to stop.
      if (this.stopping) void this.sent.ask('runs/stop', { id }).catch(() => {});
      for (;;) {
        let ending: Ending | undefined;
        const gone = await this.reach(async () => {
          for await (const line of linesOf(await this.sent.stream(id, this.arrived))) {
            ending = await this.take(line);
            if (ending) return;
          }
        });
        if (ending) return ending;
        if (gone) return gone.kind === 'answered' ? { kind: 'cut', why: '从机上的 bridge 重启了' } : gone;
        await sleep(this.sent.times.retryMs);
      }
    } finally {
      begun();
    }
  }

  /** Until it works, is turned down, or the other machine is lost; a stopped run does not insist. */
  private async reach(attempt: () => Promise<unknown>): Promise<{ kind: 'answered'; why: string } | { kind: 'lost' } | undefined> {
    for (;;) {
      try {
        await attempt();
        return undefined;
      } catch (err) {
        if (err instanceof AnsweredError) return { kind: 'answered', why: err.message };
        if (this.sent.lost() || this.abandoned) return { kind: 'lost' };
        log.info('ha', 'sent-run-retry', { runId: this.runId, err: String(err) });
        await sleep(this.sent.times.retryMs);
      }
    }
  }

  private async take(line: RunLine): Promise<Ending | undefined> {
    if ('end' in line) {
      if (this.handingBack) return { kind: 'asked', why: this.wantsBack ?? '' };
      return line.end === 'exit' ? { kind: 'exit' } : { kind: 'cut', why: line.why };
    }
    if ('ask' in line) {
      void this.lookUp(line);
      return undefined;
    }
    if (line.n <= this.arrived) return undefined;
    this.arrived = line.n;
    return this.event(line.event);
  }

  private async lookUp({ ask, line }: Extract<RunLine, { ask: number }>): Promise<void> {
    const answer = (await this.deps.knowledge?.(line).catch((err: unknown) => refused(String(err)))) ?? refused('no knowledge search here');
    await this.sent.ask('runs/knowledge', { n: ask, answer }).catch(() => {});
  }

  private async event(evt: AgentEvent): Promise<Ending | undefined> {
    switch (evt.type) {
      case 'system':
        if (evt.sessionId) {
          this.sessionId = evt.sessionId;
          this.trip.away = true;
          this.deps.onSession?.(evt.sessionId);
        }
        // The same directory may have another real name over there.
        this.out.push({ ...evt, ...(evt.cwd ? { cwd: this.opts.cwd } : {}) });
        return undefined;
      case 'background':
        this.background = evt.count;
        break;
      case 'tool_use':
        this.inFlight.add(evt.id);
        this.steps.set(evt.id, { tool: evt.name, input: evt.input });
        if (this.steps.size > STEPS) this.steps.delete(this.steps.keys().next().value!);
        // Not the last word after all.
        this.wantsBack = undefined;
        break;
      case 'tool_result':
        this.inFlight.delete(evt.id);
        if (this.steps.has(evt.id)) this.steps.get(evt.id)!.result = { output: evt.output, isError: evt.isError };
        break;
      case 'supplement': {
        const { preview } = evt;
        const read = this.unread.findIndex((input) => input.preview === preview);
        if (read >= 0) this.unread.splice(read, 1);
        break;
      }
      case 'text':
        evt = { ...evt, delta: this.withoutMarker(evt.delta) };
        break;
      case 'final_text':
        evt = { ...evt, content: this.withoutMarker(evt.content) };
        break;
      case 'done':
      case 'error':
        return this.turnEnded(evt);
      default:
    }
    if (this.own && evt.type !== 'background') this.midOwn = true;
    this.out.push(evt);
    return undefined;
  }

  private async turnEnded(evt: Extract<AgentEvent, { type: 'done' | 'error' }>): Promise<Ending | undefined> {
    if (evt.type === 'done' && evt.sessionId) this.sessionId = evt.sessionId;
    if (evt.type === 'done') this.trip.moved = false;
    if (this.background === 0) this.deaf = true;
    // Whoever writes while the answer is on its way here is told whether it was in time.
    await this.answered;
    if (!this.stopping && evt.type === 'done') {
      if (this.wantsBack !== undefined) {
        // It must have ended before the conversation goes on anywhere else.
        if (this.handingBack) return undefined;
        this.handingBack = true;
        this.deaf = true;
        if (this.background > 0) void this.sent.ask('runs/stop', { id: this.id }).catch(() => {});
        return undefined;
      }
      const late = this.unread.filter((input) => input.state !== 'taken');
      if (late.some((input) => input.state === 'asked') && this.sent.lost()) return { kind: 'lost' };
      // Too late for this process, which is ending: the turn goes on in the next one.
      for (const input of late) input.state = 'refused';
      if (late.length > 0) return undefined;
    }
    // The next message may be answered on this machine, which then needs all of it.
    await this.pull();
    this.unread = [];
    this.inFlight.clear();
    this.steps.clear();
    this.own = true;
    this.midOwn = false;
    this.out.push(evt);
    return undefined;
  }

  private async pull(): Promise<void> {
    if (!this.sessionId || !this.opts.cwd) return;
    await this.deps.pull(this.sessionId, this.opts.cwd).catch((err: unknown) => {
      log.warn('ha', 'sent-run-pull-failed', { runId: this.runId, err: String(err) });
    });
  }

  private withoutMarker(text: string): string {
    const found = TO_PRIMARY_MARKER.exec(text);
    if (!found) return text;
    this.wantsBack = (found[1] ?? '').trim();
    return (text.slice(0, found.index) + text.slice(found.index + found[0].length)).trimEnd();
  }

  /** The rest of the run, on this machine. */
  private async here(ending: Exclude<Ending, { kind: 'exit' }>, opts: AgentRunOptions): Promise<void> {
    log.warn('ha', 'sent-run-back', { runId: this.runId, ...ending, own: this.own, background: this.background });
    if (ending.kind !== 'lost' && !this.stopping) await this.pull();
    // Without duty the other machine has taken over everything, this run included.
    if (!(await this.deps.dutySettled()) || this.stopping) return this.interrupted();
    if (ending.kind === 'refused') {
      this.comeHome();
      this.account(`从机这次接不了（${ending.why}），在主机处理`);
      return this.goOn(this.trip.away ? { ...opts, prompt: homePrompt(opts.prompt, this.deps.note) } : opts, false);
    }
    // Between two turns, with nothing going on in the background: nothing is left to do.
    if (this.own && !this.midOwn && this.background === 0) return;
    this.comeHome();
    this.account(backNote(ending));
    const sessionId = this.sessionId && this.opts.cwd && this.deps.resumable(this.sessionId, this.opts.cwd) ? this.sessionId : undefined;
    const { sessionId: _old, ...fresh } = opts;
    const base = { ...fresh, ...(sessionId ? { sessionId } : {}) };
    // Fetched after it had ended, the conversation says it all.
    const steps = ending.kind === 'asked' ? [] : [...this.steps.values()];
    const { note } = this.deps;
    for (const id of this.inFlight) this.out.push({ type: 'tool_result', id, output: '（和从机断开，没有拿到结果）', isError: true });
    if (this.own) {
      // The user's turn is over: this one is told in a message of its own, and the process
      // counts as busy until the work it takes up reports back.
      this.out.push({ type: 'background', count: Math.max(1, this.background) });
      this.out.push({ type: 'done', ...(this.sessionId ? { sessionId: this.sessionId } : {}), terminationReason: 'normal' });
      return this.goOn({ ...base, prompt: sessionId ? backgroundBackPrompt(ending, steps, note) : backPrompt(this.prompt, ending, { supplements: [], subagents: true, steps, note }) }, true);
    }
    if (this.background > 0) this.out.push({ type: 'background', count: 0 });
    const next = this.unread.filter((input) => input.preview === undefined).at(-1);
    const supplements = this.unread.filter((input) => input.preview !== undefined).map((input) => input.prompt);
    return this.goOn({ ...base, prompt: backPrompt(next?.prompt ?? this.prompt, ending, { supplements, subagents: this.background > 0, steps, note }) }, false);
  }

  private comeHome(): void {
    this.trip.back = true;
    if (this.sessionId) this.deps.onHome?.(this.sessionId);
  }

  private account(note: string): void {
    this.out.push({ type: 'account', label: this.on.account.label ?? this.on.account.id, note });
  }

  /** `assumed`: background work is counted as running until the process says how much there is. */
  private async goOn(opts: AgentRunOptions, assumed: boolean): Promise<void> {
    const run = this.on.local(opts);
    this.local = run;
    if (this.stopping) void run.stop();
    for await (const evt of run.events) {
      if (assumed && evt.type === 'background') assumed = false;
      if (assumed && (evt.type === 'done' || evt.type === 'error')) {
        assumed = false;
        this.out.push({ type: 'background', count: 0 });
      }
      this.out.push(evt);
    }
  }
}

async function* linesOf(source: Readable): AsyncGenerator<RunLine> {
  let text = '';
  source.setEncoding('utf8');
  for await (const chunk of source) {
    text += chunk as string;
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n')) {
      const line = text.slice(0, nl);
      text = text.slice(nl + 1);
      if (line) yield JSON.parse(line) as RunLine;
    }
  }
}

/** Single-consumer queue between what arrives and who shows it. */
class EventQueue implements AsyncIterable<AgentEvent> {
  private readonly queue: AgentEvent[] = [];
  private over = false;
  private wake: (() => void) | undefined;

  push(event: AgentEvent): void {
    if (this.over) return;
    this.queue.push(event);
    this.wake?.();
  }

  end(): void {
    this.over = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      if (this.queue.length > 0) yield this.queue.shift()!;
      else if (this.over) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
