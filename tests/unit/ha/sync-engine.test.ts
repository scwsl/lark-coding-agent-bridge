import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Transform, type Readable } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { servePeer } from '../../../src/ha/peer-link';
import { SyncEngine, type SyncDeps, type SyncTree } from '../../../src/ha/sync/engine';
import { remoteSide, sideRoutes } from '../../../src/ha/sync/remote';
import { LocalSide, type SyncSide } from '../../../src/ha/sync/side';

const TREES: SyncTree[] = [
  { name: 'state', path: 'state', state: 0 },
  { name: 'notes', path: 'notes' },
];

let root: string;
const closing: Array<() => unknown> = [];
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'ha-sync-'))));
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  rmSync(root, { recursive: true, force: true });
});

/** Two homes, connected the way the two machines are: by HTTP over a socket. */
async function setup(over: Partial<SyncDeps> = {}) {
  const duty = { here: true, there: false };
  const local = new LocalSide(join(root, 'A'), (path) => !(path?.startsWith('state/') && duty.here));
  const far = new LocalSide(join(root, 'B'), () => !duty.there);
  const { routes, intakes } = sideRoutes(far);
  const socket = join(root, 's');
  const server = await servePeer(socket, routes, intakes);
  const marks: Array<[number, boolean, number]> = [];
  const logged: string[] = [];
  const make = (more: Partial<SyncDeps> = {}) =>
    new SyncEngine({
      here: local,
      there: remoteSide(socket),
      trees: TREES,
      dir: join(root, 'journal'),
      onDuty: () => duty.here,
      mark: async (at, ready, old) => void marks.push([at, ready, old]),
      log: (_level, event) => logged.push(event),
      intervals: { markMs: 0 },
      ...over,
      ...more,
    });
  closing.push(() => (local.close(), far.close(), server.close()));
  return { engine: make(), make, duty, marks, logged, socket };
}

let clock = Date.now() - 3_600_000;
const abs = (side: 'A' | 'B', path: string) => join(root, side, path);
/** Every write is a second after the one before. */
function put(side: 'A' | 'B', path: string, text: string, at = (clock += 1_000)) {
  mkdirSync(join(abs(side, path), '..'), { recursive: true });
  writeFileSync(abs(side, path), text);
  utimesSync(abs(side, path), new Date(at), new Date(at));
}
const add = (side: 'A' | 'B', path: string, text: string) => put(side, path, get(side, path) + text);
const get = (side: 'A' | 'B', path: string) => readFileSync(abs(side, path), 'utf8');
const has = (side: 'A' | 'B', path: string) => existsSync(abs(side, path));
const drop = (side: 'A' | 'B', path: string) => rmSync(abs(side, path));
/** Everything below a directory, without the times that date it. */
const kept = (side: 'A' | 'B', dir: 'trash' | 'conflicts') => {
  const base = abs(side, `.lark-channel/ha-${dir}`);
  if (!existsSync(base)) return [];
  return (readdirSync(base, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile())
    .map((f) => join(f.parentPath, f.name).slice(base.length + 1).split('/').slice(2).join('/'));
};
const json = (value: unknown) => JSON.stringify(value);
/** How often this process has the file open: one never closed ends the process when it is collected. */
const openFiles = async (path: string) => {
  const { stdout } = await promisify(execFile)('lsof', ['-p', String(process.pid), '-Fn']).catch((err: { stdout: string }) => err);
  return stdout.split('\n').filter((line) => line.endsWith(path)).length;
};

describe('files that either machine may change', () => {
  it('leaves files over the limit of a tree where they are, and does not wait for them', async () => {
    const { engine, make } = await setup();
    put('A', 'notes/small', '1');
    put('A', 'notes/big', 'x'.repeat(2_000));
    put('B', 'notes/big-too', 'y'.repeat(2_000));
    const limited = make({ trees: [{ name: 'notes', path: 'notes', max: 1_000 }] });
    expect(await limited.round()).toBe(true);
    expect([has('B', 'notes/small'), has('B', 'notes/big'), has('A', 'notes/big-too')]).toEqual([true, false, false]);
    expect(limited.status()).toMatchObject({ outstanding: 0, tooBig: 2, stuck: [] });
    // Grown over it since: what the other machine has stays as it was.
    put('A', 'notes/small', 'z'.repeat(1_500));
    await limited.round();
    expect(get('B', 'notes/small')).toBe('1');
    await limited.stop();
    await engine.round();
    expect(get('A', 'notes/big-too')).toHaveLength(2_000);
  });

  it('says separately what it has from the other machine: that alone decides whether this one can take over', async () => {
    const { engine, duty } = await setup();
    put('B', 'notes/theirs', '1');
    duty.there = true;
    put('A', 'notes/ours', '1');
    expect(await engine.round()).toBe(false);
    const { fetchedAt, filesAt, outstanding } = engine.status();
    expect(get('A', 'notes/theirs')).toBe('1');
    expect(fetchedAt).toBeGreaterThan(Date.now() - 5_000);
    expect(filesAt).toBeUndefined();
    expect(outstanding).toBe(1);
  });

  it('closes the file it was reading when the other side gives up in the middle', async () => {
    const { engine } = await setup();
    put('A', 'notes/long', 'x'.repeat(3_000_000));
    const source = new LocalSide(join(root, 'A'));
    const stream = await source.give([{ path: 'notes/long' }]);
    let opened = 0;
    for await (const _ of stream) if (++opened === 1) break;
    expect(stream.destroyed).toBe(true);
    expect(await openFiles(abs('A', 'notes/long'))).toBe(0);
    source.close();
    await engine.round();
    expect(await openFiles(abs('A', 'notes/long'))).toBe(0);
  });

  it('copies new, changed and deleted ones in both directions, content, time and permissions', async () => {
    const { engine } = await setup();
    put('A', 'notes/a.md', 'from A');
    chmodSync(abs('A', 'notes/a.md'), 0o755);
    put('B', 'notes/deep/b.md', 'from B');
    symlinkSync('/somewhere/else', abs('A', 'notes/link'));
    expect(await engine.round()).toBe(true);
    expect(get('B', 'notes/a.md')).toBe('from A');
    expect(statSync(abs('B', 'notes/a.md')).mode & 0o777).toBe(0o755);
    expect(Math.round(statSync(abs('B', 'notes/a.md')).mtimeMs)).toBe(Math.round(statSync(abs('A', 'notes/a.md')).mtimeMs));
    expect(get('A', 'notes/deep/b.md')).toBe('from B');
    expect(readdirSync(abs('B', 'notes'))).toContain('link');

    put('B', 'notes/a.md', 'edited on B');
    drop('A', 'notes/deep/b.md');
    await engine.round();
    expect(get('A', 'notes/a.md')).toBe('edited on B');
    expect(has('B', 'notes/deep/b.md')).toBe(false);
    expect(kept('B', 'trash')).toEqual(['notes/deep/b.md']);
  });

  it('knows after a restart what was deleted while it was away', async () => {
    const { engine, make } = await setup();
    put('A', 'notes/a', '1');
    put('A', 'notes/b', '2');
    await engine.round();
    await engine.stop();
    drop('B', 'notes/a');
    const again = make();
    await again.round();
    expect(has('A', 'notes/a')).toBe(false);
    expect(get('A', 'notes/b')).toBe('2');
  });

  it('keeps the newer version when both were changed, sets the other one aside and reports it', async () => {
    const { engine } = await setup();
    put('A', 'notes/plan.md', 'v1');
    await engine.round();
    put('A', 'notes/plan.md', 'A was here');
    put('B', 'notes/plan.md', 'B was here later');
    await engine.round();
    expect([get('A', 'notes/plan.md'), get('B', 'notes/plan.md')]).toEqual(['B was here later', 'B was here later']);
    expect(kept('A', 'conflicts')).toEqual(['notes/plan.md']);
    expect(engine.takeConflicts()).toEqual(['~/notes/plan.md']);
    expect(engine.takeConflicts()).toEqual([]);
  });

  it('takes the word of the primary for a file that never was the same, however old', async () => {
    const { engine } = await setup();
    put('A', 'notes/settings', 'the real one');
    put('B', 'notes/settings', 'made up on the new machine');
    await engine.round();
    expect(get('B', 'notes/settings')).toBe('the real one');
    expect(kept('A', 'conflicts')).toEqual(['notes/settings']);
    expect(engine.takeConflicts()).toEqual([]);
  });

  it('only makes the times agree when the content is the same', async () => {
    const { engine, make } = await setup();
    put('A', 'notes/x', 'same');
    put('B', 'notes/x', 'same');
    await engine.round();
    expect(statSync(abs('A', 'notes/x')).mtimeMs).toBe(statSync(abs('B', 'notes/x')).mtimeMs);
    expect(kept('A', 'conflicts')).toEqual([]);
    expect(await make().round()).toBe(true);
  });

  it('joins the lines both added to an index', async () => {
    const { engine } = await setup();
    put('A', 'notes/MEMORY.md', '- one\n');
    await engine.round();
    add('A', 'notes/MEMORY.md', '- two, from A\n');
    add('B', 'notes/MEMORY.md', '- three, from B\n');
    await engine.round();
    await engine.round();
    for (const side of ['A', 'B'] as const) expect(get(side, 'notes/MEMORY.md').split('\n').sort()).toEqual(['', '- one', '- three, from B', '- two, from A']);
    expect(engine.takeConflicts()).toEqual([]);
  });

  it('sends only what was added to a conversation', async () => {
    const { make, socket } = await setup();
    const sent: number[] = [];
    const real = remoteSide(socket);
    const measured: SyncSide = {
      ...real,
      take: (stream, together) => {
        let bytes = 0;
        const meter = new Transform({
          transform(chunk: Buffer, _enc, done) {
            bytes += chunk.length;
            done(null, chunk);
          },
        });
        return real.take(stream.pipe(meter), together).finally(() => sent.push(bytes));
      },
    };
    const engine = make({ there: measured, trees: TREES.slice(1) });
    put('A', 'notes/s.jsonl', 'x'.repeat(100_000));
    await engine.round();
    add('A', 'notes/s.jsonl', '{"new":"line"}\n');
    await engine.round();
    expect(get('B', 'notes/s.jsonl')).toBe(get('A', 'notes/s.jsonl'));
    expect(sent[0]).toBeGreaterThan(100_000);
    expect(sent[1]).toBeLessThan(500);
  });

  it('sends a conversation whole when it was rewritten rather than added to', async () => {
    const { engine } = await setup();
    put('A', 'notes/s.jsonl', 'a'.repeat(9_000));
    await engine.round();
    put('A', 'notes/s.jsonl', 'b'.repeat(12_000));
    await engine.round();
    await engine.round();
    expect(get('B', 'notes/s.jsonl')).toBe('b'.repeat(12_000));
  });

  it('lets the longer of two copies of a conversation win, and the later one when they went apart', async () => {
    const { engine } = await setup();
    put('A', 'notes/s.jsonl', 'common\n');
    put('A', 'notes/t.jsonl', 'common\n');
    await engine.round();
    add('A', 'notes/s.jsonl', '1\n');
    put('B', 'notes/s.jsonl', 'common\n1\n2\n');
    add('A', 'notes/t.jsonl', 'cut off here');
    add('B', 'notes/t.jsonl', 'went on there\n');
    await engine.round();
    expect([get('A', 'notes/s.jsonl'), get('B', 'notes/s.jsonl')]).toEqual(['common\n1\n2\n', 'common\n1\n2\n']);
    expect([get('A', 'notes/t.jsonl'), get('B', 'notes/t.jsonl')]).toEqual(['common\nwent on there\n', 'common\nwent on there\n']);
    // Kept, but nothing the owner has to look at.
    expect(kept('A', 'conflicts')).toEqual(['notes/t.jsonl']);
    expect(engine.takeConflicts()).toEqual([]);
  });

  describe('a conversation that went on separately on both', () => {
    /** Counts what goes over the line, either way. */
    const metered = (real: SyncSide) => {
      const count = { bytes: 0 };
      const through = (stream: Readable) =>
        stream.pipe(
          new Transform({
            transform(chunk: Buffer, _enc, done) {
              count.bytes += chunk.length;
              done(null, chunk);
            },
          }),
        );
      const side: SyncSide = { ...real, give: async (wanted) => through(await real.give(wanted)), take: (stream, together) => real.take(through(stream), together) };
      return { side, count };
    };

    it('costs no more than what is different, whichever wins', async () => {
      const { make, socket } = await setup();
      const { side, count } = metered(remoteSide(socket));
      const engine = make({ there: side, trees: TREES.slice(1) });
      const common = `${'x'.repeat(99)}\n`.repeat(10_000);
      put('A', 'notes/s.jsonl', common);
      put('A', 'notes/t.jsonl', common);
      await engine.round();
      add('A', 'notes/s.jsonl', 'only on A\nand cut o');
      add('B', 'notes/s.jsonl', 'went on there\n');
      add('B', 'notes/t.jsonl', 'only on B\nand more\n');
      add('A', 'notes/t.jsonl', 'went on here\n');
      count.bytes = 0;
      expect(await engine.round()).toBe(true);
      expect([get('A', 'notes/s.jsonl'), get('B', 'notes/s.jsonl')]).toEqual([`${common}went on there\n`, `${common}went on there\n`]);
      expect([get('A', 'notes/t.jsonl'), get('B', 'notes/t.jsonl')]).toEqual([`${common}went on here\n`, `${common}went on here\n`]);
      expect(count.bytes).toBeLessThan(4_000);
      expect(kept('A', 'conflicts').sort()).toEqual(['notes/s.jsonl', 'notes/t.jsonl']);
      const aside = readdirSync(abs('A', '.lark-channel/ha-conflicts'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
      expect(aside.map((f) => readFileSync(join(f.parentPath, f.name), 'utf8')).sort()).toEqual(['only on A\nand cut o', 'only on B\nand more\n']);
    });

    it('goes by who was on duty, not by the clock: woken up, this machine still wrote a line', async () => {
      const { engine, duty } = await setup();
      put('A', 'state/runs.json', '{}');
      put('A', 'notes/s.jsonl', 'common\n');
      await engine.round();
      Object.assign(duty, { here: false, there: true });
      add('B', 'notes/s.jsonl', 'all of the work\n');
      add('A', 'notes/s.jsonl', 'interrupted\n');
      await engine.round();
      expect([get('A', 'notes/s.jsonl'), get('B', 'notes/s.jsonl')]).toEqual(['common\nall of the work\n', 'common\nall of the work\n']);
    });

    it('is not put together from the wrong parts when it was rewritten on one of them', async () => {
      const { engine } = await setup();
      put('A', 'notes/s.jsonl', 'a'.repeat(9_000));
      await engine.round();
      add('A', 'notes/s.jsonl', 'more');
      put('B', 'notes/s.jsonl', 'b'.repeat(9_500));
      for (let i = 0; i < 3; i++) await engine.round();
      expect([get('A', 'notes/s.jsonl'), get('B', 'notes/s.jsonl')]).toEqual(['b'.repeat(9_500), 'b'.repeat(9_500)]);
      expect(kept('A', 'conflicts')).toEqual(['notes/s.jsonl']);
    });
  });

  it.each([['on this machine', 'B', 'A'], ['on the other one', 'A', 'B']] as const)('sets a large log %s aside without having all of it in memory', async (_, wins, loses) => {
    const { engine, duty } = await setup();
    put('A', 'notes/audit.jsonl', 'v1\n');
    await engine.round();
    const lost = `${loses.repeat(99)}\n`.repeat(60_000);
    put(loses, 'notes/audit.jsonl', lost);
    put(wins, 'notes/audit.jsonl', `${wins} was here later\n`);
    if (wins === 'B') duty.here = false;
    const concat = vi.spyOn(Buffer, 'concat');
    await engine.round();
    const largest = Math.max(0, ...concat.mock.results.map(({ value }) => (value as Buffer).length));
    concat.mockRestore();
    expect([get('A', 'notes/audit.jsonl'), get('B', 'notes/audit.jsonl')]).toEqual(Array(2).fill(`${wins} was here later\n`));
    expect(largest).toBeLessThan(1_000_000);
    const aside = readdirSync(abs('A', '.lark-channel/ha-conflicts'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(aside[0]!.parentPath, aside[0]!.name), 'utf8') === lost).toBe(true);
  });

  it('never replaces or removes what was written after it had looked', async () => {
    const { make, socket } = await setup();
    const real = remoteSide(socket);
    /** What happens right before a side changes something. */
    let before = { A: () => {}, B: () => {} };
    const local = new LocalSide(join(root, 'A'));
    closing.push(() => local.close());
    const nosy = (side: SyncSide, name: 'A' | 'B'): SyncSide => ({
      look: (questions) => side.look(questions),
      give: (wanted) => side.give(wanted),
      hash: (path, bytes) => side.hash(path, bytes),
      touch: (path, entry) => side.touch(path, entry),
      take: async (stream, together) => (before[name](), side.take(stream, together)),
      discard: async (paths, seen) => (before[name](), side.discard(paths, seen)),
    });
    const engine = make({ here: nosy(local, 'A'), there: nosy(real, 'B'), trees: TREES.slice(1) });
    for (const path of ['whole.md', 'talk.jsonl', 'gone.md']) put('A', `notes/${path}`, 'v1\n');
    await engine.round();
    for (const [mine, other] of [['A', 'B'], ['B', 'A']] as const) {
      put(other, 'notes/whole.md', `from ${other}\n`);
      add(other, 'notes/talk.jsonl', `from ${other}\n`);
      drop(other, 'notes/gone.md');
      const none = () => {};
      before = { A: none, B: none, [mine]: () => {
        before = { A: none, B: none };
        for (const path of ['whole.md', 'talk.jsonl', 'gone.md']) add(mine, `notes/${path}`, `written on ${mine}\n`);
      } };
      await engine.round();
      for (const path of ['whole.md', 'talk.jsonl', 'gone.md']) expect(get(mine, `notes/${path}`), `${path} on ${mine}`).toContain(`written on ${mine}`);
      for (let i = 0; i < 3; i++) await engine.round();
      for (const path of ['whole.md', 'talk.jsonl', 'gone.md']) expect(get('A', `notes/${path}`)).toBe(get('B', `notes/${path}`));
    }
  });

  it('gives the files back to a machine that lost them all, instead of deleting them here too', async () => {
    const { engine, logged } = await setup();
    for (let i = 0; i < 5; i++) put('A', `notes/${i}`, `${i}`);
    await engine.round();
    rmSync(abs('B', 'notes'), { recursive: true });
    await engine.round();
    expect(readdirSync(abs('A', 'notes'))).toHaveLength(5);
    expect(readdirSync(abs('B', 'notes'))).toHaveLength(5);
    expect(logged).toContain('files-lost');
  });

  it('does not follow when a good part of the files is gone at once', async () => {
    const { engine } = await setup();
    for (let i = 0; i < 60; i++) put('A', `notes/${i}`, `${i}`);
    await engine.round();
    for (let i = 0; i < 30; i++) drop('B', `notes/${i}`);
    await engine.round();
    expect(readdirSync(abs('A', 'notes'))).toHaveLength(60);
    expect(readdirSync(abs('B', 'notes'))).toHaveLength(60);
  });

  it('leaves the other machine alone while it is on duty, and catches up afterwards', async () => {
    const { engine, duty } = await setup();
    put('A', 'notes/a', '1');
    await engine.round();
    Object.assign(duty, { here: false, there: true });
    put('A', 'notes/a', 'changed here meanwhile');
    put('B', 'notes/b', 'written there');
    expect(await engine.round()).toBe(false);
    expect(get('B', 'notes/a')).toBe('1');
    expect(get('A', 'notes/b')).toBe('written there');
    Object.assign(duty, { here: true, there: false });
    expect(await engine.round()).toBe(true);
    expect(get('B', 'notes/a')).toBe('changed here meanwhile');
  });

  it('is not held up by a file it cannot read', async () => {
    const { engine } = await setup();
    put('A', 'notes/secret', 'x');
    chmodSync(abs('A', 'notes/secret'), 0o000);
    put('A', 'notes/other', 'y');
    for (let i = 0; i < 3; i++) expect(await engine.round()).toBe(false);
    expect(get('B', 'notes/other')).toBe('y');
    expect(await engine.round()).toBe(true);
    expect(engine.status().stuck).toEqual(['notes/secret']);
    chmodSync(abs('A', 'notes/secret'), 0o600);
    await engine.round();
    expect(get('B', 'notes/secret')).toBe('x');
    expect(engine.status().stuck).toEqual([]);
  });

  it('leaves alone what is below a directory one side may not read, and nothing else', async () => {
    const { engine, make } = await setup();
    put('A', 'notes/closed/a', '1');
    put('A', 'notes/open', '1');
    expect(await engine.round()).toBe(true);
    chmodSync(abs('B', 'notes/closed'), 0o000);
    try {
      put('A', 'notes/closed/a', '22');
      put('A', 'notes/open', '22');
      // Started anew it knows nothing of what was there but the journal, and that must not look like a deletion.
      for (const each of [engine, make(), make()]) {
        expect(await each.round()).toBe(true);
        expect(get('A', 'notes/closed/a')).toBe('22');
      }
      expect(get('B', 'notes/open')).toBe('22');
      expect(engine.status().unread).toEqual(['notes/closed']);
    } finally {
      chmodSync(abs('B', 'notes/closed'), 0o700);
    }
    expect(await engine.round()).toBe(true);
    expect(get('B', 'notes/closed/a')).toBe('22');
    expect(engine.status().unread).toBeUndefined();
  });

  it('is not held up by files it cannot take away, compare or date', async () => {
    const { engine } = await setup();
    for (const name of ['one', 'two', 'three']) put('A', `notes/fixed/${name}`, name);
    put('A', 'notes/both', 'x');
    await engine.round();
    // Nothing can be removed from a directory that is read-only.
    chmodSync(abs('B', 'notes/fixed'), 0o500);
    for (const name of ['one', 'two', 'three']) drop('A', `notes/fixed/${name}`);
    put('A', 'notes/both', 'a');
    put('B', 'notes/both', 'b');
    chmodSync(abs('B', 'notes/both'), 0o000);
    put('A', 'notes/other', 'y');
    try {
      for (let i = 0; i < 3; i++) expect(await engine.round()).toBe(false);
      expect(get('B', 'notes/other')).toBe('y');
      expect(await engine.round()).toBe(true);
      expect(engine.status().stuck.sort()).toEqual(['notes/both', 'notes/fixed/one', 'notes/fixed/three', 'notes/fixed/two']);
    } finally {
      chmodSync(abs('B', 'notes/fixed'), 0o700);
      chmodSync(abs('B', 'notes/both'), 0o600);
    }
  });

  it('leaves whole files behind when the connection breaks, and finishes the next time', async () => {
    const { make, socket } = await setup();
    let cut = true;
    const real = remoteSide(socket);
    const flaky: SyncSide = {
      ...real,
      take: (stream: Readable, together) => {
        if (!cut) return real.take(stream, together);
        let seen = 0;
        const breaking = new Transform({
          transform(chunk: Buffer, _enc, done) {
            seen += chunk.length;
            if (seen > 300_000) done(new Error('line cut'));
            else done(null, chunk);
          },
        });
        stream.on('error', () => {});
        return real.take(stream.pipe(breaking), together);
      },
    };
    const engine = make({ there: flaky });
    for (let i = 0; i < 6; i++) put('A', `notes/${i}`, `${i}`.repeat(100_000));
    await expect(engine.round()).rejects.toThrow(/line cut|hang up|aborted|ECONNRESET/);
    const arrived = existsSync(abs('B', 'notes')) ? readdirSync(abs('B', 'notes')) : [];
    expect(arrived.length).toBeLessThan(6);
    for (const name of arrived.filter((n) => !n.startsWith('.'))) expect(get('B', `notes/${name}`)).toHaveLength(100_000);
    cut = false;
    expect(await engine.round()).toBe(true);
    await expect.poll(() => readdirSync(abs('B', 'notes')).sort()).toEqual(['0', '1', '2', '3', '4', '5']);
  });

  it('sends what is old or big later, a batch at a time', async () => {
    const { engine } = await setup();
    put('A', 'notes/old', 'from last month', Date.now() - 30 * 86_400_000);
    put('A', 'notes/new', 'from today');
    expect(await engine.round()).toBe(true);
    expect(get('B', 'notes/new')).toBe('from today');
    await expect.poll(() => has('B', 'notes/old')).toBe(true);
  });

  it('starts with the scripts and notes among what is old, not with what was written last', async () => {
    const { make, marks } = await setup();
    const sent: string[] = [];
    const here = new LocalSide(join(root, 'A'), () => true);
    closing.push(() => here.close());
    const give = here.give.bind(here);
    here.give = (wanted) => (sent.push(...wanted.map(({ path }) => path)), give(wanted));
    const engine = make({ here });
    const days = (n: number) => Date.now() - n * 86_400_000;
    put('A', 'notes/picture.png', 'p', days(3));
    put('A', 'notes/export.json', 'x'.repeat(70_000), days(4));
    put('A', 'notes/talk.jsonl', '{}\n', days(5));
    put('A', 'notes/tool.py', 'print()', days(60));
    put('A', 'notes/note.md', '#', days(90));
    expect(await engine.round()).toBe(true);
    expect(engine.status()).toMatchObject({ outstanding: 5, old: expect.any(Number), oldBytes: expect.any(Number) });
    await expect.poll(() => engine.status()).toMatchObject({ outstanding: 0, old: 0, oldBytes: 0 });
    expect(sent.map((path) => path.slice(6))).toEqual(['tool.py', 'note.md', 'picture.png', 'export.json', 'talk.jsonl']);
    // The other machine is told how many are still to come.
    await engine.round();
    expect(marks.at(-1)).toEqual([expect.any(Number), true, 0]);
  });

  it('does not wait with what the other machine cannot work without, however old', async () => {
    const { engine } = await setup({ trees: [{ name: 'notes', path: 'notes', vital: true }] });
    put('A', 'notes/hook', 'from last year', Date.now() - 400 * 86_400_000);
    expect(await engine.round()).toBe(true);
    expect(get('B', 'notes/hook')).toBe('from last year');
  });

  it('sends that first, whatever else has changed since', async () => {
    const sent: string[] = [];
    const { make } = await setup();
    const here = new LocalSide(join(root, 'A'), () => true);
    closing.push(() => here.close());
    const give = here.give.bind(here);
    here.give = (wanted) => (sent.push(...wanted.map(({ path }) => path)), give(wanted));
    const engine = make({ here, trees: [{ name: 'talks', path: 'talks' }, { name: 'notes', path: 'notes', vital: true }] });
    put('A', 'notes/hook', 'from last year', Date.now() - 400 * 86_400_000);
    put('A', 'talks/today', 'from today');
    expect(await engine.round()).toBe(true);
    expect(sent).toEqual(['notes/hook', 'talks/today']);
  });

  it('does not take for deleted what it copied while the answer was on its way', async () => {
    const { make, socket } = await setup();
    const real = remoteSide(socket);
    let hold: Promise<void> | undefined;
    const late: SyncSide = {
      ...real,
      look: async (questions) => {
        const answer = await real.look(questions);
        await hold;
        return answer;
      },
    };
    const engine = make({ there: late });
    put('A', 'notes/a', '1');
    await engine.round();
    // The other machine starts over and has to tell everything again; meanwhile a file goes there.
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    const again = make({ there: late });
    put('A', 'notes/b', 'new');
    const pass = again.round();
    await new Promise((resolve) => setTimeout(resolve, 200));
    // As a background copy does it, which does not wait for the look.
    const inside = again as unknown as { files: Array<{ here: Map<string, unknown>; there: Map<string, unknown> }>; settle(work: unknown, entry: unknown): void };
    await real.take(await new LocalSide(join(root, 'A'), () => true).give([{ path: 'notes/b' }]));
    inside.settle({ both: inside.files[0], path: 'b' }, [3, clock, statSync(abs('A', 'notes/b')).mode & 0o777]);
    release();
    hold = undefined;
    await pass;
    expect(get('A', 'notes/b')).toBe('new');
    expect(kept('A', 'trash')).toEqual([]);
    expect(await again.round()).toBe(true);
    expect([get('A', 'notes/b'), get('B', 'notes/b')]).toEqual(['new', 'new']);
  });

  describe('in a hurry', () => {
    it('brings what was asked for, and only that, without waiting for a big file on its way', async () => {
      const { make, socket } = await setup();
      const real = remoteSide(socket);
      const started: string[] = [];
      // The connection for files never gets anywhere with the big one.
      const slow: SyncSide = { ...real, take: async (stream) => (stream.on('error', () => {}).resume(), new Promise(() => {})) };
      const local = new LocalSide(join(root, 'A'), () => true);
      closing.push(() => local.close());
      const give = local.give.bind(local);
      local.give = (wanted) => (started.push(...wanted.map(({ path }) => path)), give(wanted));
      const engine = make({ here: local, thereForFiles: slow });
      put('A', 'notes/huge', 'x'.repeat(9 * 1024 * 1024));
      void engine.round().catch(() => {});
      await expect.poll(() => started).toContain('notes/huge');
      put('A', 'notes/talks/1.jsonl', '{"n":1}\n');
      put('A', 'notes/talks/1/agent.jsonl', '{}');
      put('A', 'notes/talks/2.jsonl', '{}');
      await engine.hurry('push', ['notes/talks/1.jsonl', 'notes/talks/1'], 5_000);
      expect(get('B', 'notes/talks/1.jsonl')).toBe('{"n":1}\n');
      expect(has('B', 'notes/talks/1/agent.jsonl')).toBe(true);
      expect(has('B', 'notes/talks/2.jsonl')).toBe(false);
      add('B', 'notes/talks/1.jsonl', '{"n":2}\n');
      put('B', 'notes/talks/3.jsonl', '{}');
      await engine.hurry('pull', ['notes/talks/1.jsonl', 'notes/talks/none.jsonl'], 5_000);
      expect(get('A', 'notes/talks/1.jsonl')).toBe('{"n":1}\n{"n":2}\n');
      expect(has('A', 'notes/talks/3.jsonl')).toBe(false);
    });

    it('does not wait for the old files of a directory, only for one asked for by name', async () => {
      const { engine } = await setup();
      const days = Date.now() / 1000 - 5 * 24 * 3600;
      for (const name of ['old', 'old-but-named', 'new']) put('A', `notes/${name}`, name);
      for (const name of ['old', 'old-but-named']) utimesSync(abs('A', `notes/${name}`), days, days);
      await engine.hurry('push', ['notes', 'notes/old-but-named'], 5_000);
      expect(['old', 'old-but-named', 'new'].filter((name) => has('B', `notes/${name}`))).toEqual(['old-but-named', 'new']);
    });

    it('says so when it could not be done in time', async () => {
      const { engine } = await setup();
      put('A', 'notes/secret', 'x');
      chmodSync(abs('A', 'notes/secret'), 0o000);
      put('A', 'notes/other', 'y');
      await expect(engine.hurry('push', ['notes'], 700)).rejects.toThrow('1 of');
      expect(get('B', 'notes/other')).toBe('y');
      await engine.hurry('push', ['notes/other', 'elsewhere/x'], 700);
    });
  });
});

describe('whatever happens', () => {
  it('ends with the same files on both, and loses no version that was not replaced on purpose', async () => {
    let seed = Number(process.env.SYNC_SEED ?? 1);
    const random = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    const { make, duty } = await setup();
    let engine = make();
    const names = ['a.md', 'b.md', 'dir/c.md', 'dir/d.jsonl', 'e.jsonl', 'dir/sub/f.txt'];
    /** The last text written to a file on either side, unless it was deleted or replaced on that side. */
    const written = { A: new Map<string, string>(), B: new Map<string, string>() };
    const everywhere = () => {
      const texts: string[] = [];
      for (const side of ['A', 'B'] as const) {
        for (const f of readdirSync(join(root, side), { recursive: true, withFileTypes: true })) if (f.isFile()) texts.push(readFileSync(join(f.parentPath, f.name), 'utf8'));
      }
      return texts;
    };
    mkdirSync(abs('A', 'notes'), { recursive: true });
    mkdirSync(abs('B', 'notes'), { recursive: true });
    for (let step = 0; step < 400; step++) {
      const side = random(2) === 0 ? 'A' : 'B';
      const path = `notes/${names[random(names.length)]}`;
      switch (random(8)) {
        case 0:
        case 1:
        case 2:
          put(side, path, `${step} written on ${side}\n`);
          written[side].set(path, get(side, path));
          break;
        case 3:
          if (has(side, path)) add(side, path, `${step} added on ${side}\n`);
          if (has(side, path)) written[side].set(path, get(side, path));
          break;
        case 4:
          if (has(side, path)) drop(side, path);
          written[side].delete(path);
          break;
        case 5:
          duty.there = !duty.there;
          break;
        case 6:
          await engine.round();
          break;
        case 7:
          await engine.stop();
          engine = make();
          break;
      }
      // What arrived from the other side replaced this version on purpose, if that side had seen it.
      for (const [s, other] of [['A', 'B'], ['B', 'A']] as const) {
        for (const [p, text] of written[s]) if (!has(s, p) || get(s, p) !== text) if (written[other].get(p) !== undefined || !has(other, p)) written[s].delete(p);
      }
      const all = everywhere();
      for (const s of ['A', 'B'] as const) for (const [p, text] of written[s]) expect(all.some((t) => t.includes(text)), `step ${step}: ${s}/${p}`).toBe(true);
    }
    duty.there = false;
    for (let i = 0; i < 4; i++) await engine.round();
    const list = (s: 'A' | 'B') =>
      readdirSync(abs(s, 'notes'), { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => `${f.name}: ${readFileSync(join(f.parentPath, f.name), 'utf8')}`)
        .sort();
    expect(list('B')).toEqual(list('A'));
    expect(await engine.round()).toBe(true);
  }, 30_000);
});

describe("the bridge's state", () => {
  it('goes from the machine on duty to the other one, whatever that one has', async () => {
    const { engine, marks } = await setup();
    put('A', 'state/runs.json', '{"r":1}');
    put('A', 'state/kickoffs/k1.json', '{}');
    put('B', 'state/unknown.json', 'left from something else');
    await engine.round();
    expect(get('B', 'state/runs.json')).toBe('{"r":1}');
    put('B', 'state/runs.json', '{"tampered":1}');
    drop('A', 'state/kickoffs/k1.json');
    await engine.round();
    expect(get('B', 'state/runs.json')).toBe('{"r":1}');
    expect(get('A', 'state/runs.json')).toBe('{"r":1}');
    expect(has('B', 'state/kickoffs/k1.json')).toBe(false);
    expect(has('B', 'state/unknown.json')).toBe(true);
    expect(has('A', 'state/unknown.json')).toBe(false);
    expect(engine.completeAt()).toBeGreaterThan(Date.now() - 5_000);
    expect(marks.at(-1)?.[1]).toBe(true);
  });

  it('comes back from the other machine after it was on duty', async () => {
    const { engine, duty } = await setup();
    put('A', 'state/sessions.json', '{}');
    put('A', 'state/kickoffs/k1.json', '{}');
    await engine.round();
    Object.assign(duty, { here: false, there: true });
    put('B', 'state/sessions.json', '{"s":{"updatedAt":5}}');
    put('B', 'state/new.json', '1');
    drop('B', 'state/kickoffs/k1.json');
    await engine.fetch();
    expect(get('A', 'state/sessions.json')).toBe('{"s":{"updatedAt":5}}');
    expect(get('A', 'state/new.json')).toBe('1');
    expect(has('A', 'state/kickoffs/k1.json')).toBe(false);
  });

  it('does not bring back what the other machine deleted after its files were merged with these', async () => {
    const { engine, make, duty } = await setup();
    const files = (jobs: object, sessions: object) => ({ 'state/jobs.json': json({ jobs }), 'state/sessions.json': json(sessions) });
    const write = (side: 'A' | 'B', what: Record<string, string>) => Object.entries(what).forEach(([path, text]) => put(side, path, text));
    write('A', files({}, {}));
    await engine.round();
    const later = Date.now() + 60_000;
    // The last moments here never got there.
    write('A', files({ mine: { createdAt: later } }, { mine: { updatedAt: later }, both: { updatedAt: later } }));
    Object.assign(duty, { here: false, there: true });
    write('B', files({ once: { createdAt: later } }, { theirs: { updatedAt: later }, both: { updatedAt: later + 1 } }));
    await engine.fetch();
    expect(Object.keys(JSON.parse(get('A', 'state/jobs.json')).jobs).sort()).toEqual(['mine', 'once']);
    // The one-time job has run there, the conversations were cleared. A restart in between makes no difference.
    write('B', files({}, {}));
    await engine.stop();
    await make().fetch();
    expect(JSON.parse(get('A', 'state/jobs.json'))).toEqual({ jobs: { mine: { createdAt: later } } });
    expect(JSON.parse(get('A', 'state/sessions.json'))).toEqual({ mine: { updatedAt: later } });
  });

  it('does not wait for files that cannot be copied, but for the machine itself it does', async () => {
    const { engine, make, duty, logged } = await setup();
    put('A', 'state/runs.json', '{}');
    await engine.round();
    Object.assign(duty, { here: false, there: true });
    put('B', 'state/runs.json', '{"r":1}');
    put('B', 'notes/secret', 'x');
    chmodSync(abs('B', 'notes/secret'), 0o000);
    put('B', 'notes/readable', 'y');
    await engine.fetch();
    expect(get('A', 'state/runs.json')).toBe('{"r":1}');
    expect(get('A', 'notes/readable')).toBe('y');
    expect(engine.status()).toMatchObject({ stuck: ['notes/secret'], fetchedAt: expect.any(Number) });
    // Not even a directory any more.
    rmSync(abs('B', 'notes'), { recursive: true });
    put('B', 'notes', 'a file');
    put('B', 'state/runs.json', '{"r":2}');
    await engine.fetch();
    expect(get('A', 'state/runs.json')).toBe('{"r":2}');
    expect(get('A', 'notes/readable')).toBe('y');
    expect(logged).toContain('files-left-behind');
    await expect(make({ there: remoteSide(join(root, 'nobody')) }).fetch()).rejects.toThrow(/ENOENT/);
  });

  it('does not wait for a big file over a slow line, least of all one that is on its way already', async () => {
    const { make, duty, logged, socket } = await setup();
    const real = remoteSide(socket);
    const started: string[] = [];
    const slow: SyncSide = {
      ...real,
      give: async (wanted) => {
        started.push(...wanted.map(({ path }) => path));
        if (!wanted.some(({ path }) => path.includes('huge'))) return real.give(wanted);
        // Never gets anywhere.
        return new PassThrough();
      },
    };
    const engine = make({ there: slow, intervals: { markMs: 0, changeOverMs: 300 } });
    put('A', 'state/runs.json', '{}');
    await engine.round();
    Object.assign(duty, { here: false, there: true });
    put('B', 'state/runs.json', '{"r":1}');
    put('B', 'notes/huge', 'x'.repeat(9 * 1024 * 1024));
    const pass = engine.round().catch((err: unknown) => String(err));
    await expect.poll(() => started).toContain('notes/huge');
    put('B', 'notes/talk.jsonl', '{"small":1}');
    const at = performance.now();
    await engine.fetch();
    expect(performance.now() - at).toBeLessThan(2_000);
    expect(await pass).toMatch(/interrupted/);
    expect(get('A', 'notes/talk.jsonl')).toBe('{"small":1}');
    expect(get('A', 'state/runs.json')).toBe('{"r":1}');
    expect(has('A', 'notes/huge')).toBe(false);
    expect(logged).toContain('files-left-behind');
  });

  it('takes the small ones first when changing over, and stops comparing a big one for it', async () => {
    const { make, duty, socket } = await setup();
    const real = remoteSide(socket);
    const started: string[] = [];
    const slow: SyncSide = {
      ...real,
      give: async (wanted) => {
        started.push(...wanted.map(({ path }) => path));
        return wanted.some(({ path }) => path.includes('huge')) ? new PassThrough() : real.give(wanted);
      },
    };
    const engine = make({
      there: slow,
      trees: [{ name: 'state', path: 'state', state: 0 }, { name: 'notes', path: 'notes', vital: true }, { name: 'talks', path: 'talks' }],
      intervals: { markMs: 0, changeOverMs: 1_500 },
    });
    put('A', 'state/runs.json', '{}');
    put('A', 'talks/small.md', '1');
    await engine.round();
    Object.assign(duty, { here: false, there: true });
    // Never the same: what loses is read first, to be set aside.
    put('B', 'notes/huge.bin', 'x'.repeat(5 * 1024 * 1024));
    put('A', 'notes/huge.bin', 'b');
    const pass = engine.round().catch((err: unknown) => String(err));
    await expect.poll(() => started).toContain('notes/huge.bin');
    put('B', 'talks/small.md', '22');
    await engine.fetch();
    expect(await pass).toMatch(/interrupted/);
    expect(get('A', 'talks/small.md')).toBe('22');
  });

  it('is never taken from a machine that has not had a copy yet', async () => {
    const { engine, duty, marks } = await setup();
    duty.here = false;
    put('A', 'state/sessions.json', '{"years":"of work"}');
    put('B', 'state/sessions.json', '{}');
    await engine.fetch();
    expect(get('A', 'state/sessions.json')).toBe('{"years":"of work"}');
    expect(engine.completeAt()).toBeUndefined();
    expect(marks).toEqual([]);
    duty.here = true;
    await engine.round();
    expect(get('B', 'state/sessions.json')).toBe('{"years":"of work"}');
  });

  it('keeps what only this machine knew when it was cut off, on top of what the other one did since', async () => {
    const { engine, duty } = await setup();
    const now = Date.now();
    put('A', 'state/intake.json', json({ connectedAt: 1, taken: { om_1: now - 9_000 } }));
    put('A', 'state/sessions.json', json({ kept: { sessionId: 'k', updatedAt: now - 90_000 }, reset: { sessionId: 'r', updatedAt: now - 90_000 } }));
    put('A', 'state/runs.json', json({}));
    await engine.round();
    // Cut off: a message, a conversation and a run that never got across.
    put('A', 'state/intake.json', json({ connectedAt: 2, taken: { om_1: now - 9_000, om_2: now + 1 }, open: { om_3: now + 2, om_4: now + 3 } }));
    put('A', 'state/sessions.json', json({ kept: { sessionId: 'k', updatedAt: now - 90_000 }, reset: { sessionId: 'r', updatedAt: now - 90_000 }, mine: { sessionId: 'm', updatedAt: now + 5_000 } }));
    put('A', 'state/runs.json', json({ run: {} }));
    Object.assign(duty, { here: false, there: true });
    put('B', 'state/intake.json', json({ connectedAt: 9, taken: { om_1: now - 9_000, om_3: now + 50 } }));
    put('B', 'state/sessions.json', json({ kept: { sessionId: 'k2', updatedAt: now + 60_000 }, theirs: { sessionId: 't', updatedAt: now + 60_000 } }));
    put('B', 'state/runs.json', json({ theirs: {} }));
    await engine.fetch();
    expect(JSON.parse(get('A', 'state/intake.json'))).toEqual({ connectedAt: 9, taken: { om_1: now - 9_000, om_2: now + 1, om_3: now + 50 }, open: { om_4: now + 3 } });
    expect(Object.fromEntries(Object.entries(JSON.parse(get('A', 'state/sessions.json')) as Record<string, { sessionId: string }>).map(([k, v]) => [k, v.sessionId]))).toEqual({
      kept: 'k2',
      theirs: 't',
      mine: 'm',
    });
    expect(JSON.parse(get('A', 'state/runs.json'))).toEqual({ theirs: {} });
    // Back on duty: what was joined goes there as well.
    Object.assign(duty, { here: true, there: false });
    await engine.round();
    expect(get('B', 'state/sessions.json')).toBe(get('A', 'state/sessions.json'));
  });

  it('is not sent while the other machine is on duty itself', async () => {
    const { engine, duty } = await setup();
    put('A', 'state/runs.json', '1');
    await engine.round();
    const at = engine.completeAt();
    duty.there = true;
    put('A', 'state/runs.json', '2');
    expect(await engine.round()).toBe(false);
    expect(get('B', 'state/runs.json')).toBe('1');
    expect(engine.completeAt()).toBe(at);
  });

  it('does not follow a machine that has lost all of it', async () => {
    const { engine, duty } = await setup();
    put('A', 'state/runs.json', '1');
    await engine.round();
    Object.assign(duty, { here: false, there: true });
    rmSync(abs('B', 'state'), { recursive: true });
    await expect(engine.fetch()).rejects.toThrow(/nothing left there/);
    expect(get('A', 'state/runs.json')).toBe('1');
  });
});
