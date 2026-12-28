import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadHaConfig, parseHaConfig } from '../../../src/ha/config';
import { BaseBoard, FeishuApi } from '../../../src/ha/feishu';
import { takeFirstTerm } from '../../../src/ha/first-term';
import { loadHaMemory } from '../../../src/ha/memory';
import { PeerWatch } from '../../../src/ha/peer-watch';
import { FakeFeishu } from '../../helpers/fake-feishu';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'ha-parts-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ha.json', () => {
  const primary = { enabled: true, machine: 'main', role: 'primary', board: { app: 'a', table: 't' }, peer: { ssh: 'user@host', identity: '~/.ssh/key' } };

  it('absent or not enabled: an ordinary bridge', async () => {
    expect(await loadHaConfig(dir)).toBeUndefined();
    writeFileSync(join(dir, 'ha.json'), JSON.stringify({ ...primary, enabled: false }));
    expect(await loadHaConfig(dir)).toBeUndefined();
    expect(await loadHaConfig(dir, true)).toMatchObject({ machine: 'main' });
  });

  it('reads both roles', () => {
    expect(parseHaConfig(primary)).toEqual({
      machine: 'main', role: 'primary', labels: {}, board: { app: 'a', table: 't' }, peer: { ssh: 'user@host', identity: join(homedir(), '.ssh/key') },
    });
    const { peer: _, ...rest } = primary;
    expect(parseHaConfig({ ...rest, role: 'standby', labels: { m4: '从机' }, limits: { accounts: ['default'], note: '没有 X' }, probe: 'https://x' })).toMatchObject({
      role: 'standby', labels: { m4: '从机' }, limits: { jobs: [], accounts: ['default'], note: '没有 X' }, probe: 'https://x',
    });
  });

  it('reads which runs go to the standby: none unless it is said, by name only unless "auto" is on', () => {
    expect(parseHaConfig(primary)).not.toHaveProperty('runs');
    expect(parseHaConfig({ ...primary, runs: {} })?.runs).toEqual({ auto: false, busy: 2, max: 4, here: [], there: [] });
    expect(parseHaConfig({ ...primary, runs: { note: '先取代码' } })?.runs?.note).toBe('先取代码');
    expect(parseHaConfig({ ...primary, runs: { auto: true, busy: 1, max: 6, here: ['X'], first: ['Y'], there: ['/build'] } })?.runs).toEqual({
      auto: true, busy: 1, max: 6, here: ['X'], first: ['Y'], there: ['/build'],
    });
    for (const runs of [{ auto: 'yes' }, { busy: 0 }, { max: 1.5 }, { here: 'X' }, { first: 'X' }, [], 'on']) {
      expect(() => parseHaConfig({ ...primary, runs }), JSON.stringify(runs)).toThrow(/ha\.json/);
    }
    const { peer: _, ...rest } = primary;
    expect(() => parseHaConfig({ ...rest, role: 'standby', runs: {} })).toThrow(/ha\.json/);
  });

  it('does not start as a single machine when something is missing', async () => {
    for (const wrong of [{ role: 'boss' }, { machine: '' }, { board: { app: 'a' } }, { peer: undefined }, { role: 'standby' }, { limits: { jobs: 'x' } }, { witness: 3 }]) {
      expect(() => parseHaConfig({ ...primary, ...wrong }), JSON.stringify(wrong)).toThrow(/ha\.json/);
    }
    writeFileSync(join(dir, 'ha.json'), '{ "enabled": true,');
    await expect(loadHaConfig(dir)).rejects.toThrow();
  });
});

describe('ha-state.json', () => {
  it('keeps the term, the attempt and the losses over a restart, and starts empty when broken', () => {
    const path = join(dir, 'state.json');
    const errors: unknown[] = [];
    const memory = loadHaMemory(path, (err) => errors.push(err));
    expect(memory).toMatchObject({ keepAway: false, lostAt: [] });
    Object.assign(memory, { keepAway: true, lostAt: [1], term: { epoch: 3, recordId: 'r' }, claim: { epoch: 4, nonce: 'n' } });
    memory.save();
    expect(loadHaMemory(path, (err) => errors.push(err))).toMatchObject({ keepAway: true, lostAt: [1], term: { epoch: 3, recordId: 'r' }, claim: { epoch: 4, nonce: 'n' } });
    expect(errors).toEqual([]);
    writeFileSync(path, '{');
    expect(loadHaMemory(path, (err) => errors.push(err)).term).toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});

describe('the first term', () => {
  const setup = () => {
    const feishu = new FakeFeishu();
    const board = new BaseBoard(new FeishuApi({ tenant: 'feishu', appId: 'a', secret: async () => 's', fetch: feishu.fetch }), { app: 'a', table: 't' });
    const path = join(dir, 'state.json');
    return { feishu, board, path, memory: loadHaMemory(path, (err) => { throw err; }) };
  };

  it('is written down as an attempt before it is asked for, and then held', async () => {
    const { feishu, board, path, memory } = setup();
    const create = board.create.bind(board);
    board.create = (term) => {
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ claim: { epoch: 1, nonce: term.nonce } });
      return create(term);
    };
    expect(await takeFirstTerm(board, memory, 'main', 77)).toBeUndefined();
    expect(feishu.rows).toMatchObject([{ record_id: 'rec1', fields: { 任期: 1, 机器: 'main', 状态: '在岗', 报到序号: 77 } }]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ term: { epoch: 1, recordId: 'rec1' } });
  });

  it('goes past a term that was given back', async () => {
    const { feishu, board, memory } = setup();
    await board.create({ epoch: 4, holder: 'm4', status: 'released', startedAt: 1, beat: 1, nonce: 'x', reason: '', summary: '' });
    expect(await takeFirstTerm(board, memory, 'main')).toBeUndefined();
    expect(feishu.top('任期')).toBe(5);
    expect(memory).toMatchObject({ term: { epoch: 5, recordId: 'rec2' }, claim: { epoch: 5 } });
  });

  it('leaves a board alone that is in use', async () => {
    const { feishu, board, memory } = setup();
    await board.create({ epoch: 9, holder: 'm4', status: 'on', startedAt: 1, beat: 1, nonce: 'x', reason: '', summary: '' });
    expect(await takeFirstTerm(board, memory, 'main')).toMatchObject({ epoch: 9, holder: 'm4' });
    expect(feishu.rows).toHaveLength(1);
    expect(memory.claim).toBeUndefined();
  });

  it('does not claim to hold what it did not get', async () => {
    const { feishu, board, memory } = setup();
    await board.create({ epoch: 1, holder: 'x', status: 'on', startedAt: 1, beat: 1, nonce: 'x', reason: '', summary: '' });
    feishu.rows.length = 0;
    await expect(takeFirstTerm(board, memory, 'main')).rejects.toThrow(/没有写成/);
    expect(memory.term).toBeUndefined();
  });
});

describe('PeerWatch', () => {
  const setup = () => {
    const state = { now: 0, trouble: undefined as string | undefined, relevant: true };
    const said: string[] = [];
    const watch = new PeerWatch({ trouble: () => state.trouble, relevant: () => state.relevant, send: (text) => said.push(text), now: () => state.now });
    const pass = (minutes: number) => {
      for (let i = 0; i < minutes * 2; i++) {
        state.now += 30_000;
        watch.tick();
      }
    };
    return { state, said, pass };
  };

  it('says once that there is no stand-in, and once that there is one again', () => {
    const { state, said, pass } = setup();
    pass(5);
    state.trouble = '联系不上';
    pass(29);
    expect(said).toEqual([]);
    pass(300);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^从机已经 30 分钟没法接班（联系不上）。.*没人登录/s);
    state.trouble = undefined;
    pass(1);
    state.trouble = '联系不上';
    pass(5);
    expect(said).toHaveLength(1);
    state.trouble = undefined;
    pass(10);
    expect(said).toHaveLength(2);
    expect(said[1]).toMatch(/恢复了.*约 33\d 分钟/);
  });

  it('keeps short gaps to itself, and does not count the time this machine was not on duty', () => {
    const { state, said, pass } = setup();
    for (let i = 0; i < 10; i++) {
      state.trouble = '联系不上';
      pass(20);
      state.trouble = undefined;
      pass(5);
    }
    state.trouble = '数据还没有完整同步过';
    pass(20);
    state.relevant = false;
    pass(60);
    state.relevant = true;
    pass(20);
    expect(said).toEqual([]);
    pass(15);
    expect(said).toEqual([expect.stringContaining('（数据还没有完整同步过）')]);
    expect(said[0]).not.toContain('蒲公英');
  });
});
