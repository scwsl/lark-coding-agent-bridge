import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TermRecord } from '../../../src/ha/board';
import type { HaRole } from '../../../src/ha/controller';
import { BridgeDuty, type BridgeDutyDeps } from '../../../src/ha/service';
import { applySummary, dutySummary, parseSummary } from '../../../src/ha/summary';

const T0 = 1_800_000_000_000;
let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'ha-service-'))));
afterEach(() => rm(dir, { recursive: true, force: true }));

const put = (name: string, value: unknown) => writeFile(join(dir, name), JSON.stringify(value));
const get = async (name: string) => JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, never>;

describe('duty summary', () => {
  it('says which slots are done, which messages were taken and which are still being worked on', async () => {
    await put('jobs.json', { jobs: { daily: { enabled: true, nextRunAt: T0 + 5 }, paused: { enabled: false, nextRunAt: T0 } } });
    await put('runs.json', { r1: { scope: 'oc_1', originMessageId: 'om_running', startedAt: T0 - 9 } });
    await put('intake.json', { taken: { om_old: T0 - 1000, om_done: T0 - 10, om_running: T0 - 9 } });
    expect(dutySummary(dir, T0 - 100, T0)).toEqual({
      at: T0,
      jobs: { daily: T0 + 5, paused: null },
      taken: ['om_done'],
      runs: [{ scope: 'oc_1', messageId: 'om_running', startedAt: T0 - 9 }],
    });
  });

  it('brings an older copy forward: done slots are not run again, finished one-shots and paused jobs stay off', async () => {
    await put('jobs.json', {
      jobs: {
        daily: { enabled: true, createdAt: 1, nextRunAt: T0 - 500 },
        ahead: { enabled: true, createdAt: 1, nextRunAt: T0 + 900 },
        oneShotDone: { enabled: true, createdAt: 1, nextRunAt: T0 - 500 },
        pausedThere: { enabled: true, createdAt: 1, nextRunAt: T0 + 1 },
        newer: { enabled: true, createdAt: T0 + 50, nextRunAt: T0 + 60 },
      },
    });
    await put('intake.json', { taken: { om_known: 1 }, seenUntil: 7 });
    await applySummary(dir, { at: T0, jobs: { daily: T0 + 500, ahead: T0 + 100, pausedThere: null }, taken: ['om_known', 'om_new'], runs: [] });
    const { jobs } = await get('jobs.json');
    expect(jobs).toMatchObject({
      daily: { enabled: true, nextRunAt: T0 + 500 },
      ahead: { enabled: true, nextRunAt: T0 + 900 },
      oneShotDone: { enabled: false },
      pausedThere: { enabled: false },
      newer: { enabled: true, nextRunAt: T0 + 60 },
    });
    expect(await get('intake.json')).toEqual({ taken: { om_known: 1, om_new: T0 }, seenUntil: 7 });
  });

  it('switches nothing off when the other machine could not read its own list', async () => {
    await writeFile(join(dir, 'jobs.json'), '{ broken');
    const summary = parseSummary(JSON.stringify(dutySummary(dir, 0, T0)))!;
    expect(summary).not.toHaveProperty('jobs');
    await put('jobs.json', { jobs: { daily: { enabled: true, nextRunAt: 1 } } });
    await applySummary(dir, summary);
    expect(await get('jobs.json')).toEqual({ jobs: { daily: { enabled: true, nextRunAt: 1 } } });
  });

  it('ignores a cell it cannot make sense of', () => {
    for (const text of [undefined, '', 'x', '[]', '{}', '{"at":"soon"}']) expect(parseSummary(text)).toBeUndefined();
  });
});

function setup(role: HaRole, over: Partial<BridgeDutyDeps> = {}) {
  const log: string[] = [];
  const said: string[] = [];
  const duty = new BridgeDuty({
    host: {
      startProfile: async (profile) => void log.push(`start ${profile}`),
      shutdown: async (mode) => void log.push(`shutdown ${mode}`),
      activity: () => ({ active: 0, waiting: 0 }),
    },
    profile: 'claude',
    profileDir: dir,
    role,
    freezer: { freeze: () => log.push('freeze'), thaw: () => log.push('thaw'), kill: () => log.push('kill') },
    health: { current: () => ({ ok: true }) },
    notices: { send: async (text) => void said.push(text) },
    copy: {
      fetch: async () => void log.push('fetch'),
      deliver: async () => void log.push('deliver'),
      completeAt: () => T0 - 60_000,
      takeConflicts: () => [],
    },
    extras: [{ start: () => log.push('extra on'), stop: () => void log.push('extra off') }],
    now: () => T0,
    ...over,
  });
  return { duty, log, said };
}

const term = (over: Partial<TermRecord> = {}): TermRecord => ({
  recordId: 'r', epoch: 4, holder: 'other', status: 'on', startedAt: T0 - 45 * 60_000, beat: 1, nonce: 'n', reason: '', summary: '', createdAt: 0, ...over,
});

describe('BridgeDuty', () => {
  it('kills what was running before the bridge can react, when the other machine is already acting', async () => {
    const { duty, log } = setup('primary');
    await duty.stop('lost');
    expect(log).toEqual(['kill', 'extra off', 'shutdown lost']);
  });

  it('has the records closed before it kills, when it is unclear who is on duty', async () => {
    const { duty, log } = setup('primary');
    await duty.stop('suspended');
    expect(log).toEqual(['shutdown suspended', 'kill', 'extra off']);
  });

  it('stops in good order otherwise', async () => {
    const { duty, log } = setup('primary');
    await duty.stop('handover');
    await duty.handOff();
    expect(log).toEqual(['extra off', 'shutdown handover', 'deliver']);
  });

  it('only the primary moves files: the standby has nothing to fetch or to send', async () => {
    const { duty, log } = setup('standby');
    await duty.prepare();
    await duty.handOff();
    expect(log).toEqual([]);
    const primary = setup('primary');
    await primary.duty.prepare();
    expect(primary.log).toEqual(['fetch']);
  });

  it('takes over what the other machine said it did since the last copy, then starts', async () => {
    await put('jobs.json', { jobs: { daily: { enabled: true, nextRunAt: T0 - 5 } } });
    const { duty, log } = setup('standby');
    const summary = JSON.stringify({ at: T0, jobs: { daily: T0 + 100 }, taken: ['om_1'], runs: [] });
    await duty.start({ epoch: 5, previous: term({ summary }), silent: true, silentMs: 1, first: true });
    expect(await get('jobs.json')).toMatchObject({ jobs: { daily: { nextRunAt: T0 + 100 } } });
    expect(await get('intake.json')).toMatchObject({ taken: { om_1: T0 } });
    expect(log).toEqual(['start claude', 'extra on']);
  });

  it('ends what it does for the other machine before it goes on duty, and takes work again after', async () => {
    const log: string[] = [];
    const hosted = { close: async (why: string) => void log.push(`close ${why}`), open: () => void log.push('open') };
    const host = {
      startProfile: async () => void log.push('start'),
      shutdown: async () => void log.push('shutdown'),
      activity: () => ({ active: 0, waiting: 0 }),
    };
    const { duty } = setup('standby', { hosted, host });
    await duty.start({ epoch: 5, silent: true, silentMs: 1, first: true });
    expect(log).toEqual(['close 从机要当班了', 'start']);
    await duty.stop('handover');
    expect(log.slice(2)).toEqual(['shutdown', 'open']);
  });

  it('takes work again when it could not go on duty after all', async () => {
    const log: string[] = [];
    const { duty } = setup('standby', {
      hosted: { close: async () => void log.push('close'), open: () => void log.push('open') },
      host: {
        startProfile: async () => Promise.reject(new Error('no Feishu')),
        shutdown: async () => {},
        activity: () => ({ active: 0, waiting: 0 }),
      },
    });
    await expect(duty.start({ epoch: 5, silent: true, silentMs: 1, first: true })).rejects.toThrow('no Feishu');
    expect(log).toEqual(['close', 'open']);
  });

  it('tells the owner in words that need no explanation', async () => {
    await put('runs.json', { a: { originMessageId: 'om_1' } });
    await put('pending.json', { s: { messages: [{}, {}] } });
    const standby = setup('standby');
    const summary = JSON.stringify({ at: T0, taken: [], runs: [{ messageId: 'om_1' }, { messageId: 'om_2' }] });
    standby.duty.notify({ type: 'took-over', previous: term({ summary }), silentMs: 170_000 });
    expect(standby.said[0]).toContain('主机联系不上（约 3 分钟没有动静），已由从机接班。正在接着处理：没做完的任务 2 个、排队的消息 2 条。');

    expect(standby.said[0]).not.toContain('截止');
    const behind = setup('standby', {
      copy: { fetch: async () => {}, deliver: async () => {}, completeAt: () => new Date(2027, 0, 2, 3, 4).getTime(), takeConflicts: () => [] },
      now: () => new Date(2027, 0, 2, 9).getTime(),
    });
    behind.duty.notify({ type: 'took-over', previous: term(), silentMs: 170_000 });
    expect(behind.said[0]).toContain('注意：从机手里的数据截止到 1/2 03:04，之后的内容要等主机恢复才看得到。');

    const primary = setup('primary', {
      copy: { fetch: async () => {}, deliver: async () => {}, completeAt: () => 0, takeConflicts: () => ['.occam/a.md'] },
    });
    primary.duty.notify({ type: 'took-back', previous: term() });
    expect(primary.said[0]).toMatch(/^主机已恢复并接回值班。从机代班约 45 分钟（\d\d:\d\d–\d\d:\d\d）。\n有 1 个文件两台都改过.*\n- \.occam\/a\.md$/s);
    primary.duty.notify({ type: 'handing-over', reason: 'unfit: 模型接口连不上' });
    expect(primary.said[1]).toBe('主机现在做不了事（模型接口连不上），正在把值班交给从机。');
    // The standby giving duty back is told once, by the primary.
    standby.duty.notify({ type: 'handing-over', reason: 'primary-back' });
    expect(standby.said).toHaveLength(1);
  });
});
