import { lstatSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const projectsDir = (env: NodeJS.ProcessEnv = process.env): string => join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');

/** Claude names a project dir after its cwd with every non-alphanumeric character turned into `-` (long paths get shortened). */
export const projectDirName = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-');

/**
 * Claude files a session under what its working directory really is. Where a
 * symlink lies on the way that is another name than on the other machine of a
 * pair, and `--resume` would not find what was written there: both names lead
 * to the same directory from here on.
 */
export function shareProjectDir(cwd: string, env?: NodeJS.ProcessEnv): void {
  try {
    const real = realpathSync(cwd);
    if (real === cwd) return;
    const alias = join(projectsDir(env), projectDirName(real));
    if (lstatSync(alias, { throwIfNoEntry: false })) return;
    const name = projectDirName(cwd);
    mkdirSync(join(projectsDir(env), name), { recursive: true });
    symlinkSync(name, alias);
  } catch {
    // The run itself will say what is wrong with its directory.
  }
}
