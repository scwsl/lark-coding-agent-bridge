import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { HaMemory } from './controller';

/**
 * `ha-state.json`. Written synchronously: a term that is being tried for has
 * to be on disk before the request goes out (lease.ts, rule 5), and it is
 * written a few times a day.
 */
export function loadHaMemory(path: string, onError: (err: unknown) => void): HaMemory {
  let stored: Partial<HaMemory> = {};
  try {
    stored = JSON.parse(readFileSync(path, 'utf8')) as Partial<HaMemory>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') onError(err);
  }
  const { term, claim } = stored;
  const memory: HaMemory = {
    keepAway: stored.keepAway === true,
    lostAt: Array.isArray(stored.lostAt) ? stored.lostAt.filter((at) => typeof at === 'number') : [],
    ...(typeof term?.epoch === 'number' && typeof term.recordId === 'string' ? { term } : {}),
    ...(typeof claim?.epoch === 'number' && typeof claim.nonce === 'string' ? { claim } : {}),
    save() {
      const { keepAway, lostAt, term: held, claim: tried } = memory;
      try {
        writeFileSync(`${path}.tmp`, JSON.stringify({ keepAway, lostAt, term: held, claim: tried }, null, 2), { mode: 0o600 });
        renameSync(`${path}.tmp`, path);
      } catch (err) {
        onError(err);
      }
    },
  };
  return memory;
}
