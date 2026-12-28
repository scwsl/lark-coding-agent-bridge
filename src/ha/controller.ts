import { randomUUID } from 'node:crypto';
import { dutyChanged, type DutyLimits, type DutySource, type DutyState, type StopMode } from '../runtime/duty';
import { currentTerm, sameTerm, TermRowGoneError, type Board, type TermRecord } from './board';
import { elapsedAtLeast, elapsedAtMost, type HaClock, type Moment } from './clock';
import { DEFAULT_TIMINGS, Lease, Silence, type HaTimings, type Term } from './lease';
import type { BeatReply, BeatRequest, HaPhase, PeerClient, PeerStatus } from './peer';
import type { Witness } from './witness';

export type HaRole =
  /** 主: takes duty back whenever it is fit for it. */
  | 'primary'
  /** 从: on duty only while the primary cannot be. */
  | 'standby';

export interface TakeoverInfo {
  epoch: number;
  /** The term before this one, when the other machine held it. */
  previous?: TermRecord;
  /** The previous holder fell silent (as opposed to handing over). */
  silent: boolean;
  /** How long it had been silent. */
  silentMs: number;
  /** First term of this process. */
  first: boolean;
}

/** What being on duty means. Implemented over the Supervisor (service.ts); a stub in tests. */
export interface DutyService {
  /**
   * Bring this machine's copy of the state up to date before trying for a
   * term. May reject: then the term is not tried for (the other machine's
   * work since would be lost) until `takeoverMs` of silence force it.
   */
  prepare(previous: TermRecord | undefined): Promise<void>;
  start(info: TakeoverInfo): Promise<void>;
  stop(mode: StopMode): Promise<void>;
  /** Give the other machine the final state, after `stop('handover')`. */
  handOff(): Promise<void>;
  freeze(): void;
  thaw(): void;
  /** What is frozen will not go on: end it. `stop` does so by itself. */
  kill(): void;
  activity(): { active: number; waiting: number };
  /** Let messages queue instead of starting new turns; returns the undo. */
  hold(): () => void;
  /** Carried on the board while the direct link is down (summary.ts). */
  summary(): string;
  health(): { ok: boolean; reason?: string };
  /** Something worth telling the owner. */
  notify(event: HaEvent): void;
}

export type HaEvent =
  | { type: 'took-over'; previous?: TermRecord; silentMs: number }
  | { type: 'took-back'; previous?: TermRecord }
  | { type: 'handing-over'; reason: string }
  | { type: 'start-failed'; error: string };

export interface HaIntervals {
  /** Renewals over the direct link. */
  beatMs: number;
  /** Renewals through the board while the direct link is down. */
  boardMs: number;
  /** …and while it is up, so that the table stays readable for people. */
  boardIdleMs: number;
  /** After a failed renewal. */
  retryMs: number;
  /** How often the waiting machine looks at the board while it hears from the other one directly. */
  watchIdleMs: number;
  /** …and while it does not. */
  watchMs: number;
  /** No word over the direct link for this long: start looking at the board. */
  directLostMs: number;
  /** How often the primary asks how far the other machine is with handing over: nobody is on duty in between. */
  handoverMs: number;
  /** The primary must have been fit this long before it asks for duty back; longer after repeated takeovers. */
  stableMs: readonly number[];
  /** Takeovers within this window count towards `stableMs`. */
  flapWindowMs: number;
  /** Finishing up: carry on as usual this long, waiting for a quiet moment. */
  drainMs: number;
  /** …then only finish what is running, until this; then interrupt it. */
  drainMaxMs: number;
  /** The machine that asked for a hand-over went quiet: carry on as before. */
  handoverAbandonedMs: number;
  /** On duty but unfit this long: hand over. */
  unfitMs: number;
}

export const DEFAULT_INTERVALS: HaIntervals = {
  beatMs: 10_000,
  boardMs: 25_000,
  boardIdleMs: 300_000,
  retryMs: 5_000,
  watchIdleMs: 300_000,
  watchMs: 15_000,
  directLostMs: 40_000,
  handoverMs: 1_000,
  stableMs: [300_000, 900_000, 3_600_000],
  flapWindowMs: 6 * 3_600_000,
  drainMs: 600_000,
  drainMaxMs: 1_800_000,
  handoverAbandonedMs: 90_000,
  unfitMs: 120_000,
};

export interface HaControllerDeps {
  machine: string;
  role: HaRole;
  clock: HaClock;
  board: Board;
  witness?: Witness;
  /** Only the primary can call the other machine; the standby answers. */
  peer?: PeerClient;
  service: DutyService;
  log: (level: 'info' | 'warn', event: string, fields?: Record<string, unknown>) => void;
  version: string;
  limits?: DutyLimits;
  timings?: HaTimings;
  intervals?: Partial<HaIntervals>;
  /** Survives a restart (ha-state.json); in memory only when left out. */
  memory?: HaMemory;
}

export interface HaMemory {
  /** A person asked for the other machine to be on duty: do not ask for it back. */
  keepAway: boolean;
  /** When this machine lost duty (wall clock), for `stableMs`. */
  lostAt: number[];
  /** The last term won here, until it is given back. */
  term?: Term;
  /** The last term tried for: written before the attempt goes out (rule 5). */
  claim?: { epoch: number; nonce: string };
  save(): void;
}

interface Attempt {
  why: 'free' | 'own' | 'released' | 'silent' | 'recover';
  /** Only while the other machine has shown no sign of life for `takeoverMs`. */
  afterSilence: boolean;
  /** The term that made it all right to try. The board must still show it when the attempt goes out. */
  basis: TermRecord | undefined;
}

const rowChannel = (epoch: number): string => `term:${epoch}`;
const rowSign = (status: TermRecord['status'], beat: number): string => `${status}:${beat}`;

const volatileMemory = (): HaMemory => ({ keepAway: false, lostAt: [], save: () => {} });

/** Runs one async job at a time, and not more often than its interval. */
class Job {
  running = false;
  private last: Moment | undefined;
  private sooner: number | undefined;

  constructor(private readonly clock: HaClock) {}

  due(everyMs: number): boolean {
    if (this.running) return false;
    return this.last === undefined || elapsedAtMost(this.clock, this.last) >= Math.min(everyMs, this.sooner ?? everyMs);
  }

  /** Make `due()` true at once, or `inMs` after the last start. */
  soon(inMs = 0): void {
    this.sooner = inMs;
  }

  run(work: () => Promise<void>, onError: (err: unknown) => void): void {
    this.running = true;
    this.sooner = undefined;
    this.last = this.clock.now();
    work()
      .catch(onError)
      .finally(() => {
        this.running = false;
      });
  }
}

/**
 * One machine's half of the pair (see lease.ts for the rules that make it
 * safe, and docs/ha.md for the whole picture). Driven by `tick()`, once a
 * second; everything that waits is a {@link Job}, so a hung call never keeps
 * the expiry check from running.
 */
export class HaController implements DutySource {
  readonly lease: Lease;
  readonly silence: Silence;
  private readonly timings: HaTimings;
  private readonly every: HaIntervals;
  private readonly memory: HaMemory;
  private phaseNow: HaPhase = 'starting';
  /** Last board state read; `undefined` until the first successful read. */
  private board: { top: TermRecord | undefined; at: Moment } | undefined;
  /** Highest term known to be taken or tried for, whether or not its row is there. */
  private highest: number;
  /** A term that Feishu says is taken although its row is not there (deleted by hand). */
  private rowless = 0;
  private trying = false;
  private lastBeat = 0;
  private terms = 0;
  /** Primary: the other machine's last promise. */
  private lastGrant: { at: Moment; fit: boolean; unfit?: string } | undefined;
  /** Standby: last promise given. */
  private lastHeard: Moment | undefined;
  private lastAsked: Moment | undefined;
  private peerSeen: { status: PeerStatus; at: Moment } | undefined;
  private fitSince: Moment | undefined;
  private unfitSince: Moment | undefined;
  private handover: { since: Moment; sinceWall: number; reason: string; asked: boolean; unhold?: () => void } | undefined;
  private releasing = false;
  private stopping = false;
  /** Whether the service is up; starts and stops run strictly one after the other. */
  private serving = false;
  private serviceQueue: Promise<unknown> = Promise.resolve();
  private pendingStart: TakeoverInfo | undefined;
  private startFailures = 0;
  private wantBack = false;
  private readonly jobs: Record<
    'beat' | 'renew' | 'audit' | 'read' | 'recoverBeat' | 'recoverBoard' | 'acquire' | 'peer' | 'start',
    Job
  >;

  constructor(private readonly deps: HaControllerDeps) {
    this.timings = deps.timings ?? DEFAULT_TIMINGS;
    this.every = { ...DEFAULT_INTERVALS, ...deps.intervals };
    this.memory = deps.memory ?? volatileMemory();
    this.highest = Math.max(this.memory.claim?.epoch ?? 0, this.memory.term?.epoch ?? 0);
    this.lease = new Lease(deps.clock, this.timings);
    this.silence = new Silence(deps.clock);
    const job = () => new Job(deps.clock);
    this.jobs = {
      beat: job(), renew: job(), audit: job(), read: job(), recoverBeat: job(),
      recoverBoard: job(), acquire: job(), peer: job(), start: job(),
    };
  }

  // ---- what the rest of the bridge asks ----------------------------------

  get machine(): string {
    return this.deps.machine;
  }

  get standIn(): boolean {
    return this.deps.role === 'standby';
  }

  get limits(): DutyLimits | undefined {
    return this.deps.limits;
  }

  /** Whether the other machine may change files here: not while this one uses them, or is about to. */
  mayReceive(): boolean {
    return !this.holds() && !this.trying && !this.serving && !this.releasing;
  }

  /** The other machine is up and stays out: what is not urgent may rely on it. */
  peerUp(): boolean {
    return this.directWorks();
  }

  /** On duty, with nobody to take over should something happen: why. */
  peerTrouble(): string | undefined {
    if (this.phaseNow !== 'on') return undefined;
    if (!this.directWorks()) return '联系不上';
    return this.lastGrant?.fit ? undefined : (this.lastGrant?.unfit ?? '现在接不了班');
  }

  /** The other machine is on duty and can be reached. */
  peerServes(): boolean {
    return !this.holds() && (this.peerSeen?.status.phase === 'on' || this.peerSeen?.status.phase === 'handing-over');
  }

  state(): DutyState {
    if (!this.holds()) return 'off';
    return this.lease.valid() ? 'on' : 'suspended';
  }

  get phase(): HaPhase {
    return this.phaseNow;
  }

  /** How long this machine may go on acting without another renewal. */
  remainingMs(): number {
    return Math.max(0, this.lease.remainingMs());
  }

  /** Answered over the direct link and to `ha status`. */
  status(): PeerStatus {
    const top = this.board?.top;
    const activity = this.holds() ? this.deps.service.activity() : { active: 0, waiting: 0 };
    return {
      machine: this.deps.machine,
      // Not over until the board says so: that is what the other machine goes by.
      phase: this.releasing ? 'handing-over' : this.phaseNow,
      epoch: this.knownEpoch(),
      ...(top ? { holder: top.holder, status: top.status } : {}),
      ...activity,
      ...(this.handover ? { handingOverSince: this.handover.sinceWall } : {}),
      ...(this.deps.role === 'standby' && this.wantBack ? { wantsReturn: true } : {}),
      fit: this.deps.service.health().ok,
      version: this.deps.version,
    };
  }

  /** For `ha status`: what this machine knows beyond {@link status}. */
  details(): Record<string, unknown> {
    const ago = (m: Moment | undefined) => (m ? Math.round(elapsedAtMost(this.deps.clock, m)) : undefined);
    return {
      role: this.deps.role,
      duty: this.state(),
      leaseRemainingMs: Math.round(this.lease.remainingMs()),
      silenceMs: Math.round(this.silence.ms()),
      boardReadAgoMs: ago(this.board?.at),
      directGrantAgoMs: ago(this.lastGrant?.at),
      directHeardAgoMs: ago(this.lastHeard),
      ...(this.peerSeen ? { peer: this.peerSeen.status, peerSeenAgoMs: ago(this.peerSeen.at) } : {}),
      fitForMs: ago(this.fitSince),
      health: this.deps.service.health(),
      keepAway: this.memory.keepAway,
    };
  }

  // ---- the direct link, answering side -----------------------------------

  /** The primary renews its term here. */
  onBeat(request: BeatRequest): BeatReply {
    const top = this.board?.top;
    const health = this.deps.service.health();
    const reply = (granted: boolean): BeatReply => ({
      granted,
      epoch: this.knownEpoch(),
      ...(top ? { holder: top.holder } : {}),
      phase: this.phaseNow,
      fit: health.ok,
      ...(health.reason ? { unfit: health.reason } : {}),
    });
    // Never promise while on duty, while trying, or before knowing what the board says.
    if (this.holds() || this.trying || !this.board) return reply(false);
    if (request.epoch < this.knownEpoch()) return reply(false);
    if (top && top.epoch === request.epoch && top.holder !== request.from) return reply(false);
    this.lastHeard = this.deps.clock.now();
    this.silence.heard();
    this.silence.expect(rowChannel(request.epoch), rowSign('on', request.beat));
    return reply(true);
  }

  /** The other machine asks for duty. Repeating the request confirms that it still wants it. */
  onHandoverRequest(request: { from: string; epoch: number; reason: string }): PeerStatus {
    this.lastAsked = this.deps.clock.now();
    if (this.phaseNow === 'on') this.beginHandover(request.reason, true);
    // Released already: it is on its way (copying the state first), do not take the term back.
    else if (!this.holds()) this.silence.heard();
    return this.status();
  }

  /** The other machine released its term for us: look at the board now, not at the next interval. */
  onOffer(request: { from: string; epoch: number; reason: string }): PeerStatus {
    this.deps.log('info', 'offer', { from: request.from, epoch: request.epoch, reason: request.reason });
    this.jobs.read.soon();
    return this.status();
  }

  // ---- what a person asks for ---------------------------------------------

  /**
   * 手动切换. On the machine on duty: finish up and hand over. On the
   * waiting primary: ask for duty back without the usual wait.
   */
  requestSwitch(reason: string): { ok: boolean; message: string } {
    if (this.phaseNow === 'handing-over') return { ok: true, message: '正在交班，等手上的任务收尾。' };
    if (this.phaseNow === 'on' && this.deps.role === 'primary') {
      if (!this.peerReady()) return { ok: false, message: '联系不上从机，或它现在接不了，先不切换。' };
      this.memory.keepAway = true;
      this.memory.save();
      this.beginHandover(reason, false);
      return { ok: true, message: '开始交班：先等手上的任务收尾，再换到从机。' };
    }
    if (this.phaseNow === 'on') {
      // Its state has to be fetched by the primary, which sees the wish at its next look.
      this.wantBack = true;
      return { ok: true, message: '已告诉主机来接回；它在线的话 1 分钟内开始。' };
    }
    if (this.deps.role === 'primary') {
      this.memory.keepAway = false;
      this.memory.save();
      this.wantBack = true;
      this.jobs.peer.soon();
      return { ok: true, message: '已开始接回值班。' };
    }
    return { ok: false, message: '从机现在没有值班，请在主机上切换。' };
  }

  // ---- the loop ------------------------------------------------------------

  tick(): void {
    if (this.stopping) return;
    this.trackHealth();
    switch (this.phaseNow) {
      case 'on':
      case 'handing-over':
        if (!this.lease.valid()) {
          this.suspend();
          break;
        }
        this.renew();
        this.ensureServing();
        if (this.phaseNow === 'handing-over') this.continueHandover();
        else this.handOverIfUnfit();
        break;
      case 'suspended':
        this.recover();
        break;
      default:
        this.watch();
    }
  }

  /** The process is going away: stop acting. The term stays as it is, so that a restart takes it up again. */
  async shutdown(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const term = this.holds() ? this.lease.term : undefined;
    if (term) {
      await this.inOrder(() => {
        // Ran out, but nobody is known to have taken over: what was going on here is not void yet.
        const mode = this.lease.valid() ? 'shutdown' : 'suspended';
        const stopped = this.stopService(mode);
        if (mode === 'suspended') {
          // Nothing will settle it any more. Only now, with the records closed, may what waits for that give up.
          this.phaseNow = 'watching';
          dutyChanged();
        }
        return stopped;
      });
      if (this.lease.valid()) {
        await this.deps.board
          .update(term.recordId, { beat: this.nextBeat(), summary: this.deps.service.summary() })
          .catch((err: unknown) => this.deps.log('warn', 'last-renewal-failed', { err: String(err) }));
      }
    }
    this.phaseNow = 'watching';
    this.lease.drop();
    dutyChanged();
  }

  // ---- on duty ---------------------------------------------------------------

  private holds(): boolean {
    return this.phaseNow === 'on' || this.phaseNow === 'handing-over' || this.phaseNow === 'suspended';
  }

  /** Never the same twice, not even across a restart: only a change shows that this machine is alive. */
  private nextBeat(): number {
    this.lastBeat = Math.max(this.lastBeat + 1, Math.floor(this.deps.clock.now().wall));
    return this.lastBeat;
  }

  private knownEpoch(): number {
    return Math.max(this.highest, this.lease.term?.epoch ?? 0);
  }

  /** The other machine is up, watching, and promised to stay out just now. */
  private directWorks(): boolean {
    return this.lastGrant !== undefined && elapsedAtMost(this.deps.clock, this.lastGrant.at) < this.every.beatMs * 2.5;
  }

  private granted({ fit, unfit }: BeatReply): void {
    this.lastGrant = { at: this.deps.clock.now(), fit, ...(unfit ? { unfit } : {}) };
  }

  private peerReady(): boolean {
    return this.directWorks() && this.lastGrant?.fit === true;
  }

  private renew(): void {
    const { peer } = this.deps;
    if (peer && this.jobs.beat.due(this.every.beatMs)) this.jobs.beat.run(() => this.beatOnce(peer), () => {});
    if (this.jobs.renew.due(this.directWorks() ? this.every.boardIdleMs : this.every.boardMs)) {
      this.jobs.renew.run(
        () => this.renewOnBoard(),
        (err) => {
          this.deps.log('warn', 'renew-failed', { err: String(err), remainingMs: Math.round(this.lease.remainingMs()) });
          this.jobs.renew.soon(this.directWorks() ? this.every.boardMs : this.every.retryMs);
        },
      );
    }
  }

  private async beatOnce(peer: PeerClient): Promise<void> {
    const term = this.lease.term;
    if (!term) return;
    const sentAt = this.deps.clock.now();
    const reply = await peer.beat({ from: this.deps.machine, epoch: term.epoch, beat: this.lastBeat });
    if (reply.granted) {
      if (!this.lease.promised(term.epoch, sentAt)) return;
      this.granted(reply);
      if (this.phaseNow === 'suspended' && this.lease.valid()) this.resume('direct');
    } else if (reply.epoch > term.epoch) {
      // It knows of a later term than ours: find out whose, right away.
      this.deps.log('warn', 'renewal-refused', { mine: term.epoch, theirs: reply.epoch, phase: reply.phase });
      this.jobs.recoverBoard.soon();
      if (this.phaseNow !== 'suspended' && this.jobs.audit.due(this.every.retryMs)) {
        this.jobs.audit.run(async () => void (await this.loseIfTaken()), () => {});
      }
    }
  }

  private async renewOnBoard(): Promise<void> {
    const term = this.lease.term;
    const sentAt = this.lease.startRenewal();
    if (!term || !sentAt) return;
    try {
      await this.deps.board.update(term.recordId, {
        beat: this.nextBeat(),
        // Only worth its size while the state cannot be copied over directly.
        ...(this.directWorks() ? {} : { summary: this.deps.service.summary() }),
      });
    } catch (err) {
      if (err instanceof TermRowGoneError && this.lease.term?.epoch === term.epoch) this.lease.expire();
      else await this.renewOnWitness(term.epoch);
      throw err;
    }
    if (this.lease.term?.epoch !== term.epoch) return;
    if (!this.lease.renewed(sentAt)) this.deps.log('warn', 'renewal-too-late', { epoch: term.epoch });
  }

  private async renewOnWitness(epoch: number): Promise<void> {
    const sentAt = this.lease.startRenewal();
    if (!this.deps.witness || !sentAt) return;
    try {
      await this.deps.witness.touch();
    } catch (err) {
      this.deps.log('warn', 'witness-failed', { err: String(err) });
      return;
    }
    if (this.lease.term?.epoch === epoch && this.lease.renewed(sentAt)) this.deps.log('info', 'renewed-on-witness', { epoch });
  }

  /** On duty but not serving (just won, a start failed, a hand-over was cut short): keep at it while the lease lasts. */
  private ensureServing(): void {
    if (this.serving || this.releasing || !this.jobs.start.due(this.every.boardMs)) return;
    const epoch = this.lease.term?.epoch ?? 0;
    const info = this.pendingStart ?? { epoch, silent: false, silentMs: 0, first: false };
    this.jobs.start.run(
      () =>
        this.inOrder(async () => {
          if (this.serving || this.releasing || this.lease.term?.epoch === undefined) return;
          await this.deps.service.start(info);
          this.serving = true;
          this.pendingStart = undefined;
          this.startFailures = 0;
        }),
      (err) => {
        this.startFailures++;
        this.deps.log('warn', 'start-failed', { epoch, attempt: this.startFailures, err: String(err) });
        if (this.startFailures < 3) return;
        // Cannot serve: rather than hold the term for nothing, let the other machine have it.
        this.startFailures = 0;
        this.deps.service.notify({ type: 'start-failed', error: String(err) });
        if (this.phaseNow === 'on' && this.peerReady()) void this.release('start-failed');
      },
    );
  }

  private inOrder(work: () => Promise<void>): Promise<void> {
    const next = this.serviceQueue.then(work);
    this.serviceQueue = next.catch(() => {});
    return next;
  }

  private async stopService(mode: StopMode): Promise<void> {
    if (!this.serving) {
      // Nothing to stop (its start failed, say), but what was frozen is still there: launchd's tasks, above all.
      if (mode === 'lost' || mode === 'suspended') this.deps.service.kill();
      return;
    }
    this.serving = false;
    await this.deps.service
      .stop(mode)
      .catch((err: unknown) => this.deps.log('warn', 'stop-failed', { mode, err: String(err) }));
  }

  // ---- lease ran out ------------------------------------------------------------

  private suspend(): void {
    this.phaseNow = 'suspended';
    this.deps.log('warn', 'suspended', { epoch: this.lease.term?.epoch });
    this.deps.service.freeze();
    this.cancelHandover();
    this.jobs.recoverBeat.soon();
    this.jobs.recoverBoard.soon();
    this.recover();
  }

  private recover(): void {
    const { peer } = this.deps;
    if (peer && this.jobs.recoverBeat.due(this.every.retryMs)) this.jobs.recoverBeat.run(() => this.beatOnce(peer), () => {});
    if (this.jobs.recoverBoard.due(this.every.retryMs)) {
      this.jobs.recoverBoard.run(
        () => this.recoverOnBoard(),
        (err) => this.deps.log('warn', 'recover-failed', { err: String(err) }),
      );
    }
  }

  private async recoverOnBoard(): Promise<void> {
    if (await this.loseIfTaken()) return;
    if (this.phaseNow !== 'suspended') return;
    if (await this.tryForTerm({ why: 'recover', afterSilence: false, basis: this.board?.top })) this.resume('board');
    else await this.loseIfTaken();
  }

  /** The other machine has a later term: this one is over. */
  private async loseIfTaken(): Promise<boolean> {
    const top = await this.readBoard();
    const mine = this.lease.term;
    if (!mine || !this.holds() || !top || top.epoch <= mine.epoch) return false;
    if (top.holder === this.deps.machine) {
      // An attempt of ours that was given up for lost took effect after all.
      if (this.claimed(top)) this.lease.adopt({ epoch: top.epoch, recordId: top.recordId });
      return false;
    }
    this.deps.log('warn', 'lost', { mine: mine.epoch, theirs: top.epoch, holder: top.holder });
    this.forget();
    this.noteLoss();
    this.leaveDuty();
    // A start still under way settles first, then is undone.
    void this.inOrder(() => this.stopService('lost'));
    return true;
  }

  private resume(via: string): void {
    if (this.phaseNow !== 'suspended') return;
    this.phaseNow = 'on';
    this.deps.log('info', 'resumed', { epoch: this.lease.term?.epoch, via });
    this.deps.service.thaw();
    dutyChanged();
  }

  private leaveDuty(): void {
    this.phaseNow = 'watching';
    this.lease.drop();
    this.lastGrant = undefined;
    this.pendingStart = undefined;
    this.wantBack = false;
    this.cancelHandover();
    this.silence.heard();
    this.fitSince = undefined;
    dutyChanged();
  }

  private noteLoss(): void {
    this.memory.lostAt.push(this.deps.clock.now().wall);
    this.memory.save();
  }

  // ---- handing over ---------------------------------------------------------------

  private beginHandover(reason: string, asked: boolean): void {
    if (this.phaseNow !== 'on') return;
    const now = this.deps.clock.now();
    this.phaseNow = 'handing-over';
    this.handover = { since: now, sinceWall: now.wall, reason, asked };
    this.lastAsked = now;
    this.deps.log('info', 'handing-over', { epoch: this.lease.term?.epoch, reason });
    this.deps.service.notify({ type: 'handing-over', reason });
  }

  private cancelHandover(): void {
    this.handover?.unhold?.();
    this.handover = undefined;
  }

  private continueHandover(): void {
    const handover = this.handover;
    if (!handover || this.releasing) return;
    const abandoned = handover.asked
      ? this.lastAsked !== undefined && elapsedAtMost(this.deps.clock, this.lastAsked) > this.every.handoverAbandonedMs
      : !this.directWorks();
    if (abandoned) {
      this.deps.log('warn', 'handover-abandoned', { reason: handover.reason });
      this.cancelHandover();
      this.phaseNow = 'on';
      return;
    }
    const since = elapsedAtMost(this.deps.clock, handover.since);
    const { active, waiting } = this.deps.service.activity();
    if (since > this.every.drainMs && !handover.unhold) {
      handover.unhold = this.deps.service.hold();
      this.deps.log('info', 'handover-holding', { active, waiting });
    }
    // Messages held back are on disk; the other machine picks them up.
    const quiet = active === 0 && (waiting === 0 || handover.unhold !== undefined);
    if (!quiet && since <= this.every.drainMaxMs) return;
    this.deps.log('info', 'handover-finishing', { active, waiting, waitedMs: Math.round(since) });
    void this.release(handover.reason);
  }

  /**
   * Stop serving (the lease keeps being renewed meanwhile), give the lease up,
   * and only then say so on the board: once that write is on its way the other
   * machine may act on it, whether or not we ever hear that it arrived.
   */
  private async release(reason: string): Promise<void> {
    const term = this.lease.term;
    if (!term || this.releasing) return;
    this.releasing = true;
    // Still on duty until the lease is given up: a job due by now is the other machine's, not one to refuse and skip.
    const unhold = this.deps.service.hold();
    try {
      await this.inOrder(() => this.stopService('handover'));
      await this.deps.service.handOff();
      // Ran out or taken meanwhile: `recover` is dealing with it.
      if (this.lease.term?.epoch !== term.epoch || !this.lease.valid()) return;
      const summary = this.deps.service.summary();
      this.forget();
      this.leaveDuty();
      if (await this.markReleased(term, reason, summary)) {
        this.deps.log('info', 'released', { epoch: term.epoch, reason });
        const top = this.board?.top;
        if (this.board && top?.epoch === term.epoch) this.board = { ...this.board, top: { ...top, status: 'released' } };
      }
    } catch (err) {
      this.deps.log('warn', 'release-failed', { err: String(err) });
    } finally {
      unhold();
      this.releasing = false;
      // Still on duty after all: `ensureServing` takes the work up again.
      if (this.phaseNow === 'handing-over') {
        this.cancelHandover();
        this.phaseNow = 'on';
      }
    }
    if (this.holds()) return;
    await this.deps.peer
      ?.offer({ from: this.deps.machine, epoch: term.epoch, reason })
      .catch((err: unknown) => this.deps.log('warn', 'offer-failed', { err: String(err) }));
  }

  private async markReleased(term: Term, reason: string, summary: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.deps.board.update(term.recordId, {
          status: 'released',
          reason,
          beat: this.nextBeat(),
          summary,
        });
        return true;
      } catch (err) {
        this.deps.log('warn', 'mark-released-failed', { attempt, err: String(err) });
      }
    }
    return false;
  }

  // ---- not on duty -------------------------------------------------------------------

  private watch(): void {
    this.lookAtBoard();
    this.talkToPeer();
    this.takeUpWithoutBoard();
    if (this.releasing || !this.jobs.acquire.due(this.every.retryMs)) return;
    const attempt = this.mayTry();
    if (!attempt) return;
    this.jobs.acquire.run(
      () => this.takeDuty(attempt),
      (err) => this.deps.log('warn', 'acquire-failed', { why: attempt.why, err: String(err) }),
    );
  }

  /**
   * Restarted while the board cannot be read. The other machine knows the
   * terms from before; if it promises that ours was the last one, that is as
   * good as the board (rule 5).
   */
  private takeUpWithoutBoard(): void {
    const { peer } = this.deps;
    const term = this.memory.term;
    if (!peer || !term || this.board || this.phaseNow !== 'starting' || !this.jobs.beat.due(this.every.beatMs)) return;
    this.jobs.beat.run(
      async () => {
        const sentAt = this.deps.clock.now();
        const reply = await peer.beat({ from: this.deps.machine, epoch: term.epoch, beat: this.lastBeat });
        if (!reply.granted || this.board || this.phaseNow !== 'starting') return;
        this.lease.win(term, sentAt);
        if (!this.lease.valid()) return this.lease.drop();
        this.granted(reply);
        this.deps.log('info', 'taken-up-without-board', { epoch: term.epoch });
        this.begin({ epoch: term.epoch, silent: false, silentMs: 0, first: true });
      },
      () => {},
    );
  }

  private begin(info: TakeoverInfo): void {
    this.terms++;
    this.pendingStart = info;
    this.phaseNow = 'on';
    this.wantBack = false;
    if (this.memory.keepAway) {
      this.memory.keepAway = false;
      this.memory.save();
    }
    this.jobs.start.soon();
    this.jobs.renew.soon(this.every.boardMs);
    dutyChanged();
    this.ensureServing();
  }

  private lookAtBoard(): void {
    const heardDirectly = this.lastHeard !== undefined && elapsedAtMost(this.deps.clock, this.lastHeard) < this.every.directLostMs;
    if (!this.jobs.read.due(this.board && heardDirectly ? this.every.watchIdleMs : this.every.watchMs)) return;
    this.jobs.read.run(
      async () => {
        await this.readBoard();
        if (this.phaseNow === 'starting') this.phaseNow = 'watching';
        await this.readWitness();
      },
      (err) => {
        this.deps.log('warn', 'watch-failed', { err: String(err), silenceMs: Math.round(this.silence.ms()) });
        this.jobs.read.soon(this.every.watchMs);
      },
    );
  }

  private async readBoard(): Promise<TermRecord | undefined> {
    const rows = await this.deps.board.read();
    const top = currentTerm(rows);
    this.board = { top, at: this.deps.clock.now() };
    this.highest = Math.max(this.highest, top?.epoch ?? 0);
    // Every row of the other machine, not just the latest term: it may still be
    // renewing an earlier one, unaware of a later row (of either machine).
    for (const row of rows) {
      if (row.holder !== this.deps.machine) this.silence.observe(rowChannel(row.epoch), rowSign(row.status, row.beat));
    }
    return top;
  }

  /** Is this row the outcome of our latest attempt? */
  private claimed(row: TermRecord): boolean {
    return row.holder === this.deps.machine && this.memory.claim?.nonce === row.nonce;
  }

  /** The term is over for this machine: never take it up again. */
  private forget(): void {
    this.memory.term = undefined;
    this.memory.claim = undefined;
    this.memory.save();
  }

  /** The board may be unwritable for the holder; a sign of life here counts just as much. */
  private async readWitness(): Promise<void> {
    if (this.deps.witness) this.silence.observe('witness', await this.deps.witness.read());
  }

  /** Why this machine should try for the next term now, if it should. */
  private mayTry(): Attempt | undefined {
    if (!this.board) return undefined;
    // An unfit primary still beats nobody at all; an unfit standby would only be in the way.
    if (this.deps.role === 'standby' && !this.deps.service.health().ok) return undefined;
    const attempt = this.attempt(this.board.top);
    return !attempt.afterSilence || this.silence.ms() >= this.timings.takeoverMs ? attempt : undefined;
  }

  private attempt(top: TermRecord | undefined): Attempt {
    // No rows at all: never used, or emptied by hand while the other machine is on duty.
    if (!top) return { why: 'free', afterSilence: true, basis: top };
    if (top.holder === this.deps.machine) {
      // Handed to the other machine: it has all the time it needs to pick it up.
      if (top.status === 'released') return { why: 'released', afterSilence: true, basis: top };
      return { why: 'own', afterSilence: !this.claimed(top), basis: top };
    }
    if (top.status === 'released') return { why: 'released', afterSilence: false, basis: top };
    return { why: 'silent', afterSilence: true, basis: top };
  }

  private async takeDuty(attempt: Attempt): Promise<void> {
    const { why, basis: previous } = attempt;
    const foreign = previous !== undefined && previous.holder !== this.deps.machine;
    const silentMs = why === 'silent' ? this.silence.ms() : 0;
    if (foreign) {
      try {
        await this.deps.service.prepare(previous);
      } catch (err) {
        this.deps.log('warn', 'prepare-failed', { why, err: String(err) });
        // Handed over properly, so its state is there to be had: try again, unless that takes forever.
        if (why === 'released' && this.silence.ms() < this.timings.takeoverMs * 2) return;
      }
    }
    if (this.phaseNow !== 'watching' && this.phaseNow !== 'starting') return;
    if (!(await this.tryForTerm(attempt))) return;
    this.begin({
      epoch: this.lease.term?.epoch ?? 0,
      ...(foreign ? { previous } : {}),
      silent: why === 'silent',
      silentMs,
      first: this.terms === 0,
    });
    if (foreign) {
      this.deps.service.notify(why === 'silent' ? { type: 'took-over', previous, silentMs } : { type: 'took-back', previous });
    }
  }

  /**
   * Rules 3 and 4: with everything readable and, if required, silent *now*,
   * create the row of the next term; then read back who has it.
   *
   * With rows deleted by hand the next number is a guess, and the other
   * machine may guess differently. Then its silence is required before *and*
   * after: whichever of the two creates its row second sees the other's.
   */
  private async tryForTerm({ why, afterSilence, basis }: Attempt): Promise<boolean> {
    if (this.trying) return false;
    this.trying = true;
    try {
      let lookedAt = this.deps.clock.now();
      const silent = (): boolean => this.silence.ms(lookedAt) >= this.timings.takeoverMs;
      const top = await this.readBoard();
      if (!sameTerm(top, basis)) return false;
      const guessing = !top || top.epoch < this.rowless;
      if (afterSilence || guessing) {
        await this.readWitness();
        if (!silent()) return false;
      }
      const epoch = (guessing ? this.highest : top.epoch) + 1;
      // The same attempt as last time, if that one's outcome was never seen.
      const nonce = this.memory.claim?.epoch === epoch ? this.memory.claim.nonce : randomUUID();
      this.highest = Math.max(this.highest, epoch);
      this.memory.claim = { epoch, nonce };
      this.memory.save();
      const sentAt = this.deps.clock.now();
      let outcome: 'created' | 'taken' | 'unclear';
      try {
        outcome = await this.deps.board.create({
          epoch, holder: this.deps.machine, status: 'on', startedAt: sentAt.wall,
          beat: this.nextBeat(), nonce, reason: why, summary: '',
        });
      } catch (err) {
        outcome = 'unclear';
        this.deps.log('warn', 'create-unclear', { epoch, err: String(err) });
      }
      lookedAt = this.deps.clock.now();
      const now = await this.readBoard();
      if (now?.epoch === epoch && now.nonce === nonce) {
        if (guessing && !silent()) {
          this.forget();
          this.deps.log('warn', 'gave-way', { epoch });
          return false;
        }
        this.lease.win({ epoch, recordId: now.recordId }, sentAt);
        this.memory.term = { epoch, recordId: now.recordId };
        this.memory.save();
        if (this.lease.valid()) {
          this.deps.log('info', 'won', { epoch, why });
          return true;
        }
        // Ours, but it took longer than a lease lasts: win the next one.
        if (!this.holds()) this.lease.drop();
        this.deps.log('warn', 'won-too-late', { epoch });
      } else if (outcome === 'taken' && (now?.epoch ?? 0) < epoch) {
        // Someone took this term but its row is nowhere to be seen. Treat it as
        // a sign of life; if nothing shows up, go past it.
        this.rowless = epoch;
        this.silence.heard();
        this.deps.log('warn', 'term-without-row', { epoch });
      }
      return false;
    } finally {
      this.trying = false;
    }
  }

  // ---- getting duty back (primary) ------------------------------------------------------

  private talkToPeer(): void {
    const { peer } = this.deps;
    const top = this.board?.top;
    if (!peer || !top || top.holder === this.deps.machine) return;
    if (top.status === 'released') {
      // Copying the state can take a while; say that we are coming.
      if (this.jobs.acquire.running && this.jobs.peer.due(this.every.beatMs)) {
        this.jobs.peer.run(
          async () => void (await peer.requestHandover({ from: this.deps.machine, epoch: top.epoch, reason: 'coming' })),
          () => {},
        );
      }
      return;
    }
    if (!this.jobs.peer.due(this.peerSeen?.status.phase === 'handing-over' ? this.every.handoverMs : this.every.watchMs)) return;
    this.jobs.peer.run(
      async () => {
        const status = this.shouldAskBack()
          ? await peer.requestHandover({ from: this.deps.machine, epoch: top.epoch, reason: this.wantBack ? 'manual' : 'primary-back' })
          : await peer.status();
        this.peerSeen = { status, at: this.deps.clock.now() };
        if (status.wantsReturn) this.wantBack = true;
        if (status.phase !== 'on' && status.phase !== 'handing-over') this.jobs.read.soon(this.every.handoverMs);
      },
      (err) => {
        this.peerSeen = undefined;
        this.deps.log('warn', 'peer-unreachable', { err: String(err) });
      },
    );
  }

  private shouldAskBack(): boolean {
    if (this.deps.role !== 'primary' || !this.deps.service.health().ok) return false;
    if (this.wantBack || this.peerSeen?.status.phase === 'handing-over') return true;
    if (this.memory.keepAway) return false;
    return this.fitSince !== undefined && elapsedAtLeast(this.fitSince, this.deps.clock.now()) >= this.stableMs();
  }

  /** 来回抖动时等得更久. */
  private stableMs(): number {
    const now = this.deps.clock.now().wall;
    this.memory.lostAt = this.memory.lostAt.filter((at) => now - at < this.every.flapWindowMs);
    const steps = this.every.stableMs;
    return steps[Math.min(Math.max(this.memory.lostAt.length - 1, 0), steps.length - 1)] ?? 0;
  }

  // ---- fitness ---------------------------------------------------------------------------

  private trackHealth(): void {
    const now = this.deps.clock.now();
    if (this.deps.service.health().ok) {
      this.fitSince ??= now;
      this.unfitSince = undefined;
    } else {
      this.fitSince = undefined;
      this.unfitSince ??= now;
    }
  }

  /** Online but unable to do the work: let the other machine do it. */
  private handOverIfUnfit(): void {
    if (this.deps.role !== 'primary' || !this.unfitSince || !this.peerReady()) return;
    if (elapsedAtMost(this.deps.clock, this.unfitSince) < this.every.unfitMs) return;
    this.noteLoss();
    this.beginHandover(`unfit: ${this.deps.service.health().reason ?? 'unknown'}`, false);
  }
}
