import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectDirName, shareProjectDir } from '../../../src/agent/claude/project-dir';

let root: string;
beforeEach(() => void (root = realpathSync(mkdtempSync(join(tmpdir(), 'project-dir-')))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('where Claude keeps the sessions of a directory', () => {
  const projects = () => join(root, '.claude', 'projects');
  const env = () => ({ CLAUDE_CONFIG_DIR: join(root, '.claude') });

  it('is one place for both names of a directory behind a symlink', () => {
    const real = join(root, 'Workspace', 'Desktop', 'app');
    mkdirSync(real, { recursive: true });
    symlinkSync(join('Workspace', 'Desktop'), join(root, 'Desktop'));
    const cwd = join(root, 'Desktop', 'app');
    shareProjectDir(cwd, env());
    shareProjectDir(cwd, env());
    // What Claude writes under the name it sees is there under the shared one, and the other way round.
    writeFileSync(join(projects(), projectDirName(real), 'here.jsonl'), '');
    writeFileSync(join(projects(), projectDirName(cwd), 'there.jsonl'), '');
    expect(readdirSync(join(projects(), projectDirName(cwd))).sort()).toEqual(['here.jsonl', 'there.jsonl']);
    expect(existsSync(join(projects(), projectDirName(real), 'there.jsonl'))).toBe(true);
    expect(lstatSync(join(projects(), projectDirName(real))).isSymbolicLink()).toBe(true);
  });

  it('leaves everything alone where there is no symlink, no directory, or sessions already', () => {
    mkdirSync(join(root, 'plain'));
    shareProjectDir(join(root, 'plain'), env());
    shareProjectDir(join(root, 'missing'), env());
    expect(existsSync(projects())).toBe(false);
    symlinkSync('plain', join(root, 'link'));
    mkdirSync(join(projects(), projectDirName(join(root, 'plain'))), { recursive: true });
    shareProjectDir(join(root, 'link'), env());
    expect(readdirSync(projects())).toEqual([projectDirName(join(root, 'plain'))]);
  });
});
