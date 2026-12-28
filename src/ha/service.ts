import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '../core/logger';
import { holdNewWork, type StopMode } from '../runtime/duty';
import type { TermRecord } from './board';
import type { DutyService, HaEvent, HaRole, TakeoverInfo } from './controller';
import type { Freezer } from './freeze';
import type { Health } from './health';
import type { Notices } from './notices';
import { applySummary, dutySummary, parseSummary } from './summary';

/** The two machines' copies of the state (sync.ts), as far as changing over is concerned. */
export interface StateCopy {
  /** Get what the other machine has and this one does not. Rejects unless complete. */
  fetch(): Promise<void>;
  /** The other way round. */
  deliver(): Promise<void>;
  /** When both copies were last the same (wall clock). */
  completeAt(): number | undefined;
  /** Files changed on both sides since the last call; both versions were kept. */
  takeConflicts(): string[];
}

/** Whatever else runs only on the machine on duty. */
export interface DutyExtra {
  start(): void;
  stop(mode: StopMode): void | Promise<void>;
}

export interface BridgeDutyDeps {
  host: {
    startProfile(profile: string): Promise<void>;
    shutdown(mode: StopMode): Promise<void>;
    activity(): { active: number; waiting: number };
  };
  profile: string;
  profileDir: string;
  role: HaRole;
  freezer: Pick<Freezer, 'freeze' | 'thaw' | 'kill'>;
  health: Pick<Health, 'current'>;
  notices: Pick<Notices, 'send'>;
  copy: StateCopy;
  extras?: readonly DutyExtra[];
  /** Agent runs this machine does for the one on duty: over before it goes on duty itself. */
  hosted?: { close(why: string): Promise<void>; open(): void };
  now?: () => number;
}

/** Being on duty: the bridge serves on this machine. */
export class BridgeDuty implements DutyService {
  private readonly now: () => number;

  constructor(private readonly deps: BridgeDutyDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The primary fetches; to the standby everything has been sent already, as far as it could be. */
  async prepare(): Promise<void> {
    if (this.deps.role === 'primary') await this.deps.copy.fetch();
  }

  async start({ previous }: TakeoverInfo): Promise<void> {
    // What it was doing for the other machine is about to be done here, by the bot itself.
    await this.deps.hosted?.close('从机要当班了');
    try {
      const summary = parseSummary(previous?.summary);
      if (summary) await applySummary(this.deps.profileDir, summary);
      await this.deps.host.startProfile(this.deps.profile);
    } catch (err) {
      this.deps.hosted?.open();
      throw err;
    }
    for (const extra of this.deps.extras ?? []) extra.start();
  }

  async stop(mode: StopMode): Promise<void> {
    // Before anything gets the chance to react to being stopped: the other machine is at it already.
    if (mode === 'lost') this.deps.freezer.kill();
    // The other way round here: the bridge closes its records first, or a killed run would be struck off as ended.
    const down = mode === 'suspended' ? this.deps.host.shutdown(mode) : undefined;
    if (down) this.deps.freezer.kill();
    await Promise.all((this.deps.extras ?? []).map((extra) => extra.stop(mode)));
    await (down ?? this.deps.host.shutdown(mode));
    this.deps.hosted?.open();
  }

  async handOff(): Promise<void> {
    // The standby's state is fetched by the primary once it sees the term released.
    if (this.deps.role === 'primary') await this.deps.copy.deliver();
  }

  freeze(): void {
    this.deps.freezer.freeze();
  }

  thaw(): void {
    this.deps.freezer.thaw();
  }

  kill(): void {
    this.deps.freezer.kill();
  }

  activity(): { active: number; waiting: number } {
    return this.deps.host.activity();
  }

  hold(): () => void {
    return holdNewWork();
  }

  summary(): string {
    return JSON.stringify(dutySummary(this.deps.profileDir, this.deps.copy.completeAt() ?? 0, this.now()));
  }

  health(): { ok: boolean; reason?: string } {
    return this.deps.health.current();
  }

  notify(event: HaEvent): void {
    const text = this.describe(event);
    if (!text) return;
    log.info('ha', 'notice', { type: event.type });
    void this.deps.notices.send(text);
  }

  private describe(event: HaEvent): string | undefined {
    const { role } = this.deps;
    const me = role === 'primary' ? '主机' : '从机';
    const other = role === 'primary' ? '从机' : '主机';
    switch (event.type) {
      case 'took-over': {
        const silent = `${other}联系不上（${minutes(event.silentMs)}没有动静），已由${me}接班。`;
        if (role === 'primary') return silent;
        const { runs, waiting } = this.backlog(event.previous);
        const copiedAt = this.deps.copy.completeAt();
        const stale =
          copiedAt !== undefined && this.now() - event.silentMs - copiedAt > STALE_MS
            ? `\n注意：从机手里的数据截止到 ${moment(copiedAt)}，之后的内容要等主机恢复才看得到。`
            : '';
        const work =
          runs + waiting > 0 ? `正在接着处理：没做完的任务 ${runs} 个、排队的消息 ${waiting} 条。` : '当时没有做到一半的任务。';
        return `${silent}${work}${stale}\n主机恢复并稳定后会自动交还；从机做不了的事会直接说明，不会硬试。`;
      }
      case 'took-back': {
        if (role === 'standby') return `主机已把值班交给从机（${reasonText(event.previous?.reason)}）。主机恢复后会自动接回。`;
        const conflicts = this.deps.copy.takeConflicts();
        const { startedAt } = event.previous ?? {};
        const span = startedAt ? `从机代班${minutes(this.now() - startedAt)}（${clock(startedAt)}–${clock(this.now())}）。` : '';
        return (
          `主机已恢复并接回值班。${span}` +
          (conflicts.length > 0
            ? `\n有 ${conflicts.length} 个文件两台都改过，已保留两份，需要时可以人工核对：\n${conflicts.slice(0, 10).map((path) => `- ${path}`).join('\n')}`
            : '')
        );
      }
      case 'handing-over':
        // The way back is reported once it is complete, by the machine that took over.
        return role === 'primary' && event.reason.startsWith('unfit') ? `主机现在做不了事（${reasonText(event.reason)}），正在把值班交给从机。` : undefined;
      case 'start-failed':
        return `${me}在值班，但机器人启动失败：${event.error.slice(0, 300)}`;
    }
  }

  /** What the other machine left behind: from the last copy of its files, and from what it said on the board since. */
  private backlog(previous: TermRecord | undefined): { runs: number; waiting: number } {
    const runs = Object.values(this.read('runs.json')) as Array<{ originMessageId?: string }>;
    const ids = new Set(runs.map((run) => run.originMessageId));
    for (const run of parseSummary(previous?.summary)?.runs ?? []) ids.add(run.messageId);
    const queues = Object.values(this.read('pending.json')) as Array<{ messages?: unknown[] }>;
    const waiting = queues.reduce((sum, queue) => sum + (queue.messages?.length ?? 0), 0);
    return { runs: ids.size, waiting };
  }

  private read(name: string): Record<string, unknown> {
    try {
      return JSON.parse(readFileSync(join(this.deps.profileDir, name), 'utf8')) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
}

/** The standby's copy lags behind by a second or two; more than this is worth mentioning. */
const STALE_MS = 10 * 60_000;

const minutes = (ms: number): string => `约 ${Math.max(1, Math.round(ms / 60_000))} 分钟`;
const clock = (at: number): string => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const moment = (at: number): string =>
  new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const reasonText = (reason: string | undefined): string =>
  !reason || reason === 'manual' ? '手动切换' : reason.replace(/^unfit: /, '').replace(/^start-failed$/, '机器人启动失败');
