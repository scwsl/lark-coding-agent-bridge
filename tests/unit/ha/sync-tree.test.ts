import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { matcher, Tree, type Changes } from '../../../src/ha/sync/tree';

let home: string;
const trees: Tree[] = [];
const put = (path: string, text = path) => {
  mkdirSync(join(home, path, '..'), { recursive: true });
  writeFileSync(join(home, path), text);
};
const tree = (spec: ConstructorParameters<typeof Tree>[1]) => {
  const made = new Tree(home, spec);
  trees.push(made);
  return made;
};
const paths = (changes: Changes) => Object.keys(changes.entries).sort();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ha-tree-'));
});
afterEach(() => {
  for (const made of trees.splice(0)) made.close();
  rmSync(home, { recursive: true, force: true });
});

describe('matcher', () => {
  it('matches a plain name at any depth, together with everything below it', () => {
    const { hits } = matcher(['node_modules', '*.log']);
    expect(hits('a/node_modules/x/y.js')).toBe(true);
    expect(hits('deep/down/run.log')).toBe(true);
    expect(hits('a/node_modules2/x')).toBe(false);
    expect(hits('catalog')).toBe(false);
  });

  it('matches a pattern with a slash from the root only', () => {
    const { hits, mayHitBelow } = matcher(['/tasks/*/out', 'skills/']);
    expect(hits('tasks/a/out/file')).toBe(true);
    expect(hits('x/tasks/a/out/file')).toBe(false);
    expect(hits('skills/a')).toBe(true);
    expect(mayHitBelow('tasks')).toBe(true);
    expect(mayHitBelow('tasks/a')).toBe(true);
    expect(mayHitBelow('other')).toBe(false);
  });
});

describe('Tree', () => {
  it('lists everything first, then only what changed, including what is gone', async () => {
    put('t/a');
    put('t/sub/b');
    const t = tree({ path: 't', small: true });
    const first = await t.changes();
    expect(first.full).toBe(true);
    expect(paths(first)).toEqual(['a', 'sub/b']);
    put('t/a', 'longer than before');
    rmSync(join(home, 't/sub/b'));
    const second = await t.changes(first.token);
    expect(second.full).toBe(false);
    expect(second.entries['a']?.[0]).toBe('longer than before'.length);
    expect(second.entries['sub/b']).toBeNull();
    expect(paths(await t.changes(second.token))).toEqual([]);
  });

  it('answers in full to a question that refers to another process', async () => {
    put('t/a');
    const t = tree({ path: 't', small: true });
    await t.changes();
    const answer = await t.changes('someone:12');
    expect(answer.full).toBe(true);
    expect(paths(answer)).toEqual(['a']);
  });

  it('notices changes through file-system events, without going through everything again', async () => {
    put('t/a');
    put('t/dir/one');
    put('t/dir/two');
    const t = tree({ path: 't' });
    let { token } = await t.changes();
    // The watch starts a little after the first look.
    await new Promise((resolve) => setTimeout(resolve, 300));
    ({ token } = await t.changes(token));
    put('t/new/deep/file');
    rmSync(join(home, 't/dir'), { recursive: true });
    const seen: Changes['entries'] = {};
    await expect
      .poll(async () => {
        const changes = await t.changes(token);
        token = changes.token;
        Object.assign(seen, changes.entries);
        return Object.keys(seen).sort();
      }, { timeout: 5_000 })
      .toEqual(['dir/one', 'dir/two', 'new/deep/file']);
    expect(seen['dir/one']).toBeNull();
    expect(seen['new/deep/file']).not.toBeNull();
  });

  it('leaves out what is excluded, and files that belong to one machine', async () => {
    for (const path of ['keep', 'x.sock', 'jobs.json.lock', '.a.tmp-1-2-3', '.b.ha-tmp-12', 'node_modules/y', 'c.123.tmp']) put(`t/${path}`);
    expect(paths(await tree({ path: 't', small: true, skip: ['node_modules'] }).changes())).toEqual(['keep']);
    put('t/sub/config.json');
    expect(paths(await tree({ path: 't', small: true, only: ['/sub/config.json'] }).changes())).toEqual(['sub/config.json']);
  });

  it('reports a link by its target instead of following it', async () => {
    put('elsewhere/file');
    mkdirSync(join(home, 't'));
    symlinkSync(join(home, 'elsewhere'), join(home, 't/link'));
    const { entries } = await tree({ path: 't', small: true }).changes();
    expect(entries).toEqual({ link: [-1, 0, join(home, 'elsewhere')] });
  });

  it('treats a directory that does not exist as empty, but refuses to guess when it cannot be read', async () => {
    expect(paths(await tree({ path: 'none', small: true }).changes())).toEqual([]);
    put('file');
    await expect(tree({ path: 'file', small: true }).changes()).rejects.toThrow(/ENOTDIR/);
  });

  it('goes on without a directory below that it may not read, and names it instead of calling its files gone', async () => {
    put('t/a');
    put('t/closed/deep/b');
    const t = tree({ path: 't', small: true });
    const { token } = await t.changes();
    chmodSync(join(home, 't/closed'), 0o000);
    try {
      put('t/new');
      expect(await t.changes(token)).toMatchObject({ entries: { new: expect.anything() }, unread: ['closed'] });
      // Asked by someone who has seen nothing yet: what was there before still counts.
      expect(paths(await t.changes())).toEqual(['a', 'closed/deep/b', 'new']);
      expect(await tree({ path: 't', small: true }).changes()).toMatchObject({ unread: ['closed'] });
    } finally {
      chmodSync(join(home, 't/closed'), 0o700);
    }
    rmSync(join(home, 't/closed/deep/b'));
    const after = await t.changes(token);
    expect(after.unread).toBeUndefined();
    expect(after.entries['closed/deep/b']).toBeNull();
  });

  it('reads back the time it was told to set, whatever the fraction', async () => {
    put('t/a');
    const t = tree({ path: 't', small: true });
    for (let i = 0; i < 200; i++) {
      const at = 1_798_000_000_000 + Math.floor(Math.random() * 10_000_000);
      utimesSync(join(home, 't/a'), new Date(at), new Date(at));
      expect((await t.changes()).entries['a']?.[1]).toBe(at);
    }
  });

  it('survives a file renamed only in case', async () => {
    put('t/Notes.md');
    const t = tree({ path: 't', small: true });
    const { token } = await t.changes();
    renameSync(join(home, 't/Notes.md'), join(home, 't/notes.md'));
    const { entries } = await t.changes(token);
    expect(entries['Notes.md']).toBeNull();
    expect(entries['notes.md']).not.toBeNull();
  });
});
