import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentRunOptions } from '../../../src/agent/types';
import { decide, Placements, Placing, Staying, Subjects, type RunRules, type Situation } from '../../../src/ha/runs/placing';

const rules: RunRules = { auto: true, busy: 2, max: 4, here: ['桌面', 'EFK'], first: ['排查'], there: ['/big'] };
const idle = { here: 0, there: 0 };
const says = (text: string, wanted?: 'here' | 'there') => ({ placement: { text, ...(wanted ? { wanted } : {}) } });

describe('which machine', () => {
  it.each<[string, Partial<Situation>, Partial<RunRules>, 'here' | 'there']>([
    ['somebody else asks: here, whatever is said', { here: 9 }, {}, 'here'],
    ['a new conversation with little going on: here', says('hi'), {}, 'here'],
    ['…with a lot going on here: there', { ...says('hi'), here: 2 }, {}, 'there'],
    ['…unless it is about something only this machine has', { ...says('查一下 efk'), here: 2 }, {}, 'here'],
    ['…or the other one has enough to do', { ...says('hi'), here: 2, there: 4 }, {}, 'here'],
    ['…or takes nothing', { ...says('hi'), here: 2, why: '联系不上从机' }, {}, 'here'],
    ['…or has no room for more', { ...says('hi'), here: 2, full: '磁盘' }, {}, 'here'],
    ['…not even for long work', { ...says('/big thing'), full: '磁盘' }, {}, 'here'],
    ['…but what is there goes on there', { ...says('go on'), was: 'there', full: '磁盘' }, {}, 'there'],
    ['work this machine does better: here', { ...says('排查一下'), here: 1 }, {}, 'here'],
    ['…even if it has to do with work for the other one', says('排查 /big'), {}, 'here'],
    ['…but there when this one is full', { ...says('排查一下'), here: 2 }, {}, 'there'],
    ['the first line counts before the background below it', says('/big ABC-1\n背景：桌面，EFK，排查'), {}, 'there'],
    ['…and the rest when it tells nothing', says('https://x/ABC-1\n看下 EFK'), {}, 'here'],
    ['one of the other machine stays while this one is full, even for what is done better here', { ...says('排查一下'), was: 'there', here: 2 }, {}, 'there'],
    ['…or for the background of its own work', { ...says('/big 看护\n排查过'), was: 'there' }, {}, 'there'],
    ['long work: there', says('/big thing'), {}, 'there'],
    ['long work, but nothing goes by itself', { ...says('/big thing'), here: 5 }, { auto: false }, 'here'],
    ['a conversation of this machine stays', { ...says('/big thing'), here: 5, was: 'here' }, {}, 'here'],
    ['one of the other machine stays there', { ...says('go on'), was: 'there', there: 4 }, { auto: false }, 'there'],
    ['asked for by name: there', says('x', 'there'), { auto: false }, 'there'],
    ['asked for by name, even about something of this machine', says('桌面', 'there'), {}, 'there'],
    ['asked back', { ...says('x', 'here'), was: 'there' }, {}, 'here'],
    ['the branch is checked out here: here, even for long work', { ...says('/big ABC-1'), tree: 'here', here: 9 }, {}, 'here'],
    ['…or there: there, even what is done better here', { ...says('排查 ABC-1'), tree: 'there', there: 4, full: '磁盘' }, {}, 'there'],
    ['…even for a conversation of this machine', { ...says('ABC-1'), tree: 'there', was: 'here' }, {}, 'there'],
    ['…but not for something only this machine has', { ...says('ABC-1 的桌面'), tree: 'there' }, {}, 'here'],
    ['…nor by itself when nothing goes by itself', { ...says('ABC-1'), tree: 'there' }, { auto: false }, 'here'],
    ['a branch that came up earlier does not decide about another question', { ...says('排查一下'), tree: 'there', implied: true }, {}, 'here'],
    ['…but about going on', { ...says('继续'), tree: 'there', implied: true }, {}, 'there'],
    ['named the other way', { ...says('ABC-1', 'here'), tree: 'there' }, {}, 'here'],
  ])('%s', (_name, situation, changed, to) => {
    expect(decide({ ...rules, ...changed }, { ...idle, ...situation })).toEqual({ to });
  });

  it('says so when it is not where the user has reason to expect it', () => {
    expect(decide(rules, { ...idle, ...says('x', 'there'), why: '联系不上从机' }).note).toContain('联系不上从机');
    expect(decide(rules, { ...idle, ...says('x', 'there'), there: 4 }).note).toContain('已经有 4 个任务');
    expect(decide(rules, { ...idle, ...says('x', 'there'), full: '那边磁盘只剩 9 GB' }).note).toContain('磁盘只剩 9 GB');
    expect(decide(rules, { ...idle, ...says('x'), was: 'there', why: '联系不上从机' })).toMatchObject({ to: 'here', note: expect.any(String) });
    expect(decide(rules, { ...idle, ...says('打开桌面'), was: 'there' })).toMatchObject({ to: 'here', note: expect.any(String) });
    expect(decide(rules, { ...idle, ...says('排查一下'), was: 'there' })).toMatchObject({ to: 'here', note: expect.stringContaining('主机上更快') });
    expect(decide(rules, { ...idle, ...says('ABC-1'), tree: 'here', was: 'there' })).toEqual({ to: 'here', note: '要改的工作区在主机，改在主机处理' });
    expect(decide(rules, { ...idle, ...says('ABC-1'), tree: 'there', why: '联系不上从机' })).toMatchObject({ to: 'here', note: expect.stringContaining('由主机接过来做') });
  });
});

describe('placing', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'placing-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function setup(changed: { rules?: Partial<RunRules>; why?: string; full?: string; active?: number; hurry?: () => Promise<void>; here?: string[]; there?: string[] } = {}) {
    const log: string[] = [];
    const placements = new Placements(join(dir, 'p.json'));
    const trips: object[] = [];
    const there = { without: () => new Set<string>(), suffix: () => '', spawn: () => { throw new Error('unused'); } };
    const placing = new Placing({
      rules: { ...rules, ...changed.rules },
      sent: { why: () => changed.why, full: () => changed.full, count: 0, settled: async (id) => void log.push(`settled ${id}`), place: (trip) => {
        trips.push(trip);
        return there;
      } },
      placements,
      subjects: new Subjects(join(dir, 's.json')),
      trees: async () => ({ here: changed.here ?? [], there: changed.there ?? [] }),
      active: () => changed.active ?? 0,
      covers: (cwd) => cwd === '/ws',
      files: { session: (id) => [`session ${id ?? 'new'}`], sent: ['media'] },
      hurry: async (way, paths) => {
        log.push(`${way} ${paths.join()}`);
        await changed.hurry?.();
      },
    });
    const place = (opts: Partial<AgentRunOptions>) => placing.place({ runId: 'r', prompt: 'P', cwd: '/ws', ...opts });
    return { log, placements, there, trips, place };
  }

  it('a new conversation starts there once its files are', async () => {
    const { log, there, trips, place } = setup();
    expect(await place(says('/big'))).toEqual({ there });
    expect(trips).toEqual([{ moved: false, away: false }]);
    expect(log).toEqual(['push session new,/ws,media']);
  });

  it('tells which way files are being copied while the run waits for them', async () => {
    const { placements, place } = setup();
    const ways: string[] = [];
    const placement = (text: string) => ({ placement: { text, onCopy: (way: 'push' | 'pull') => void ways.push(way) } });
    await place(placement('hi'));
    expect(ways).toEqual([]);
    await place(placement('/big'));
    placements.set('s1', 'hosted');
    await place({ ...placement('打开桌面'), sessionId: 's1' });
    expect(ways).toEqual(['push', 'pull']);
  });

  it('no room over there: here', async () => {
    const { log, place } = setup({ full: '磁盘' });
    expect(await place(says('/big'))).toEqual({});
    expect(log).toEqual([]);
  });

  it('files do not get there in time: here, and said only if it was asked for', async () => {
    const { place } = setup({ hurry: async () => { throw new Error('late'); } });
    expect(await place(says('/big'))).toEqual({});
    expect(await place(says('x', 'there'))).toEqual({ note: expect.stringContaining('没能及时传到从机') });
  });

  it('a conversation of this machine is told that it has moved', async () => {
    const { log, there, trips, place } = setup();
    expect(await place({ ...says('x', 'there'), sessionId: 's1' })).toEqual({ there });
    expect(trips).toEqual([{ moved: true, away: false }]);
    expect(log).toEqual(['settled s1', 'push session s1,/ws,media']);
  });

  it('one that is there goes on there even if nothing can be copied right now', async () => {
    const { placements, there, trips, place } = setup({ rules: { auto: false }, hurry: async () => { throw new Error('late'); } });
    placements.set('s1', 'hosted');
    expect(await place({ ...says('x'), sessionId: 's1' })).toEqual({ there });
    expect(trips).toEqual([{ moved: false, away: true }]);
  });

  it('comes back for good when somebody else goes on with it, or it is asked back', async () => {
    const { log, placements, place } = setup();
    placements.set('s1', 'hosted');
    expect(await place({ sessionId: 's1' })).toEqual({ prompt: expect.stringMatching(/改在主机上处理[\s\S]*\nP$/) });
    expect(log).toEqual(['settled s1', 'pull session s1,/ws']);
    expect(new Placements(join(dir, 'p.json')).get('s1')).toBeUndefined();
    expect(await place({ sessionId: 's1' })).toEqual({});
  });

  it('one the standby had while on duty itself is back already, and only has to be told', async () => {
    const { log, placements, there, trips, place } = setup();
    placements.set('s1', 'alone');
    expect(await place({ ...says('x'), sessionId: 's1' })).toEqual({ prompt: expect.stringMatching(/改在主机上处理[\s\S]*\nP$/) });
    expect(log).toEqual([]);
    expect(await place({ ...says('x'), sessionId: 's1' })).toEqual({});
    placements.set('s1', 'alone');
    expect(await place({ ...says('x', 'there'), sessionId: 's1' })).toEqual({ there });
    expect(trips).toEqual([{ moved: true, away: true }]);
  });

  it('never leaves with limits of its own, or from a directory the other machine does not have', async () => {
    const { place } = setup({ active: 9 });
    expect(await place({ ...says('x', 'there'), guard: {} as never })).toEqual({});
    expect(await place({ ...says('x', 'there'), cwd: '/elsewhere' })).toEqual({ note: expect.stringContaining('工作目录没有同步') });
    expect(await place({ ...says('x'), cwd: '/elsewhere' })).toEqual({});
  });

  it('goes to the machine that has the branch, and still knows it when the next message does not say', async () => {
    const { placements, there, place } = setup({ here: ['bugfix/ABC-1-x'], there: ['bugfix/ABC-2-y'] });
    const first = await place(says('/big 看护 ABC-2'));
    expect(first.there).toBe(there);
    first.onSession!('s2');
    placements.set('s2', 'hosted');
    expect(await place({ ...says('继续'), sessionId: 's2' })).toEqual({ there });

    const other = await place({ ...says('/big 看护\n分支 bugfix/ABC-1-x 冲突'), sessionId: 's2' });
    expect(other).toMatchObject({ note: expect.stringContaining('工作区在主机'), prompt: expect.stringContaining('改在主机上处理') });
    other.onSession!('s2');
    expect(await place({ ...says('/big 继续'), sessionId: 's2' })).toEqual({});
  });

  it('takes the branch over when the machine that has it cannot be reached', async () => {
    const { placements, place } = setup({ why: '联系不上从机', there: ['bugfix/ABC-2-y'], rules: { note: '用 take 接过来' } });
    expect(await place(says('ABC-2 解冲突'))).toMatchObject({
      note: expect.stringContaining('由主机接过来做'),
      prompt: expect.stringMatching(/bugfix\/ABC-2-y 在从机上有工作区[\s\S]*用 take 接过来[\s\S]*\nP$/),
    });
    placements.set('s1', 'hosted');
    expect((await place({ ...says('ABC-2 解冲突'), sessionId: 's1' })).prompt).toMatch(/改在主机上处理[\s\S]*用 take 接过来[\s\S]*bugfix\/ABC-2-y 在从机上有工作区[\s\S]*\nP$/);
  });

  it('checked out on both: as if nothing had been said', async () => {
    const { there, place } = setup({ here: ['bugfix/ABC-1-x'], there: ['bugfix/ABC-1-x'] });
    expect((await place(says('看下 ABC-1'))).there).toBeUndefined();
    expect((await place(says('/big ABC-1'))).there).toBe(there);
  });

  it('counts what is still on its way', async () => {
    let go = () => {};
    const { place, there } = setup({ rules: { max: 1 }, hurry: () => new Promise((resolve) => (go = resolve)) });
    const first = place(says('/big'));
    expect(await place(says('/big'))).toEqual({});
    go();
    expect(await first).toEqual({ there });
  });
});

describe('a machine that keeps its runs', () => {
  let dir: string;
  let placements: Placements;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'staying-'));
    placements = new Placements(join(dir, 'p.json'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (sessionId?: string): AgentRunOptions => ({ runId: 'r', prompt: 'P', ...(sessionId ? { sessionId } : {}) });

  it('the standby on duty tells a conversation once where it is, whoever had it before', async () => {
    const standby = new Staying(placements, { note: '没有 EFK' });
    placements.set('hosted', 'hosted');
    for (const id of ['main', 'hosted']) {
      const first = await standby.place(run(id));
      expect(first.prompt).toMatch(/改在从机上处理[\s\S]*没有 EFK[\s\S]*主机不在线[\s\S]*\nP$/);
      // Not started yet: it has not been told.
      expect((await standby.place(run(id))).prompt).toBeDefined();
      first.onSession!(id);
      expect((await standby.place(run(id))).prompt).toBeUndefined();
    }
  });

  it('one that began there has it in its system prompt, and is told once it is back on the primary', async () => {
    const fresh = await new Staying(placements, { note: '没有 EFK' }).place(run());
    expect(fresh.prompt).toBeUndefined();
    fresh.onSession!('new');
    const primary = new Staying(placements);
    expect((await primary.place(run('new'))).prompt).toMatch(/改在主机上处理[\s\S]*\nP$/);
    expect(await primary.place(run('new'))).toEqual({});
    expect(await primary.place(run('other'))).toEqual({});
  });
});
