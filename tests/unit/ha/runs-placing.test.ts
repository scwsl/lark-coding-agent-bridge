import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentRunOptions } from '../../../src/agent/types';
import { decide, Placements, Placing, type RunRules, type Situation } from '../../../src/ha/runs/placing';

const rules: RunRules = { auto: true, busy: 2, max: 4, here: ['桌面', 'EFK'], there: ['/big'] };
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
    ['long work: there', says('/big thing'), {}, 'there'],
    ['long work, but nothing goes by itself', { ...says('/big thing'), here: 5 }, { auto: false }, 'here'],
    ['a conversation of this machine stays', { ...says('/big thing'), here: 5, was: 'here' }, {}, 'here'],
    ['one of the other machine stays there', { ...says('go on'), was: 'there', there: 4 }, { auto: false }, 'there'],
    ['asked for by name: there', says('x', 'there'), { auto: false }, 'there'],
    ['asked for by name, even about something of this machine', says('桌面', 'there'), {}, 'there'],
    ['asked back', { ...says('x', 'here'), was: 'there' }, {}, 'here'],
  ])('%s', (_name, situation, changed, to) => {
    expect(decide({ ...rules, ...changed }, { ...idle, ...situation })).toEqual({ to });
  });

  it('says so when it is not where the user has reason to expect it', () => {
    expect(decide(rules, { ...idle, ...says('x', 'there'), why: '联系不上从机' }).note).toContain('联系不上从机');
    expect(decide(rules, { ...idle, ...says('x', 'there'), there: 4 }).note).toContain('已经有 4 个任务');
    expect(decide(rules, { ...idle, ...says('x'), was: 'there', why: '联系不上从机' })).toMatchObject({ to: 'here', note: expect.any(String) });
    expect(decide(rules, { ...idle, ...says('打开桌面'), was: 'there' })).toMatchObject({ to: 'here', note: expect.any(String) });
  });
});

describe('placing', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'placing-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function setup(changed: { rules?: Partial<RunRules>; why?: string; active?: number; hurry?: () => Promise<void> } = {}) {
    const log: string[] = [];
    const placements = new Placements(join(dir, 'p.json'));
    const there = { without: () => new Set<string>(), suffix: () => '', spawn: () => { throw new Error('unused'); } };
    const placing = new Placing({
      rules: { ...rules, ...changed.rules },
      sent: { why: () => changed.why, count: 0, settled: async (id) => void log.push(`settled ${id}`), place: () => there },
      placements,
      active: () => changed.active ?? 0,
      covers: (cwd) => cwd === '/ws',
      files: { session: (id) => [`session ${id ?? 'new'}`], sent: ['media'] },
      hurry: async (way, paths) => {
        log.push(`${way} ${paths.join()}`);
        await changed.hurry?.();
      },
    });
    const place = (opts: Partial<AgentRunOptions>) => placing.place({ runId: 'r', prompt: 'P', cwd: '/ws', ...opts });
    return { log, placements, there, place };
  }

  it('a new conversation starts there once its files are', async () => {
    const { log, there, place } = setup();
    expect(await place(says('/big'))).toEqual({ there });
    expect(log).toEqual(['push session new,/ws,media']);
  });

  it('files do not get there in time: here, and said only if it was asked for', async () => {
    const { place } = setup({ hurry: async () => { throw new Error('late'); } });
    expect(await place(says('/big'))).toEqual({});
    expect(await place(says('x', 'there'))).toEqual({ note: expect.stringContaining('没能及时传到从机') });
  });

  it('a conversation of this machine is told that it has moved', async () => {
    const { log, there, place } = setup();
    expect(await place({ ...says('x', 'there'), sessionId: 's1' })).toEqual({ there, prompt: expect.stringMatching(/改在从机上处理[\s\S]*\nP$/) });
    expect(log).toEqual(['settled s1', 'push session s1,/ws,media']);
  });

  it('one that is there goes on there even if nothing can be copied right now', async () => {
    const { placements, there, place } = setup({ rules: { auto: false }, hurry: async () => { throw new Error('late'); } });
    placements.add('s1');
    expect(await place({ ...says('x'), sessionId: 's1' })).toEqual({ there });
  });

  it('comes back for good when somebody else goes on with it, or it is asked back', async () => {
    const { log, placements, place } = setup();
    placements.add('s1');
    expect(await place({ sessionId: 's1' })).toEqual({ prompt: expect.stringMatching(/改在主机上处理[\s\S]*\nP$/) });
    expect(log).toEqual(['settled s1', 'pull session s1,/ws']);
    expect(new Placements(join(dir, 'p.json')).has('s1')).toBe(false);
    expect(await place({ sessionId: 's1' })).toEqual({});
  });

  it('never leaves with limits of its own, or from a directory the other machine does not have', async () => {
    const { place } = setup({ active: 9 });
    expect(await place({ ...says('x', 'there'), guard: {} as never })).toEqual({});
    expect(await place({ ...says('x', 'there'), cwd: '/elsewhere' })).toEqual({ note: expect.stringContaining('工作目录没有同步') });
    expect(await place({ ...says('x'), cwd: '/elsewhere' })).toEqual({});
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
