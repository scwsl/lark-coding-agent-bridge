import { readFile } from 'node:fs/promises';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';

/**
 * 课堂精练 loads and rewrites its whole state inside the bridge process, right
 * at start-up. When that kills the process (2026-12-26: out of memory, 1900
 * restarts in 16 hours) every restart dies the same way and no message gets
 * answered. An out-of-memory abort cannot be caught, so the next process has
 * to notice: this file says whether 课堂精练 was on when the last one ended.
 *
 * - On before 课堂精练 starts, off again at an orderly stop. Still on at the
 *   next start: that process died.
 * - {@link CRASH_LIMIT} deaths in {@link CRASH_WINDOW_MS} with no orderly stop
 *   in between: 课堂精练 stays off, messages keep working.
 * - An orderly stop of that process (`restart` after a fix) turns it on again.
 *
 * A process that dies before 课堂精练 starts, or with it held off, says nothing
 * about 课堂精练 and is not counted.
 */

/** Long enough for three rounds of dying at the end of a full-length automatic run. */
export const CRASH_WINDOW_MS = 2 * 60 * 60_000;
export const CRASH_LIMIT = 3;

export interface DreamSuspension {
  at: number;
  crashes: number;
  /** The owner has been told. */
  notified?: boolean;
}

interface GuardState {
  /** 课堂精练 is on in this process (or was, when it died). */
  active?: { pid: number; since: number };
  /** Start-ups that found the process before them dead with 课堂精练 on. */
  crashes?: number[];
  suspended?: DreamSuspension;
}

/** What lives as long as the process: a reconnect builds a new channel in the same one. */
export interface GuardProcess {
  holds: Map<string, { channels: number; suspended?: DreamSuspension }>;
  crashing: boolean;
}

const thisProcess: GuardProcess = { holds: new Map(), crashing: false };

/** An uncaught exception is taking the process down: the shutdown that follows is not an orderly stop. */
export function noteProcessCrash(proc: GuardProcess = thisProcess): void {
  proc.crashing = true;
}

export class DreamCrashGuard {
  private readonly now: () => number;
  private readonly proc: GuardProcess;
  private held = false;

  constructor(
    private readonly file: string,
    opts: { now?: () => number; proc?: GuardProcess } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.proc = opts.proc ?? thisProcess;
  }

  /** Call before 课堂精练 starts. Returns why it must stay off, or `undefined` to go ahead. */
  async begin(): Promise<DreamSuspension | undefined> {
    this.held = true;
    const hold = this.proc.holds.get(this.file);
    if (hold) {
      hold.channels++;
      return hold.suspended;
    }
    const now = this.now();
    const state = await this.read();
    const crashes = (state.crashes ?? []).filter((at) => now - at < CRASH_WINDOW_MS);
    if (state.active) crashes.push(now);
    const suspended =
      state.suspended ?? (crashes.length >= CRASH_LIMIT ? { at: now, crashes: crashes.length } : undefined);
    this.proc.holds.set(this.file, { channels: 1, ...(suspended ? { suspended } : {}) });
    if (suspended) log.warn('dream', 'suspended-after-crashes', { crashes: suspended.crashes, since: suspended.at });
    else if (state.active) log.warn('dream', 'previous-process-died', { pid: state.active.pid, crashes: crashes.length });
    await this.write(suspended ? { suspended } : { active: { pid: process.pid, since: now }, crashes });
    return suspended;
  }

  /** The owner knows; later start-ups in the same suspension stay quiet. */
  async markNotified(): Promise<void> {
    const suspended = this.proc.holds.get(this.file)?.suspended;
    if (!suspended) return;
    suspended.notified = true;
    await this.write({ suspended });
  }

  /** Call first thing in an orderly stop: launchd kills a slow one after a few seconds. */
  async close(): Promise<void> {
    if (!this.held) return;
    this.held = false;
    const hold = this.proc.holds.get(this.file);
    if (!hold || --hold.channels > 0) return;
    this.proc.holds.delete(this.file);
    if (!this.proc.crashing) await this.write({});
  }

  private async read(): Promise<GuardState> {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as GuardState | null;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.fail('dream', err, { step: 'crash-guard-read' });
      return {};
    }
  }

  /** A guard that cannot be written must not take 课堂精练 (or the stop) with it. */
  private async write(state: GuardState): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify(state)}\n`).catch((err: unknown) =>
      log.fail('dream', err, { step: 'crash-guard-write' }),
    );
  }
}

/** Owner DM, and the answer to `/practice`, while 课堂精练 is held off. */
export function dreamSuspendedNotice(suspended: DreamSuspension): string {
  const when = new Date(suspended.at);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return [
    `⛔ 课堂精练已自动停用（${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}）：bridge 开着课堂精练连续崩溃了 ${suspended.crashes} 次。`,
    '收发消息、定时任务照常。原因排除后重启 bridge，课堂精练会重新启用。',
  ].join('\n');
}
