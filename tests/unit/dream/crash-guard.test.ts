import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CRASH_WINDOW_MS,
  DreamCrashGuard,
  dreamSuspendedNotice,
  noteProcessCrash,
  type GuardProcess,
} from '../../../src/dream/crash-guard.js';

const MIN = 60_000;

describe('课堂精练 crash guard', () => {
  let dir: string;
  let file: string;
  let now: number;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dream-guard-'));
    file = join(dir, 'dream-guard.json');
    now = Date.parse('2026-12-26T04:00:00+08:00');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** A fresh bridge process: nothing of the last one's memory, only the file. */
  const boot = (proc: GuardProcess = { holds: new Map(), crashing: false }) => ({
    proc,
    guard: new DreamCrashGuard(file, { now: () => now, proc }),
  });
  /** Start with 课堂精练 on and die without a word, `times` in a row. */
  const crash = async (times: number, everyMs = 30_000) => {
    for (let i = 0; i < times; i++) {
      expect(await boot().guard.begin()).toBeUndefined();
      now += everyMs;
    }
  };

  it('replays 12-26: dying every 30 s, the fourth start leaves 课堂精练 off', async () => {
    await crash(3);
    expect(await boot().guard.begin()).toMatchObject({ crashes: 3, at: now });
  });

  it('stays off, and says so only once, while the process keeps dying for another reason', async () => {
    await crash(3);
    const first = boot().guard;
    expect((await first.begin())?.notified).toBeUndefined();
    await first.markNotified();
    now += 5 * 60 * MIN;
    expect(await boot().guard.begin()).toMatchObject({ crashes: 3, notified: true });
  });

  it('asks for the notice again when it could not be sent', async () => {
    await crash(3);
    await boot().guard.begin();
    expect((await boot().guard.begin())?.notified).toBeUndefined();
  });

  it('is on again after an orderly restart', async () => {
    await crash(3);
    const { guard } = boot();
    expect(await guard.begin()).toBeDefined();
    await guard.close();
    expect(await boot().guard.begin()).toBeUndefined();
  });

  it('starts counting afresh after an orderly stop', async () => {
    await crash(2);
    const { guard } = boot();
    await guard.begin();
    await guard.close();
    await crash(2);
    expect(await boot().guard.begin()).toBeUndefined();
  });

  it('catches runs that die forty minutes in, not deaths hours apart', async () => {
    await crash(3, 39 * MIN);
    expect(await boot().guard.begin()).toBeDefined();
    await rm(file);
    await crash(6, CRASH_WINDOW_MS / 2 + MIN);
    expect(await boot().guard.begin()).toBeUndefined();
  });

  it('counts the shutdown after an uncaught exception as a death', async () => {
    for (let i = 0; i < 3; i++) {
      const { guard, proc } = boot();
      expect(await guard.begin()).toBeUndefined();
      noteProcessCrash(proc);
      await guard.close();
    }
    expect(await boot().guard.begin()).toBeDefined();
  });

  it('a reconnect neither counts as a death nor ends the watch', async () => {
    const { guard: before, proc } = boot();
    await before.begin();
    const after = boot(proc).guard;
    expect(await after.begin()).toBeUndefined();
    await before.close();
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ active: { pid: process.pid }, crashes: [] });
    await after.close();
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({});
  });

  it('a reconnect does not turn a held-off 课堂精练 back on', async () => {
    await crash(3);
    const { guard: before, proc } = boot();
    await before.begin();
    const after = boot(proc).guard;
    expect(await after.begin()).toBeDefined();
    await before.close();
    expect(await boot().guard.begin()).toBeDefined();
  });

  it('close without begin leaves the file alone', async () => {
    await crash(1);
    const text = await readFile(file, 'utf8');
    await boot().guard.close();
    expect(await readFile(file, 'utf8')).toBe(text);
  });

  it('goes ahead when the file is damaged', async () => {
    await writeFile(file, '{"active":');
    expect(await boot().guard.begin()).toBeUndefined();
  });

  it('tells the owner what still works and how to turn it on again', () => {
    const text = dreamSuspendedNotice({ at: new Date(2026, 11, 26, 4, 2).getTime(), crashes: 3 });
    expect(text).toContain('12-26 04:02');
    expect(text).toContain('连续崩溃了 3 次');
    expect(text).toContain('重启 bridge');
  });
});
