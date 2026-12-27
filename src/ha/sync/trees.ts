import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { AppPaths } from '../../config/app-paths';
import type { SyncTree } from './engine';

/**
 * Of the profile directory, what belongs to the machine or is of no use to
 * the other one. Everything else that lies directly in it belongs to the bot:
 * a state file added later comes along without anyone having to think of it.
 */
const OWN = ['*.bak*', '*.corrupt-*', '.keystore*', 'ui.json'];
/** Big, or of little use a minute later: not every second. */
const RECORDS = ['/usage.json', '/dream-*.json', '/note-exposure.json', '/code-snippets.json', '/knowledge-snapshots'];
/** Only ever added to: as files, so that only the new part is sent. */
const LOGS = ['/audit.jsonl', '/kb-push.jsonl', '/card-clicks.jsonl', '/media'];

/** What the bridge itself keeps on disk and the other machine needs to go on from. */
export function bridgeTrees({ rootDir, profileDir }: Pick<AppPaths, 'rootDir' | 'profileDir'>, home: string): SyncTree[] {
  const inHome = (dir: string): string => {
    const path = relative(home, dir);
    if (!path || path.startsWith('..')) throw new Error(`双机要求 ${dir} 在家目录下`);
    return path;
  };
  const profile = inHome(profileDir);
  return [
    { name: 'config', path: inHome(rootDir), only: ['/config.json'], state: 3_000 },
    { name: 'state', path: profile, only: ['/*.json', '/holidays'], skip: [...OWN, ...RECORDS], state: 1_000 },
    { name: 'records', path: profile, only: RECORDS, skip: OWN, state: 30_000 },
    { name: 'logs', path: profile, only: LOGS },
    // Left by scripts on either machine, picked up on the one on duty.
    { name: 'kickoffs', path: profile, only: ['/kickoffs'], skip: ['*.tmp'], vital: true, spool: true },
  ];
}

export const syncListPath = (rootDir: string): string => join(rootDir, 'ha-sync.json');

/** `~/.lark-channel/ha-sync.json` on the primary: the owner's directories that both machines need. No file: none. */
export async function loadSyncList(rootDir: string): Promise<SyncTree[]> {
  let text: string;
  try {
    text = await readFile(syncListPath(rootDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return parseSyncList(JSON.parse(text));
}

/** Throws on anything it does not understand: a pattern dropped silently could send what was meant to stay. */
export function parseSyncList(raw: unknown): SyncTree[] {
  const trees = (raw as { trees?: unknown } | null)?.trees;
  if (!Array.isArray(trees)) throw new Error('ha-sync.json: "trees" must be a list');
  const names = new Set<string>();
  return trees.map((tree: Record<string, unknown>, i) => {
    const wrong = (what: string): Error => new Error(`ha-sync.json: trees[${i}]: ${what}`);
    for (const key of Object.keys(tree)) {
      if (!['name', 'path', 'only', 'skip', 'maxMb', 'vital', 'note'].includes(key)) throw wrong(`unknown "${key}"`);
    }
    const { name, path, maxMb, vital } = tree;
    if (typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name) || names.has(name)) throw wrong('"name" must be unique, a-z 0-9 -');
    names.add(name);
    if (typeof path !== 'string' || !path || path.startsWith('/') || path.startsWith('~') || path.split('/').includes('..')) {
      throw wrong('"path" is relative to the home directory');
    }
    if (maxMb !== undefined && !(typeof maxMb === 'number' && maxMb > 0)) throw wrong('"maxMb" must be a number');
    if (vital !== undefined && typeof vital !== 'boolean') throw wrong('"vital" is true or false');
    const patterns = (key: 'only' | 'skip') => {
      const list = tree[key];
      if (list === undefined) return {};
      if (!Array.isArray(list) || !list.every((p) => typeof p === 'string' && p)) throw wrong(`"${key}" must be a list of patterns`);
      return { [key]: list as string[] };
    };
    return {
      name: `own-${name}`,
      path,
      ...patterns('only'),
      ...patterns('skip'),
      ...(maxMb ? { max: maxMb * 1024 * 1024 } : {}),
      ...(vital ? { vital } : {}),
    };
  });
}
