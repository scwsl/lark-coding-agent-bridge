import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { log } from '../core/logger';
import { isAlive, listDescendants, signalAll } from '../agent/process-tree';
import { writeFileAtomicSync } from '../platform/atomic-write';
import { psEnv, trackAgentChild } from '../platform/child-ledger';
import { dutyLimits, mayStartWork, type StopMode } from '../runtime/duty';
import type { DutyExtra } from './service';

/**
 * 随值班走的定时任务. The bot is more than the bridge: on the primary, launchd
 * runs scripts that watch, remind and report. `bin/on-duty` in front of such a
 * command keeps it to the machine on duty. The standby has no launch agents;
 * there `DutyTasks` runs the same commands while it is on duty, from a list
 * exported on the primary, reading the schedule the way launchd does.
 */
export interface DutyTask {
  label: string;
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Where its output goes. */
  log?: string;
  /** `StartInterval`, seconds. */
  every?: number;
  /** `StartCalendarInterval`. */
  at?: CalendarTime[];
  /** `RunAtLoad`: also when coming on duty. */
  atLoad?: boolean;
  /** `KeepAlive`: started again whenever it ends. */
  keepAlive?: boolean;
}

/** What is left out matches anything. */
export interface CalendarTime {
  Month?: number;
  Day?: number;
  Weekday?: number;
  Hour?: number;
  Minute?: number;
}

const MINUTE = 60_000;
/** An appointment nobody was there for is kept this late, as launchd does after a sleep… */
const LATE_MS = 12 * 60 * MINUTE;
/** …but only this late if it is not known when the task last ran. */
const LATE_UNKNOWN_MS = 10 * MINUTE;
const TICK_MS = 5_000;
/** Coming on duty makes many of them due at once. */
const STARTS_PER_TICK = 3;
const RESTART_MS = 10_000;

function matches(time: CalendarTime, date: Date): boolean {
  const is = (want: number | undefined, value: number) => want === undefined || want === value;
  if (!is(time.Minute, date.getMinutes()) || !is(time.Hour, date.getHours()) || !is(time.Month, date.getMonth() + 1)) return false;
  const weekday = time.Weekday === undefined ? undefined : time.Weekday % 7 === date.getDay();
  const day = time.Day === undefined ? undefined : time.Day === date.getDate();
  // Both given: either will do (launchd.plist(5)).
  if (weekday !== undefined && day !== undefined) return weekday || day;
  return weekday ?? day ?? true;
}

/** The last appointment after `from`, up to and including `to`. */
export function lastAppointment(times: readonly CalendarTime[], from: number, to: number): number | undefined {
  for (let at = Math.floor(to / MINUTE) * MINUTE; at > from && at > to - LATE_MS; at -= MINUTE) {
    const date = new Date(at);
    if (times.some((time) => matches(time, date))) return at;
  }
  return undefined;
}

/** When and where each task last started: one small file per task, the same on both machines. */
export interface TaskStart {
  machine: string;
  at: number;
  pid: number;
  /** `ps -o lstart=`; tells the process from a later one with its number. */
  startTime?: string;
}

export const taskStartsDir = (rootDir: string): string => join(rootDir, 'ha-ran');

export function readTaskStart(dir: string, label: string): TaskStart | undefined {
  try {
    const m = /^(\S+) (\d+) (\d+)(?: (.+))?$/.exec(readFileSync(join(dir, label), 'utf8').trim());
    if (!m) return undefined;
    return { machine: m[1]!, at: Number(m[2]) * 1000, pid: Number(m[3]), ...(m[4] ? { startTime: m[4].replace(/\s+/g, ' ') } : {}) };
  } catch {
    return undefined;
  }
}

function writeTaskStart(dir: string, label: string, start: TaskStart): void {
  try {
    writeFileAtomicSync(join(dir, label), `${start.machine} ${Math.floor(start.at / 1000)} ${start.pid}\n`);
  } catch (err) {
    log.warn('ha', 'task-start-record', { label, err: String(err) });
  }
}

/** Tasks launchd started on this machine through `bin/on-duty` and that are still at it. */
export function runningLaunchdTasks(dir: string, machine: string): number[] {
  let labels: string[];
  try {
    labels = readdirSync(dir);
  } catch {
    return [];
  }
  return labels.flatMap((label) => {
    const start = readTaskStart(dir, label);
    if (!start?.startTime || start.machine !== machine || !isAlive(start.pid)) return [];
    try {
      const startTime = execFileSync('ps', ['-o', 'lstart=', '-p', String(start.pid)], { encoding: 'utf8', timeout: 5_000, env: psEnv() });
      return startTime.trim().replace(/\s+/g, ' ') === start.startTime ? [start.pid] : [];
    } catch {
      return [];
    }
  });
}

const family = (pids: readonly number[]): number[] => pids.flatMap((pid) => [pid, ...listDescendants(pid)]);

async function gone(pids: readonly number[], withinMs: number): Promise<boolean> {
  for (const until = Date.now() + withinMs; ; ) {
    if (!pids.some(isAlive)) return true;
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Asks nicely first. */
async function end(pids: readonly number[]): Promise<void> {
  const all = family(pids);
  signalAll(all, 'SIGTERM');
  if (!(await gone(all, 5_000))) signalAll(all.filter(isAlive), 'SIGKILL');
}

/** How long tasks may take to finish on their own when duty is handed over. */
const FINISH_MS = 60_000;

/** The primary's side: launchd starts them; when duty goes to the other machine they have to end. */
export class LaunchdTasks implements DutyExtra {
  constructor(
    private readonly dir: string,
    private readonly machine: string,
    private readonly finishMs = FINISH_MS,
  ) {}

  start(): void {}

  async stop(mode: StopMode): Promise<void> {
    // A restart of the bridge keeps the term, and has nothing to do with them.
    if (mode === 'shutdown') return;
    const pids = runningLaunchdTasks(this.dir, this.machine);
    if (!(await gone(pids, this.finishMs))) await end(pids.filter(isAlive));
  }
}

export interface DutyTasksOptions {
  /** The exported list; read again when it changes. */
  listPath: string;
  startsDir: string;
  machine: string;
  now?: () => number;
  finishMs?: number;
}

interface Running {
  child: ChildProcess;
  ended: Promise<void>;
}

/** The standby's side. */
export class DutyTasks implements DutyExtra {
  private readonly now: () => number;
  private tasks: DutyTask[] = [];
  private listAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private readonly running = new Map<string, Running>();
  /** Started here since coming on duty. */
  private readonly started = new Map<string, number>();
  /** Appointments up to here are dealt with. */
  private readonly settled = new Map<string, number>();

  constructor(private readonly opts: DutyTasksOptions) {
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    this.started.clear();
    this.settled.clear();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
    this.tick();
  }

  async stop(mode: StopMode): Promise<void> {
    clearInterval(this.timer);
    const running = [...this.running.values()];
    if (running.length === 0) return;
    if (mode === 'handover') {
      const finished = Promise.all(running.map((run) => run.ended));
      await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, this.opts.finishMs ?? FINISH_MS))]);
    }
    await end([...this.running.values()].flatMap((run) => run.child.pid ?? []));
  }

  tick(): void {
    if (!mayStartWork()) return;
    this.read();
    let starts = 0;
    for (const task of this.tasks) {
      if (starts >= STARTS_PER_TICK) return;
      if (this.running.has(task.label) || dutyLimits().jobs.has(task.label) || !this.due(task)) continue;
      this.run(task);
      starts++;
    }
  }

  private due(task: DutyTask): boolean {
    const now = this.now();
    const last = this.started.get(task.label);
    if (last === undefined && (task.atLoad || task.keepAlive)) return true;
    if (task.keepAlive) return now - last! >= RESTART_MS;
    if (task.every) {
      if (last === undefined) this.started.set(task.label, now);
      else return now - last >= task.every * 1000;
    }
    if (!task.at) return false;
    let from = this.settled.get(task.label);
    if (from === undefined) {
      from = readTaskStart(this.opts.startsDir, task.label)?.at ?? now - LATE_UNKNOWN_MS;
      this.settled.set(task.label, from);
    }
    return lastAppointment(task.at, from, now) !== undefined;
  }

  private run(task: DutyTask): void {
    const at = this.now();
    this.started.set(task.label, at);
    this.settled.set(task.label, at);
    const out = task.log ? this.open(task.log) : undefined;
    let child: ChildProcess;
    try {
      child = spawn(task.argv[0]!, task.argv.slice(1), {
        ...(task.cwd ? { cwd: task.cwd } : {}),
        env: { ...process.env, ...task.env },
        stdio: ['ignore', out ?? 'ignore', out ?? 'ignore'],
      });
    } catch (err) {
      log.warn('ha', 'task-failed', { label: task.label, err: String(err) });
      return;
    } finally {
      if (out !== undefined) closeSync(out);
    }
    const ended = new Promise<void>((resolve) => {
      const over = (fields: Record<string, unknown>, failed: boolean) => {
        if (!this.running.delete(task.label)) return;
        log[failed ? 'warn' : 'info']('ha', 'task-ended', { label: task.label, ms: this.now() - at, ...fields });
        resolve();
      };
      child.once('error', (err) => over({ err: String(err) }, true));
      child.once('exit', (code, signal) => over({ code, signal }, code !== 0));
    });
    this.running.set(task.label, { child, ended });
    log.info('ha', 'task-started', { label: task.label, pid: child.pid });
    if (child.pid === undefined) return;
    // Its own name, not the interpreter's: that is what `ps` shows.
    trackAgentChild(child, task.argv.find((arg) => /\.\w+$/.test(basename(arg))) ?? task.argv[0]!);
    writeTaskStart(this.opts.startsDir, task.label, { machine: this.opts.machine, at, pid: child.pid });
  }

  private open(path: string): number | undefined {
    try {
      mkdirSync(dirname(path), { recursive: true });
      return openSync(path, 'a', 0o600);
    } catch (err) {
      log.warn('ha', 'task-log', { path, err: String(err) });
      return undefined;
    }
  }

  private read(): void {
    try {
      const at = statSync(this.opts.listPath).mtimeMs;
      if (at === this.listAt) return;
      this.tasks = parseTasks(JSON.parse(readFileSync(this.opts.listPath, 'utf8')));
      this.listAt = at;
    } catch (err) {
      // Halfway through being replaced, or not there yet: what was read last still holds.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('ha', 'task-list', { err: String(err) });
    }
  }
}

export function parseTasks(raw: unknown): DutyTask[] {
  if (!Array.isArray(raw)) throw new Error('the task list must be a list');
  return raw.map((item: DutyTask) => {
    if (!item?.label || !Array.isArray(item.argv) || typeof item.argv[0] !== 'string') throw new Error(`incomplete task: ${JSON.stringify(item)}`);
    // The label names a file.
    if (!/^[\w.-]+$/.test(item.label)) throw new Error(`task label: ${item.label}`);
    return item;
  });
}
