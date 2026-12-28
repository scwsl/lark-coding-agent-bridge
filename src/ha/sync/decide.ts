import { sameEntry, type Entry } from './tree';

export type Step =
  /** Nothing to do but to remember it. */
  | 'same'
  | 'push'
  | 'pull'
  | 'drop-here'
  | 'drop-there'
  /** Changed on both sides. */
  | 'merge'
  /** Different, but not to be settled now. */
  | 'wait';

/**
 * `both`: either side may change the file, the changed one goes to the other.
 * `push` / `pull`: state of the bridge, which only the machine on duty
 * writes; it goes away from it, whatever the other one has.
 */
export type Way = 'both' | 'push' | 'pull';

/** `base`: what both had when they were last the same. */
export function decide(here: Entry | undefined, there: Entry | undefined, base: Entry | undefined, way: Way): Step {
  if (sameEntry(here, there)) return 'same';
  switch (way) {
    case 'push':
      // Never seen here: not ours to delete.
      return here ? 'push' : base ? 'drop-there' : 'wait';
    case 'pull':
      if (!here) return 'pull';
      // Not one of our files as they had it: they never got it, or changed here since and not there.
      if (!base || (sameEntry(there, base) && !sameEntry(here, base))) return 'wait';
      if (!there) return sameEntry(here, base) ? 'drop-here' : 'wait';
      return sameEntry(here, base) ? 'pull' : 'merge';
    case 'both':
      if (sameEntry(there, base)) return here ? 'push' : 'drop-there';
      if (sameEntry(here, base)) return there ? 'pull' : 'drop-here';
      if (!here) return 'pull';
      return there ? 'merge' : 'push';
  }
}

type Json = Record<string, unknown>;

/** A few seconds before a copy was complete, something may have changed that it does not have. */
const SLACK_MS = 5_000;

/**
 * A state file that the other machine went on with while this one had
 * changes it never received — the last moments before duty was lost. Theirs
 * counts; what only we know about is added. `undefined`: theirs as it is.
 *
 * @param since when the copies were last the same (wall clock)
 * @param before theirs as it was merged last time, if it was since then: what
 *   ours has from there and theirs has no more, they deleted
 */
export function mergeState(name: string, ours: string, theirs: string, since: number, before = '{}'): string | undefined {
  const newer = (value: unknown, field: string): boolean => Number((value as Json | null)?.[field] ?? 0) > since - SLACK_MS;
  /** Ours where it is newer than the copy and than theirs. */
  const add = (mine: Json, others: Json, had: Json, field: string): Json => {
    const result = { ...others };
    for (const [key, value] of Object.entries(mine)) {
      if (!(key in others) && Number((had[key] as Json | undefined)?.[field] ?? -1) >= Number((value as Json)[field] ?? 0)) continue;
      if (newer(value, field) && !(Number((others[key] as Json | undefined)?.[field] ?? 0) >= Number((value as Json)[field]))) result[key] = value;
    }
    return result;
  };
  switch (name) {
    case 'intake.json': {
      const [mine, others] = [JSON.parse(ours) as Json, JSON.parse(theirs) as Json];
      const taken = { ...(mine.taken as Json), ...(others.taken as Json) };
      // Arrived here and then lost: still to be read back, unless they did.
      const open = Object.fromEntries(Object.entries({ ...(mine.open as Json), ...(others.open as Json) }).filter(([id]) => !(id in taken)));
      // Oldest first, as the log expects it.
      const sorted = Object.fromEntries(Object.entries(taken).sort(([, a], [, b]) => Number(a) - Number(b)));
      return JSON.stringify({ ...others, taken: sorted, open: Object.keys(open).length > 0 ? open : undefined });
    }
    case 'sessions.json':
      return JSON.stringify(add(JSON.parse(ours) as Json, JSON.parse(theirs) as Json, JSON.parse(before) as Json, 'updatedAt'));
    case 'sessions.json.catalog.json': {
      const byKey = (text: string): Json => Object.fromEntries((JSON.parse(text) as Json[]).map((item) => [`${item.key}`, item]));
      return JSON.stringify(Object.values(add(byKey(ours), byKey(theirs), before === '{}' ? {} : byKey(before), 'updatedAt')));
    }
    case 'jobs.json': {
      const [mine, others] = [JSON.parse(ours) as Json, JSON.parse(theirs) as Json];
      return JSON.stringify({ ...others, jobs: add(mine.jobs as Json, others.jobs as Json, ((JSON.parse(before) as Json).jobs ?? {}) as Json, 'createdAt') });
    }
    default:
      return undefined;
  }
}

/** An index both added lines to: all of them. */
export function mergeLines(ours: string, theirs: string): string {
  const lines = theirs.split('\n');
  const known = new Set(lines);
  const missing = ours.split('\n').filter((line) => line && !known.has(line));
  if (missing.length === 0) return theirs;
  return `${theirs.replace(/\n*$/, '\n')}${missing.join('\n')}\n`;
}
