import type { Dirent } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const KEEP_DAYS = 14;
const MAX_BYTES = 5 * 1024 ** 3;

/**
 * Clears out a directory of dated copies (see `datedName`): whole days, the
 * oldest first, once they are two weeks old or everything together takes too
 * much room. Today's stay.
 */
export async function sweepDated(dir: string, now: Date = new Date(), maxBytes = MAX_BYTES): Promise<string[]> {
  const days = (await list(dir)).map(({ name }) => name).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort();
  const today = day(now);
  const oldest = day(new Date(now.getTime() - KEEP_DAYS * 86_400_000));
  const sizes = new Map<string, number>();
  for (const name of days) sizes.set(name, await sizeOf(join(dir, name)));
  let total = [...sizes.values()].reduce((a, b) => a + b, 0);
  const gone: string[] = [];
  for (const name of days) {
    if (name >= today || (name >= oldest && total <= maxBytes)) continue;
    await rm(join(dir, name), { recursive: true, force: true });
    total -= sizes.get(name) ?? 0;
    gone.push(name);
  }
  return gone;
}

function day(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

async function sizeOf(dir: string): Promise<number> {
  let sum = 0;
  for (const entry of await list(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sum += await sizeOf(path);
    else sum += (await lstat(path).catch(() => undefined))?.size ?? 0;
  }
  return sum;
}

function list(dir: string): Promise<Dirent[]> {
  return readdir(dir, { withFileTypes: true }).catch(() => []);
}
