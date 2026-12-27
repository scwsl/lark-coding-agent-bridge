import { randomUUID } from 'node:crypto';
import { lstatSync, readlinkSync, watch, type FSWatcher, type Stats } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { log } from '../../core/logger';

/** A file: size, mtime in milliseconds, permission bits. A symlink: -1, 0, target. */
export type Entry = readonly [size: number, mtimeMs: number, modeOrTarget: number | string];

export const isLink = (entry: Entry): boolean => entry[0] < 0;
export const sameEntry = (a: Entry | undefined, b: Entry | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1] && a[2] === b[2]);
export const isBelow = (path: string, dirs: Iterable<string>): boolean => {
  for (const dir of dirs) if (path.startsWith(`${dir}/`)) return true;
  return false;
};

export interface TreeSpec {
  /** Directory, relative to the home directory: the same place on both machines. */
  path: string;
  /** Only these; everything when left out. Patterns as in {@link matcher}. */
  only?: readonly string[];
  skip?: readonly string[];
  /** Small enough to be gone through on every look; events, which can get lost, are not relied on. */
  small?: boolean;
}

export interface Changes {
  /** To be passed in next time. */
  token: string;
  /** Everything there is, rather than what changed since `since`. */
  full: boolean;
  /** `null`: gone. */
  entries: Record<string, Entry | null>;
  /** Directories this process may not read: what is missing below them is not gone. */
  unread?: string[];
}

/** Leftovers of atomic writes and files that mean something to one machine only. */
const NEVER = ['*.tmp', '.*.tmp-*', '.*.ha-tmp-*', '*.sock', '*.lock', '.DS_Store'];
/** Events can get lost: look at everything again this often. */
const FULL_EVERY_MS = 10 * 60_000;

/**
 * `*.log`: any file or directory of that name, at any depth. With a slash:
 * from the root of the tree, `/a/b` and everything below. `*` stays within a
 * name.
 */
export function matcher(patterns: readonly string[]): { hits(path: string): boolean; mayHitBelow(dir: string): boolean } {
  const segment = (text: string) => new RegExp(`^${text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  const names = patterns.filter((p) => !p.includes('/')).map(segment);
  const paths = patterns.filter((p) => p.includes('/')).map((p) => p.split('/').filter(Boolean).map(segment));
  return {
    hits(path) {
      const parts = path.split('/');
      return (
        parts.some((part) => names.some((name) => name.test(part))) ||
        paths.some((pattern) => pattern.length <= parts.length && pattern.every((p, i) => p.test(parts[i]!)))
      );
    },
    mayHitBelow(dir) {
      if (names.length > 0) return true;
      const parts = dir.split('/');
      return paths.some((pattern) => parts.every((part, i) => i >= pattern.length || pattern[i]!.test(part)));
    },
  };
}

/**
 * What is below one directory, kept current by file-system events so that
 * asking again costs next to nothing.
 */
export class Tree {
  private readonly id = randomUUID().slice(0, 8);
  private readonly root: string;
  private readonly skip: ReturnType<typeof matcher>;
  private readonly only: ReturnType<typeof matcher> | undefined;
  /** `at`: the revision that last changed the path. Gone paths stay as `null`. */
  private readonly known = new Map<string, { entry: Entry | null; at: number }>();
  private revision = 0;
  private dirty = new Set<string>();
  private readonly unread = new Set<string>();
  private fullAt: number | undefined;
  private watcher: FSWatcher | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    home: string,
    readonly spec: TreeSpec,
  ) {
    this.root = join(home, spec.path);
    this.skip = matcher([...NEVER, ...(spec.skip ?? [])]);
    this.only = spec.only && matcher(spec.only);
  }

  /** Rejects when anything could not be read: a gap must not look like a deletion. */
  changes(since?: string, full = false): Promise<Changes> {
    const next = this.queue.then(() => this.refresh(full)).then(() => this.report(since));
    this.queue = next.catch(() => {});
    return next;
  }

  close(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  /**
   * A file was put there or taken away on purpose. Should it be gone again
   * before the next look, that would go unnoticed otherwise.
   */
  note(path: string, entry: Entry | null): void {
    if (this.covers(path)) this.set(path, entry);
  }

  private covers(path: string): boolean {
    return !this.skip.hits(path) && (!this.only || this.only.hits(path));
  }

  /** Covered, or a directory that something covered may be in. */
  private concerns(path: string): boolean {
    return !this.skip.hits(path) && (!this.only || this.only.hits(path) || this.only.mayHitBelow(path));
  }

  private report(since: string | undefined): Changes {
    const [id, revision] = since?.split(':') ?? [];
    const from = id === this.id ? Number(revision) : -1;
    const entries: Changes['entries'] = {};
    for (const [path, { entry, at }] of this.known) if (at > from && (entry || from >= 0)) entries[path] = entry;
    const unread = [...this.unread].sort();
    return { token: `${this.id}:${this.revision}`, full: from < 0, entries, ...(unread.length > 0 ? { unread } : {}) };
  }

  private async refresh(full: boolean): Promise<void> {
    if (!this.spec.small) this.watch();
    if (full || !this.watcher || this.fullAt === undefined || performance.now() - this.fullAt > FULL_EVERY_MS) {
      this.dirty = new Set();
      this.fullAt = undefined;
      this.unread.clear();
      const startedAt = performance.now();
      const found = new Map<string, Entry>();
      await this.walk('', found);
      for (const [path, { entry }] of this.known) if (entry && !found.has(path) && !isBelow(path, this.unread)) this.set(path, null);
      for (const [path, entry] of found) this.set(path, entry);
      this.fullAt = startedAt;
      return;
    }
    const dirty = this.dirty;
    this.dirty = new Set();
    try {
      for (const path of dirty) await this.look(path);
    } catch (err) {
      for (const path of dirty) this.dirty.add(path);
      throw err;
    }
  }

  private watch(): void {
    if (this.watcher) return;
    try {
      const watcher = watch(this.root, { recursive: true }, (_event, name) => {
        if (name === null) this.fullAt = undefined;
        else if (this.concerns(name)) this.dirty.add(name.normalize('NFC'));
      });
      watcher.on('error', (err) => {
        log.warn('ha-sync', 'watch-failed', { root: this.spec.path, err: String(err) });
        this.close();
      });
      this.watcher = watcher;
      // Whatever happened before it was watched.
      this.fullAt = undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /** One path said to have changed. */
  private async look(path: string): Promise<void> {
    let stat;
    try {
      stat = await lstatOrGone(join(this.root, path));
    } catch (err) {
      return this.leaveOut(dirname(path), err);
    }
    for (const dir of this.unread) if (dir === path || dir.startsWith(`${path}/`)) this.unread.delete(dir);
    if (stat?.isDirectory()) {
      const found = new Map<string, Entry>();
      await this.walk(path, found);
      for (const [below, entry] of found) this.set(below, entry);
      this.dropBelow(path, found);
      return;
    }
    if (stat && this.covers(path)) return this.set(path, await entryOf(join(this.root, path), stat));
    if (this.known.get(path)?.entry) this.set(path, null);
    else if (!stat) this.dropBelow(path);
  }

  private dropBelow(dir: string, except?: ReadonlyMap<string, Entry>): void {
    for (const [path, { entry }] of this.known) {
      if (entry && path.startsWith(`${dir}/`) && !except?.has(path) && !isBelow(path, this.unread)) this.set(path, null);
    }
  }

  /** Not allowed to look in there: the rest goes on without it. About the root there is nothing to say then. */
  private leaveOut(dir: string, err: unknown): void {
    const { code } = err as NodeJS.ErrnoException;
    if (!dir || dir === '.' || (code !== 'EACCES' && code !== 'EPERM')) throw err;
    this.unread.add(dir);
  }

  private set(path: string, entry: Entry | null | undefined): void {
    const before = this.known.get(path)?.entry ?? undefined;
    if (sameEntry(before, entry ?? undefined)) return;
    this.known.set(path, { entry: entry ?? null, at: ++this.revision });
  }

  private async walk(dir: string, into: Map<string, Entry>): Promise<void> {
    let items;
    try {
      items = await readdir(join(this.root, dir), { withFileTypes: true });
    } catch (err) {
      // Never there, or removed since its parent was read.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      return this.leaveOut(dir, err);
    }
    const files: string[] = [];
    for (const item of items) {
      // One spelling per file: the file system takes either, events and listings may differ.
      const name = item.name.normalize('NFC');
      const path = dir ? `${dir}/${name}` : name;
      if (item.isDirectory()) {
        if (this.concerns(path)) await this.walk(path, into);
      } else if ((item.isFile() || item.isSymbolicLink()) && this.covers(path)) files.push(path);
    }
    for (let i = 0; i < files.length; i += 64) {
      await Promise.all(
        files.slice(i, i + 64).map(async (path) => {
          const abs = join(this.root, path);
          const stat = await lstatOrGone(abs);
          const entry = stat && (await entryOf(abs, stat));
          if (entry) into.set(path, entry);
        }),
      ).catch((err: unknown) => this.leaveOut(dir, err));
    }
  }
}

export async function lstatOrGone(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
}

export async function entryOf(path: string, stat: Stats): Promise<Entry | undefined> {
  return stat.isSymbolicLink() ? [-1, 0, await readlink(path)] : fileEntry(stat);
}

/** What is there at this very moment, for a last look before changing it. */
export function entryNow(path: string): Entry | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  return stat.isSymbolicLink() ? [-1, 0, readlinkSync(path)] : fileEntry(stat);
}

export function fileEntry(stat: Stats): Entry | undefined {
  // Rounded, not cut off: a time set to a whole millisecond may read back a hair below it.
  return stat.isFile() ? [stat.size, Math.round(stat.mtimeMs), stat.mode & 0o777] : undefined;
}
