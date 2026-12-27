import { createHash, randomBytes } from 'node:crypto';
import { closeSync, createReadStream, fstatSync, ftruncateSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { chmod, mkdir, open, readdir, rm, stat, symlink, utimes, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, normalize } from 'node:path';
import type { Readable } from 'node:stream';
import { entryNow, entryOf, fileEntry, isLink, lstatOrGone, sameEntry, Tree, type Changes, type Entry, type TreeSpec } from './tree';
import { pack, unpack, type Piece, type PieceHeader } from './wire';

/** How much of what is already there is compared before adding to a file. */
const TAIL = 4096;
/** Adding happens in one go: more than this is sent whole instead. */
export const MAX_ADDED = 64 * 1024 * 1024;
/** Deleted and replaced files, relative to home. */
export const TRASH = '.lark-channel/ha-trash';

export interface TreeQuestion {
  spec: TreeSpec;
  since?: string;
  full?: boolean;
}

export interface Look {
  /** Whether files on that machine may be changed right now. */
  open: boolean;
  /** One answer per question; an error where a tree could not be read. */
  trees: Array<Changes | { error: string }>;
}

/** What became of one file. */
export interface Taken {
  path: string;
  entry: Entry | null;
  /**
   * `changed`: it is not what the sender thought. `differs`: nor is it the
   * beginning of what was sent. `in-use`: not to be changed from outside.
   */
  problem?: string;
}

export interface Wanted {
  path: string;
  /** Where the other side has the same beginning: only what follows these bytes. */
  from?: number;
  /** What the other side has there now: it takes the file only in the place of this ({@link PieceHeader.over}). */
  over?: Entry | null;
}

/**
 * What the sync asks of a machine; one of the two is this one (LocalSide),
 * the other is reached through the tunnel (remote.ts). Paths are relative to
 * the home directory, which is the same on both.
 */
export interface SyncSide {
  look(questions: TreeQuestion[]): Promise<Look>;
  /** The named files as they are now, in this order. */
  give(wanted: Wanted[]): Promise<Readable>;
  /** Stores what the other side gave. `together`: all at the same moment, files that are gone there removed here. */
  take(stream: Readable, together?: boolean): Promise<Taken[]>;
  /** Fingerprint of the first `bytes`, or of everything. */
  hash(path: string, bytes?: number): Promise<string>;
  /** Same content already: only make time and permissions agree. */
  touch(path: string, entry: Entry): Promise<void>;
  /** Into the trash, unless one is not what was `seen` any more. */
  discard(paths: string[], seen?: ReadonlyArray<Entry | null>): Promise<void>;
}

export class RefusedError extends Error {
  constructor(
    readonly problem: 'changed' | 'differs' | 'in-use',
    path: string,
  ) {
    super(`${problem}: ${path}`);
    this.name = 'RefusedError';
  }
}

/** Files appear complete or not at all, and deleted ones go to the trash. */
export class LocalSide implements SyncSide {
  private readonly trees = new Map<string, Tree>();

  constructor(
    private readonly home: string,
    /** Asked right before anything changes; without a path: in general. */
    private readonly mayWrite: (path?: string) => boolean = () => true,
  ) {}

  close(): void {
    for (const tree of this.trees.values()) tree.close();
    this.trees.clear();
  }

  async look(questions: TreeQuestion[]): Promise<Look> {
    const trees = await Promise.all(
      questions.map(({ spec, since, full }) => {
        const key = JSON.stringify(spec);
        let tree = this.trees.get(key);
        if (!tree) this.trees.set(key, (tree = new Tree(this.home, spec)));
        return tree.changes(since, full).catch((err: unknown) => ({ error: String(err) }));
      }),
    );
    return { open: this.mayWrite(), trees };
  }

  async give(wanted: Wanted[]): Promise<Readable> {
    const pieces = async function* (this: LocalSide): AsyncGenerator<Piece> {
      for (const { over, ...one } of wanted) for await (const piece of this.piece(one)) yield { ...piece, ...(over === undefined ? {} : { over }) };
    };
    return pack(pieces.call(this));
  }

  async take(stream: Readable, together = false): Promise<Taken[]> {
    const taken: Taken[] = [];
    /** Written, not in place yet. */
    const ready: Array<{ path: string; tmp?: string; over?: Entry | null }> = [];
    try {
      await unpack(stream, async ({ path, entry, problem, from, tail, over }, body) => {
        const result: Taken = { path, entry };
        taken.push(result);
        try {
          this.check(path);
          if (problem) throw new Error(problem);
          if (!entry) {
            if (!together) throw new RefusedError('changed', path);
            ready.push({ path });
          } else if (from !== undefined) {
            await this.append({ path, entry, from, tail, over }, body);
            this.note(path, entry);
          } else {
            const tmp = await this.store(path, entry, body);
            if (together) ready.push({ path, tmp, over });
            else {
              this.place(tmp, path, over, entry);
              this.note(path, entry);
            }
          }
        } catch (err) {
          if (together) throw err;
          result.problem = err instanceof RefusedError ? err.problem : String(err);
        }
      });
      // Synchronous: nothing on this machine sees half of it.
      for (const { path, over } of ready) this.check(path, over);
      for (const { path, tmp } of ready.splice(0)) {
        if (tmp) renameSync(tmp, this.abs(path));
        else rmSync(this.abs(path), { force: true });
      }
      if (together) for (const { path, entry } of taken) this.note(path, entry);
    } finally {
      for (const { tmp } of ready) if (tmp) rmSync(tmp, { force: true });
    }
    return taken;
  }

  async hash(path: string, bytes?: number): Promise<string> {
    const hash = createHash('sha1');
    if (bytes !== 0) {
      for await (const chunk of createReadStream(this.abs(path), bytes === undefined ? {} : { end: bytes - 1 })) hash.update(chunk as Buffer);
    }
    return hash.digest('hex');
  }

  async touch(path: string, entry: Entry): Promise<void> {
    this.check(path);
    const abs = this.abs(path);
    const found = await lstatOrGone(abs);
    if (!found?.isFile() || found.size !== entry[0]) throw new RefusedError('changed', path);
    await dress(abs, entry);
    this.note(path, entry);
  }

  async discard(paths: string[], seen?: ReadonlyArray<Entry | null>): Promise<void> {
    for (const [i, path] of paths.entries()) {
      this.check(path);
      const abs = this.abs(path);
      // Names differing only in case are one file to the disk: `Notes.md` renamed to `notes.md` must not cost it.
      const names = await readdir(dirname(abs)).catch(goneIsUndefined);
      if (!names?.some((name) => name.normalize('NFC') === basename(abs))) continue;
      const to = this.abs(join(TRASH, datedName(path)));
      await mkdir(dirname(to), { recursive: true });
      this.check(path, seen?.[i]);
      renameSync(abs, to);
      this.note(path, null);
    }
  }

  private note(path: string, entry: Entry | null): void {
    for (const tree of this.trees.values()) {
      if (path.startsWith(`${tree.spec.path}/`)) tree.note(path.slice(tree.spec.path.length + 1), entry);
    }
  }

  private async *piece({ path, from }: Wanted): AsyncGenerator<Piece> {
    const abs = this.abs(path);
    let file: FileHandle | undefined;
    try {
      const found = await lstatOrGone(abs);
      if (found?.isSymbolicLink()) return yield { path, entry: (await entryOf(abs, found)) ?? null };
      if (found?.isFile()) file = await open(abs, 'r').catch(goneIsUndefined);
    } catch (err) {
      return yield { path, entry: null, problem: String(err) };
    }
    if (!file) return yield { path, entry: null };
    try {
      // Of what was opened: the name may stand for another file by now.
      const entry = (await entryOf(abs, await file.stat()))!;
      const adding = from !== undefined && from > 0 && from <= entry[0] && entry[0] - from <= MAX_ADDED;
      yield {
        path,
        entry,
        ...(adding ? { from, tail: tailNow(file.fd, from) } : {}),
        body: portions(file, adding ? from : 0, entry[0]),
      };
    } finally {
      await file.close();
    }
  }

  /** Next to its place, complete, under a name the sync never looks at. */
  private async store(path: string, entry: Entry, body: AsyncIterable<Buffer>): Promise<string> {
    const abs = this.abs(path);
    await mkdir(dirname(abs), { recursive: true });
    const tmp = join(dirname(abs), `.${basename(abs)}.ha-tmp-${randomBytes(4).toString('hex')}`);
    try {
      if (isLink(entry)) {
        await symlink(String(entry[2]), tmp);
        return tmp;
      }
      const file = await open(tmp, 'wx', 0o600);
      try {
        for await (const chunk of body) await file.write(chunk);
      } finally {
        await file.close();
      }
      if ((await stat(tmp)).size !== entry[0]) throw new RefusedError('changed', path);
      await dress(tmp, entry);
      return tmp;
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  private place(tmp: string, path: string, over: Entry | null | undefined, entry: Entry): void {
    try {
      // No waiting between the check and the change. It may be there already: an answer that got lost.
      if (over !== undefined && sameEntry(entryNow(this.abs(path)), entry)) return rmSync(tmp, { force: true });
      this.check(path, over);
      renameSync(tmp, this.abs(path));
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  /** Leaves the first `from` bytes and puts the rest in the place of whatever followed them. */
  private async append({ path, entry, from, tail, over }: PieceHeader & { entry: Entry; from: number }, body: AsyncIterable<Buffer>): Promise<void> {
    // In one go once it is all here, so that a cut connection leaves the file as it was.
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    const data = Buffer.concat(chunks);
    if (from + data.length !== entry[0]) throw new RefusedError('changed', path);
    let file: number;
    try {
      file = openSync(this.abs(path), 'r+');
    } catch (err) {
      goneIsUndefined(err as NodeJS.ErrnoException);
      throw new RefusedError('changed', path);
    }
    try {
      // Someone may be writing to it: no waiting from here on.
      const found = fstatSync(file);
      if (sameEntry(fileEntry(found), entry)) return;
      if (over ? !sameEntry(fileEntry(found), over) : found.size !== from) throw new RefusedError('changed', path);
      if (tailNow(file, from) !== tail) throw new RefusedError('differs', path);
      this.check(path);
      for (let done = 0; done < data.length; ) done += writeSync(file, data, done, data.length - done, from + done);
      if (found.size > entry[0]) ftruncateSync(file, entry[0]);
    } finally {
      closeSync(file);
    }
    await dress(this.abs(path), entry);
  }

  private abs(path: string): string {
    const clean = normalize(path);
    if (clean.startsWith('..') || clean.startsWith('/')) throw new Error(`outside the home directory: ${path}`);
    return join(this.home, clean);
  }

  /** `over`: what has to be there. */
  private check(path: string, over?: Entry | null): void {
    if (!this.mayWrite(path)) throw new RefusedError('in-use', path);
    if (over !== undefined && !sameEntry(entryNow(this.abs(path)), over ?? undefined)) throw new RefusedError('changed', path);
  }
}

/** `2026-12-27/143005/<path>`: sorts by age, and two versions of one file do not meet. */
export function datedName(path: string, now: Date = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  return join(day, `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`, path);
}

async function* portions(file: FileHandle, from: number, to: number): AsyncGenerator<Buffer> {
  for (let at = from; at < to; ) {
    const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(Math.min(65_536, to - at)), 0, undefined, at);
    // Shorter than it was: the receiver notices by the length.
    if (bytesRead === 0) return;
    at += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

/** Fingerprint of the bytes right before `end`. */
function tailNow(file: number, end: number): string {
  const buffer = Buffer.alloc(Math.min(TAIL, end));
  const bytesRead = readSync(file, buffer, 0, buffer.length, end - buffer.length);
  return createHash('sha1').update(buffer.subarray(0, bytesRead)).digest('hex');
}

async function dress(path: string, entry: Entry): Promise<void> {
  await chmod(path, Number(entry[2]));
  await utimes(path, new Date(entry[1]), new Date(entry[1]));
}

function goneIsUndefined(err: NodeJS.ErrnoException): undefined {
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined;
  throw err;
}
