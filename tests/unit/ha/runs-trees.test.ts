import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { branchesOf, checkedOut, subjectOf } from '../../../src/ha/runs/trees';

describe('checked out', () => {
  let dir: string;
  beforeEach(() => void (dir = realpathSync(mkdtempSync(join(tmpdir(), 'trees-')))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('worktrees that are still there, and not the branches everybody starts from', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
    git('init', '-q', '-b', 'dev');
    git('commit', '-q', '--allow-empty', '-m', 'x');
    for (const [name, branch] of [['one', 'bugfix/ABC-1-x'], ['gone', 'bugfix/ABC-2-y']] as const) git('worktree', 'add', '-q', '-b', branch, join(dir, name));
    git('worktree', 'add', '-q', '--detach', join(dir, 'loose'));
    rmSync(join(dir, 'gone'), { recursive: true });
    expect(await checkedOut([repo, join(dir, 'nowhere')])).toEqual(['bugfix/ABC-1-x']);
    git('checkout', '-q', '-b', 'feature/ABC-3-z');
    expect(await checkedOut([repo])).toEqual(['bugfix/ABC-1-x', 'feature/ABC-3-z']);
  });
});

describe('what a message is about', () => {
  const branches = ['bugfix/ABC-1-x', 'bugfix/ABC-1-x-2', 'feature/ABC-12-y'];
  it.each<[string, string, string[]]>([
    ['a branch in full, before the issue in the first line', '看护 ABC-12\n分支 bugfix/ABC-1-x-2 里做', ['bugfix/ABC-1-x-2']],
    ['an issue, also inside a link', '【看护】https://x/browse/ABC-1', ['ABC-1']],
    ['the first line before the rest', 'ABC-9 开工\n背景：ABC-1', ['ABC-9']],
    ['the rest when it says nothing', '继续\nABC-1 和 ABC-12，ABC-1', ['ABC-1', 'ABC-12']],
    ['nothing', '首选，解决冲突', []],
  ])('%s', (_name, text, names) => {
    expect(subjectOf(text, branches)).toEqual(names);
  });

  it('issues are told apart by their whole number', () => {
    expect(branchesOf(['ABC-1'], branches)).toEqual(['bugfix/ABC-1-x', 'bugfix/ABC-1-x-2']);
    expect(branchesOf(['bugfix/ABC-1-x'], branches)).toEqual(['bugfix/ABC-1-x']);
    expect(branchesOf([], branches)).toEqual([]);
  });
});
