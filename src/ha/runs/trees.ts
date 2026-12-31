import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Everybody starts from these: having one checked out says nothing about where work is going on. */
const SHARED = new Set(['dev', 'main', 'master', 'release']);

/** The branches checked out in these repositories and their worktrees. Reads git's files only: asked for every few seconds. */
export async function checkedOut(repos: readonly string[]): Promise<string[]> {
  const found = await Promise.all(
    repos.map(async (repo) => {
      const linked = join(repo, '.git', 'worktrees');
      const names = await readdir(linked).catch(() => []);
      return Promise.all([branchOf(join(repo, '.git')), ...names.map((name) => linkedBranch(join(linked, name)))]);
    }),
  );
  return [...new Set(found.flat())].filter((branch) => branch !== undefined && !SHARED.has(branch)).sort() as string[];
}

async function linkedBranch(dir: string): Promise<string | undefined> {
  // The directory may be gone without git having been told.
  const tree = (await readText(join(dir, 'gitdir'))).trim();
  const there = tree !== '' && (await access(tree).then(() => true, () => false));
  return there ? branchOf(dir) : undefined;
}

const branchOf = async (gitDir: string): Promise<string | undefined> => /^ref: refs\/heads\/(\S+)/.exec(await readText(join(gitDir, 'HEAD')))?.[1];

const readText = (path: string): Promise<string> => readFile(path, 'utf8').catch(() => '');

const ISSUE = /(?<![\w-])[A-Z][A-Z0-9]+-\d+(?!\d)/g;

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What a message is about: the branches it names in full, else the issues.
 * Those of its first line count before the background below it, as with the
 * words (placing.ts).
 */
export function subjectOf(text: string, branches: readonly string[]): string[] {
  const named = branches.filter((branch) => branch.includes('/') && new RegExp(`(?<![\\w/-])${literal(branch)}(?![\\w-])`).test(text));
  if (named.length > 0) return named;
  const first = text.trim().split('\n', 1)[0]!;
  return [...new Set(first.match(ISSUE) ?? text.match(ISSUE) ?? [])];
}

/** Those of `branches` that belong to the subject: named themselves, or with the issue in their name. */
export function branchesOf(subject: readonly string[], branches: readonly string[]): string[] {
  const ofIssue = (branch: string, issue: string): boolean => new RegExp(`(?<![A-Za-z0-9])${literal(issue)}(?!\\d)`).test(branch);
  return branches.filter((branch) => subject.some((name) => branch === name || (!name.includes('/') && ofIssue(branch, name))));
}
