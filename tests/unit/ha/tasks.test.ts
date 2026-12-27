import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DutyFile, removeDutyFile } from '../../../src/ha/duty-file';
import { DutyTasks, lastAppointment, LaunchdTasks, parseTasks, readTaskStart, runningLaunchdTasks, type DutyTask } from '../../../src/ha/tasks';
import { isAlive } from '../../../src/agent/process-tree';
import { holdNewWork, installDuty, type DutyState } from '../../../src/runtime/duty';

let dir: string;
let state: DutyState = 'on';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ha-tasks-'));
  state = 'on';
  installDuty({ state: () => state, machine: 'm4', standIn: true, limits: { jobs: new Set(['com.x.not-here']) } });
});
afterEach(() => {
  installDuty(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const at = (text: string): number => new Date(text).getTime();

describe('lastAppointment', () => {
  it('reads calendar entries the way launchd does', () => {
    const daily = [{ Hour: 9, Minute: 0 }];
    expect(lastAppointment(daily, at('2026-12-27T08:59:30'), at('2026-12-27T09:00:10'))).toBe(at('2026-12-27T09:00:00'));
    expect(lastAppointment(daily, at('2026-12-27T09:00:00'), at('2026-12-27T09:05:00'))).toBeUndefined();
    // Sunday is 0, and 7 as well.
    expect(lastAppointment([{ Weekday: 7, Hour: 2, Minute: 0 }], at('2026-12-27T01:00:00'), at('2026-12-27T03:00:00'))).toBe(at('2026-12-27T02:00:00'));
    expect(lastAppointment([{ Weekday: 1, Hour: 2, Minute: 0 }], at('2026-12-27T01:00:00'), at('2026-12-27T03:00:00'))).toBeUndefined();
    // Day and weekday: either one.
    expect(lastAppointment([{ Weekday: 1, Day: 27, Hour: 2, Minute: 0 }], at('2026-12-27T01:00:00'), at('2026-12-27T03:00:00'))).toBe(at('2026-12-27T02:00:00'));
    expect(lastAppointment([{ Month: 11, Day: 27, Hour: 2, Minute: 0 }], at('2026-12-27T01:00:00'), at('2026-12-27T03:00:00'))).toBeUndefined();
    // Several: the latest one counts, once.
    const three = [{ Hour: 19, Minute: 0 }, { Hour: 19, Minute: 5 }, { Hour: 19, Minute: 15 }];
    expect(lastAppointment(three, at('2026-12-27T18:59:00'), at('2026-12-27T19:10:00'))).toBe(at('2026-12-27T19:05:00'));
  });

  it('does not make up for appointments of days ago', () => {
    expect(lastAppointment([{ Hour: 4, Minute: 0 }], at('2026-12-20T00:00:00'), at('2026-12-27T18:00:00'))).toBeUndefined();
  });
});

describe('DutyTasks', () => {
  let now = at('2026-12-27T10:00:30');
  const out = () => (existsSync(join(dir, 'out')) ? readFileSync(join(dir, 'out'), 'utf8').trim().split('\n') : []);
  const says = (word: string, then = ''): string[] => ['/bin/sh', '-c', `echo ${word} >> "${join(dir, 'out')}"; ${then}`];
  const make = (tasks: DutyTask[], finishMs?: number) => {
    writeFileSync(join(dir, 'tasks.json'), JSON.stringify(tasks));
    return new DutyTasks({ listPath: join(dir, 'tasks.json'), startsDir: join(dir, 'ran'), machine: 'm4', now: () => now, ...(finishMs ? { finishMs } : {}) });
  };
  /** Everything started has ended. */
  const idle = (tasks: DutyTasks) => vi.waitFor(() => expect((tasks as unknown as { running: Map<string, unknown> }).running.size).toBe(0), 5_000);
  beforeEach(() => void (now = at('2026-12-27T10:00:30')));

  it('starts on coming on duty what launchd would at login, then every so often', async () => {
    const tasks = make([
      { label: 'com.x.loads', argv: says('loads'), every: 60, atLoad: true },
      { label: 'com.x.later', argv: says('later'), every: 60 },
      { label: 'com.x.not-here', argv: says('never'), every: 60, atLoad: true },
    ]);
    tasks.start();
    await idle(tasks);
    expect(out()).toEqual(['loads']);
    expect(readTaskStart(join(dir, 'ran'), 'com.x.loads')).toMatchObject({ machine: 'm4', at: Math.floor(now / 1000) * 1000 });
    now += 59_000;
    tasks.tick();
    expect(out()).toEqual(['loads']);
    now += 2_000;
    tasks.tick();
    await idle(tasks);
    expect(out().sort()).toEqual(['later', 'loads', 'loads']);
    await tasks.stop('shutdown');
  });

  it('keeps an appointment nobody was there for, but not one the other machine kept', async () => {
    const task = (label: string): DutyTask => ({ label, argv: says(label), at: [{ Hour: 9, Minute: 58 }] });
    mkdirSync(join(dir, 'ran'));
    const ran = (label: string, when: string) => writeFileSync(join(dir, 'ran', label), `main ${at(when) / 1000} 1 Sun Dec 27 09:58:00 2026\n`);
    ran('com.x.kept', '2026-12-27T09:58:01');
    ran('com.x.missed', '2026-12-26T09:58:01');
    const tasks = make([task('com.x.kept'), task('com.x.missed'), task('com.x.unknown')]);
    tasks.start();
    await idle(tasks);
    expect(out().sort()).toEqual(['com.x.missed', 'com.x.unknown']);
    tasks.tick();
    await idle(tasks);
    expect(out()).toHaveLength(2);
    await tasks.stop('shutdown');
  });

  it('without a record goes back a few minutes only', async () => {
    now = at('2026-12-27T10:30:00');
    const tasks = make([{ label: 'com.x.unknown', argv: says('x'), at: [{ Hour: 9, Minute: 58 }] }]);
    tasks.start();
    await idle(tasks);
    expect(out()).toEqual([]);
    await tasks.stop('shutdown');
  });

  it('starts nothing while duty is unclear or being handed over, and never the same task twice', async () => {
    const tasks = make([{ label: 'com.x.slow', argv: says('slow', 'sleep 30'), every: 60, atLoad: true }]);
    state = 'suspended';
    tasks.start();
    const release = holdNewWork();
    state = 'on';
    tasks.tick();
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(out()).toEqual([]);
    tasks.tick();
    await vi.waitFor(() => expect(out()).toEqual(['slow']));
    now += 120_000;
    tasks.tick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(out()).toEqual(['slow']);
    const { pid } = readTaskStart(join(dir, 'ran'), 'com.x.slow')!;
    await tasks.stop('shutdown');
    expect(isAlive(pid)).toBe(false);
  });

  it('lets a task finish when handing over, up to a point', async () => {
    const quick = make([{ label: 'com.x.quick', argv: says('begun', `sleep 0.3; echo done >> "${join(dir, 'out')}"`), atLoad: true }]);
    quick.start();
    await quick.stop('handover');
    expect(out()).toEqual(['begun', 'done']);
    const slow = make([{ label: 'com.x.slow', argv: says('slow', 'sleep 30'), atLoad: true }], 200);
    slow.start();
    await vi.waitFor(() => expect(out()).toContain('slow'));
    const { pid } = readTaskStart(join(dir, 'ran'), 'com.x.slow')!;
    await slow.stop('handover');
    expect(isAlive(pid)).toBe(false);
  });

  it('restarts a KeepAlive task, not in a hurry', async () => {
    const tasks = make([{ label: 'com.x.always', argv: says('up'), keepAlive: true }]);
    tasks.start();
    await idle(tasks);
    now += 5_000;
    tasks.tick();
    expect(out()).toEqual(['up']);
    now += 6_000;
    tasks.tick();
    await idle(tasks);
    expect(out()).toEqual(['up', 'up']);
    await tasks.stop('shutdown');
  });

  it('takes up a changed list, and survives a broken one and a command that is not there', async () => {
    const path = join(dir, 'tasks.json');
    const tasks = make([{ label: 'com.x.gone', argv: ['/no/such/command'], atLoad: true }]);
    tasks.start();
    await idle(tasks);
    const replace = (text: string, later: number) => {
      writeFileSync(path, text);
      utimesSync(path, new Date(), new Date(Date.now() + later));
    };
    replace('[{', 1_000);
    tasks.tick();
    replace(JSON.stringify([{ label: 'com.x.new', argv: says('new'), atLoad: true }]), 2_000);
    tasks.tick();
    await idle(tasks);
    expect(out()).toEqual(['new']);
    await tasks.stop('shutdown');
  });

  it('refuses a list it cannot run', () => {
    expect(() => parseTasks([{ label: 'a/b', argv: ['x'] }])).toThrow(/label/);
    expect(() => parseTasks([{ label: 'a', argv: [] }])).toThrow(/incomplete/);
    expect(() => parseTasks({})).toThrow(/list/);
  });
});

describe('LaunchdTasks', () => {
  const start = (script: string) => {
    const child = spawn('/bin/sh', ['-c', script], { stdio: 'ignore' });
    const startTime = execFileSync('ps', ['-o', 'lstart=', '-p', String(child.pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim();
    mkdirSync(join(dir, 'ran'), { recursive: true });
    writeFileSync(join(dir, 'ran', 'com.x.task'), `main 1766800000 ${child.pid} ${startTime}\n`);
    return child;
  };

  it('knows its own running tasks from reused numbers and from the other machine', () => {
    const child = start('sleep 30');
    const ran = join(dir, 'ran');
    expect(runningLaunchdTasks(ran, 'main')).toEqual([child.pid]);
    expect(runningLaunchdTasks(ran, 'm4')).toEqual([]);
    writeFileSync(join(ran, 'com.x.task'), `main 1766800000 ${child.pid} Mon Jan 5 10:00:00 2026\n`);
    expect(runningLaunchdTasks(ran, 'main')).toEqual([]);
    expect(runningLaunchdTasks(join(dir, 'nothing'), 'main')).toEqual([]);
    child.kill('SIGKILL');
  });

  it('are ended when duty goes to the other machine, not when the bridge restarts', async () => {
    const child = start('sleep 30 & wait');
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const tasks = new LaunchdTasks(join(dir, 'ran'), 'main', 100);
    await tasks.stop('shutdown');
    expect(isAlive(child.pid!)).toBe(true);
    await tasks.stop('handover');
    await exited;
  });
});

describe('ha-duty', () => {
  it('says on until the lease runs out, wait while unclear, off otherwise', () => {
    const file = new DutyFile(dir, 'main', () => 90_000);
    const read = () => readFileSync(join(dir, 'ha-duty'), 'utf8').trim().split(' ');
    file.tick();
    const [on, until, asOf, machine, since] = read();
    expect([on, machine, since]).toEqual(['on', 'main', asOf]);
    expect(Number(until) - Number(asOf)).toBeGreaterThanOrEqual(89);
    state = 'suspended';
    file.tick();
    expect(read()[0]).toBe('wait');
    state = 'off';
    file.tick();
    expect(read()[0]).toBe('off');
    state = 'on';
    const release = holdNewWork();
    file.tick();
    expect(read()[0]).toBe('wait');
    release();
    file.tick();
    expect(Number(read()[4])).toBeGreaterThanOrEqual(Number(since));
    removeDutyFile(dir);
    expect(existsSync(join(dir, 'ha-duty'))).toBe(false);
    removeDutyFile(dir);
  });
});
