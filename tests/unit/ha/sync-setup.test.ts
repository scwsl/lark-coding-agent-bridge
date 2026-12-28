import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { haPeerSocketPath } from '../../../src/ha/pair';
import { servePeer } from '../../../src/ha/peer-link';
import { SyncMark } from '../../../src/ha/sync/mark';
import { FileSync } from '../../../src/ha/sync/setup';
import { sweepDated } from '../../../src/ha/sync/sweep';
import { Tree } from '../../../src/ha/sync/tree';
import { bridgeTrees, loadSyncList, parseSyncList } from '../../../src/ha/sync/trees';

let root: string;
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'ha-setup-'))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (path: string, text = path) => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
};
const get = (path: string) => readFileSync(join(root, path), 'utf8');

describe('what is copied', () => {
  it('takes along the state of the bot, and leaves what belongs to the machine', async () => {
    const profile = '.lark-channel/profiles/claude';
    const bot = ['sessions.json', 'runs.json', 'added-next-year.json', 'kickoffs/k.json', 'holidays/2027.json', 'usage.json', 'dream-state.json', 'audit.jsonl', 'media/oc_1/a.png'];
    const machine = ['.keystore.salt', 'secrets.enc', 'ui.json', 'jobs.json.bak-1', 'logs/today.log', 'knowledge/MEMORY.md', 'skill-libraries/x/SKILL.md', 'lark-cli/config.json', 'kb.sock', 'dream/out.md'];
    for (const name of [...bot, ...machine]) put(`${profile}/${name}`);
    for (const name of ['config.json', 'config.json.bak-2', 'ha.json', 'ha-state.json', 'active-profile', 'registry/processes.json']) put(`.lark-channel/${name}`);
    const found: string[] = [];
    for (const spec of bridgeTrees(resolveAppPaths({ rootDir: join(root, '.lark-channel') }), root)) {
      const tree = new Tree(root, { ...spec, small: true });
      found.push(...Object.keys((await tree.changes()).entries).map((path) => join(spec.path, path)));
    }
    // Every one of them once: two trees must not both look after a file.
    expect(found.sort()).toEqual([...bot.map((name) => `${profile}/${name}`), '.lark-channel/config.json'].sort());
  });

  it('needs the same place on both machines', () => {
    expect(() => bridgeTrees(resolveAppPaths({ rootDir: '/elsewhere/.lark-channel' }), root)).toThrow(/家目录/);
  });

  it('reads the list of further directories', async () => {
    expect(await loadSyncList(root)).toEqual([]);
    put('ha-sync.json', JSON.stringify({ trees: [{ name: 'notes', path: 'notes', skip: ['tmp'], maxMb: 2, note: 'why' }, { name: 'bin', path: '.local/bin', only: ['/kbq'], vital: true }] }));
    expect(await loadSyncList(root)).toEqual([
      { name: 'own-notes', path: 'notes', skip: ['tmp'], max: 2 * 1024 * 1024 },
      { name: 'own-bin', path: '.local/bin', only: ['/kbq'], vital: true },
    ]);
  });

  it('refuses a list it does not fully understand: a pattern ignored could send a password', () => {
    const list = (tree: Record<string, unknown>) => () => parseSyncList({ trees: [{ name: 'a', path: 'a', ...tree }] });
    for (const wrong of [{ exclude: ['x'] }, { skip: 'x' }, { skip: [''] }, { only: [1] }, { path: '/etc' }, { path: '~/x' }, { path: '../x' }, { path: '' }, { name: 'A b' }, { maxMb: '5' }, { maxMb: 0 }, { vital: 'yes' }]) {
      expect(list(wrong), JSON.stringify(wrong)).toThrow(/ha-sync\.json/);
    }
    expect(() => parseSyncList({})).toThrow();
    expect(() => parseSyncList({ trees: [{ name: 'a', path: 'a' }, { name: 'a', path: 'b' }] })).toThrow(/unique/);
  });
});

describe('SyncMark', () => {
  it('remembers how far the copy goes, and that it was complete once', async () => {
    const path = join(root, 'mark.json');
    const mark = new SyncMark(path);
    expect([mark.at, mark.ready]).toEqual([undefined, false]);
    await mark.set(5, false);
    expect(mark.ready).toBe(false);
    await mark.set(6, true);
    await mark.set(7, false);
    const again = new SyncMark(path);
    expect([again.at, again.ready]).toEqual([7, true]);
  });
});

describe('sweepDated', () => {
  it('drops days that are two weeks old, and older ones first when it gets too much', async () => {
    const now = new Date(2026, 11, 27, 12);
    for (const day of ['2026-12-01', '2026-12-13', '2026-12-20', '2026-12-26', '2026-12-27']) put(`trash/${day}/10-00-00-1/a/b`, 'x'.repeat(100));
    put('trash/readme');
    expect(await sweepDated(join(root, 'trash'), now)).toEqual(['2026-12-01']);
    expect(await sweepDated(join(root, 'trash'), now, 250)).toEqual(['2026-12-13', '2026-12-20']);
    // Today's stays, whatever its size.
    expect(await sweepDated(join(root, 'trash'), now, 10)).toEqual(['2026-12-26']);
    expect(readdirSync(join(root, 'trash')).sort()).toEqual(['2026-12-27', 'readme']);
    expect(await sweepDated(join(root, 'none'), now)).toEqual([]);
  });
});

describe('FileSync', () => {
  /** Both halves, the standby's answering where the tunnel would show it. */
  async function pair() {
    const duty = { main: true, m4: false };
    const half = (home: 'A' | 'B', opts: Partial<Parameters<typeof FileSync.create>[0]>) =>
      FileSync.create({ appPaths: resolveAppPaths({ rootDir: join(root, home, '.lark-channel') }), home: join(root, home), mayReceive: () => true, ...opts });
    put('A/.lark-channel/ha-sync.json', JSON.stringify({ trees: [{ name: 'work', path: 'work' }] }));
    const primary = await half('A', { peer: { ssh: 'user@nowhere', identity: '/none' }, mayReceive: () => !duty.main });
    const standby = await half('B', { mayReceive: () => !duty.m4 });
    const rootA = join(root, 'A/.lark-channel');
    const servers = [await servePeer(haPeerSocketPath(rootA), standby.routes, standby.intakes), await servePeer(haPeerSocketPath(rootA, 'ha-bulk'), standby.routes, standby.intakes)];
    const stop = async () => {
      await primary.stop();
      await standby.stop();
      for (const server of servers) await server.close();
    };
    return { duty, primary, standby, stop };
  }
  const profile = '.lark-channel/profiles/claude';

  it('tells both machines how far the copy goes', async () => {
    const { primary, standby, stop } = await pair();
    put(`A/${profile}/sessions.json`, '{"a":1}');
    put('A/work/file');
    expect(standby.mark.ready).toBe(false);
    await primary.engine!.round();
    expect(get(`B/${profile}/sessions.json`)).toBe('{"a":1}');
    expect(get('B/work/file')).toBe('A/work/file');
    await primary.stop();
    // A mark is due right after a restart; by the second round the files are known to be there too.
    const again = await FileSync.create({ appPaths: resolveAppPaths({ rootDir: join(root, 'A/.lark-channel') }), home: join(root, 'A'), peer: { ssh: 'x', identity: 'y' }, mayReceive: () => false });
    expect(again.engine!.completeAt()).toBe(standby.mark.at);
    await again.engine!.round();
    expect(standby.mark.at).toBe(again.mark.at);
    expect(standby.copy.completeAt()).toBe(standby.mark.at);
    expect(standby.status()).toEqual({ completeAt: standby.mark.at, ready: standby.mark.ready, old: standby.mark.old });
    await again.stop();
    await stop();
  });

  it('lets the bridge\'s own files on the primary be changed only while it is not on duty', async () => {
    const { duty, primary, standby, stop } = await pair();
    put(`A/${profile}/sessions.json`, '{"a":1}');
    put(`A/${profile}/media/a.png`);
    put('A/work/file', 'v1');
    await primary.engine!.round();
    put(`B/${profile}/sessions.json`, '{"b":2}');
    put(`B/${profile}/media/b.png`);
    put('B/work/file', 'edited on the standby');
    await primary.engine!.round();
    expect(get(`A/${profile}/sessions.json`)).toBe('{"a":1}');
    // The standby is not on duty: its copy follows.
    expect(get(`B/${profile}/sessions.json`)).toBe('{"a":1}');
    expect(get('A/work/file')).toBe('edited on the standby');
    expect(existsSync(join(root, `A/${profile}/media/b.png`))).toBe(true);

    Object.assign(duty, { main: false, m4: true });
    put(`B/${profile}/sessions.json`, '{"b":3}');
    await primary.copy.fetch();
    expect(get(`A/${profile}/sessions.json`)).toBe('{"b":3}');
    expect(await standby.copy.fetch()).toBeUndefined();
    await stop();
  });
});
