import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { writeFileAtomic } from '../../platform/atomic-write';
import { AnsweredError } from '../peer-link';
import { Agreed } from './agreed';
import { decide, mergeLines, mergeState, type Step, type Way } from './decide';
import { datedName, RefusedError, TRASH, type SyncSide, type Taken, type Wanted } from './side';
import { isBelow, isLink, sameEntry, type Changes, type Entry, type TreeSpec } from './tree';
import { pack, single, unpack } from './wire';

export interface SyncTree extends TreeSpec {
  /** Names the journal: unique, never reused for something else. */
  name: string;
  /**
   * State of the bridge: written by the machine on duty alone, small, looked
   * at this often (ms) and copied all at once. Without it: files that may be
   * edited on either machine.
   */
  state?: number;
  /** Files bigger than this (bytes) stay where they are. */
  max?: number;
  /** Nothing works on the other machine without these, however long ago they were written. */
  vital?: boolean;
  /** Files are left here to be picked up: that they are gone, all of them too, is what is supposed to happen. */
  spool?: boolean;
}

export interface SyncIntervals {
  /** The shortest `state` of a tree makes sense at. */
  stateMs: number;
  filesMs: number;
  /** After a failed pass. */
  retryMs: number;
  /** `mark` is called this often while all is well. */
  markMs: number;
  /** Files may hold up changing over this long; nobody is on duty meanwhile. */
  changeOverMs: number;
}

const DEFAULT_INTERVALS: SyncIntervals = { stateMs: 1_000, filesMs: 5_000, retryMs: 10_000, markMs: 15_000, changeOverMs: 20_000 };

/** A copy somebody waits for ({@link SyncEngine.hurry}) that takes longer is worth a line. */
const SLOW_MS = 3_000;
/** Older than this, or bigger than {@link BIG}: sent when there is nothing better to do. */
const RECENT_MS = 2 * 24 * 3_600_000;
const BIG = 32 * 1024 * 1024;
/** What is run, read or looked up: somebody misses it the moment they need it, and all of it together is little. The first of what waits. */
const USEFUL = /\.(py|sh|zsh|[cm]?js|ts|md|txt|csv|sql|json|toml|ya?ml|plist|html)$/i;
const SMALL = 64 * 1024;
/** One request carries this much at most, unless a single file is bigger. */
const BATCH_FILES = 200;
const BATCH_BYTES = 8 * 1024 * 1024;
/** Files that only ever get longer. */
const GROWS = /\.(jsonl|log)$/;
/** The other machine lost its files rather than deleted them, if this many are gone at once. */
const MANY = 20;
/** The version that lost where both machines had changed a file, relative to home. */
export const CONFLICTS = '.lark-channel/ha-conflicts';
/** A file that could not be copied this many times is left alone until it changes. */
const TRIES = 3;
const STEPS: Record<'push' | 'pull', readonly Step[]> = { push: ['push', 'drop-there'], pull: ['pull', 'drop-here'] };
/** The order in which these are read: what has left one of them is in the next. */
const STATE_ORDER = ['intake.json', 'pending.json', 'runs.json'];

export interface SyncDeps {
  here: SyncSide;
  /** For state: must not wait behind files. */
  there: SyncSide;
  /** The same machine by another connection. */
  thereForFiles?: SyncSide;
  trees: readonly SyncTree[];
  /** Where the journals are kept. */
  dir: string;
  /** This machine is on duty: the bridge's state goes from here to there. */
  onDuty: () => boolean;
  /** Everything had been copied at this time (wall clock). `ready`: including the files, but for `old` ones. */
  mark: (at: number, ready: boolean, old: number) => Promise<void>;
  /** When `mark` was last called, before a restart. */
  markedAt?: number;
  log: (level: 'info' | 'warn', event: string, fields?: Record<string, unknown>) => void;
  intervals?: Partial<SyncIntervals>;
  now?: () => number;
}

/** One tree as it is on both machines. */
interface Both {
  tree: SyncTree;
  spec: TreeSpec;
  agreed: Agreed;
  here: Map<string, Entry>;
  there: Map<string, Entry>;
  sinceHere?: string;
  sinceThere?: string;
  /** Not known to be the same. */
  todo: Set<string>;
  /** Adding to it did not work out: to be sent whole. */
  whole: Set<string>;
  failed: Map<string, { here: Entry | undefined; there: Entry | undefined; times: number }>;
  lookedAt: number;
  /** Why it could not be read last time. */
  problem?: string;
  /** Directories below it that one side may not read: left alone on both. */
  unread: string[];
}

interface Work {
  both: Both;
  /** Relative to the tree. */
  path: string;
  step: Step;
  /** The first bytes are known to be the same on both. */
  from?: number;
}

export interface SyncStatus {
  /** Up to when both machines have the same state… */
  stateAt?: number;
  /** …and the same files, but for the old ones. */
  filesAt?: number;
  /** Up to when this machine has what the other one has; there may be more here. */
  fetchedAt?: number;
  /** Files not known to be the same yet. */
  outstanding: number;
  /** Files that stay where they are because of their size. */
  tooBig: number;
  /** Of these: not urgent… */
  old: number;
  /** …and how much that is to copy (bytes). */
  oldBytes: number;
  /** Of these: given up on until they change. */
  stuck: string[];
  /** Directories that one of the machines may not read; what is below them stays where it is. */
  unread?: string[];
  problem?: string;
}

/**
 * Keeps the files of two machines the same. Runs on the primary, which looks
 * at both sides, decides per file, and has whole batches copied; the other
 * machine only answers.
 *
 * Nothing here assumes that a pass completes: whatever was not copied is
 * still different when both sides are looked at again.
 */
export class SyncEngine {
  private readonly state: Both[];
  private readonly files: Both[];
  private readonly every: SyncIntervals;
  private readonly now: () => number;
  private readonly statePasses = new Serial();
  private readonly filePasses = new Serial();
  /** Being copied by a request that is still under way. */
  private readonly busy = new Set<string>();
  /** What files are being copied through. */
  private readonly underWay = new Set<Readable>();
  private old: Work[] = [];
  private drainingOld: Promise<void> | undefined;
  private readonly conflicts = new Set<string>();
  private stateAt: number | undefined;
  private filesAt: number | undefined;
  private fetchedAt: number | undefined;
  private markedAt = -Infinity;
  private problem: string | undefined;
  private stopped = false;
  private readonly timers = new Set<NodeJS.Timeout>();
  /** For every look under way, the files settled since it began (`look`). */
  private readonly looks = new Set<Set<string>>();
  /** Looks at the files, one after the other: an answer must not be overtaken by a later one. */
  private readonly fileLooks = new Serial();

  constructor(private readonly deps: SyncDeps) {
    this.every = { ...DEFAULT_INTERVALS, ...deps.intervals };
    this.now = deps.now ?? Date.now;
    this.stateAt = deps.markedAt;
    const both = ({ name, state, max, ...spec }: SyncTree): Both => ({
      tree: { name, ...(state === undefined ? {} : { state }), ...(max === undefined ? {} : { max }), ...spec },
      // The other machine is told where to look, not what for.
      spec: state === undefined ? spec : { ...spec, small: true },
      agreed: new Agreed(join(deps.dir, `${name}.jsonl`)),
      here: new Map(),
      there: new Map(),
      todo: new Set(),
      whole: new Set(),
      failed: new Map(),
      lookedAt: -Infinity,
      unread: [],
    });
    this.state = deps.trees.filter((t) => t.state !== undefined).map(both);
    this.files = deps.trees.filter((t) => t.state === undefined).map(both);
  }

  start(): void {
    this.repeat(this.every.stateMs, () => this.statePasses.run(() => this.statePass()));
    this.repeat(this.every.filesMs, () => this.filePasses.run(() => this.filePass()));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    await Promise.allSettled([...this.state, ...this.files].map(({ agreed }) => agreed.save()));
  }

  /** One round now, not relying on file-system events. True when nothing recent is left to do. */
  async round(): Promise<boolean> {
    const [state, files] = await Promise.all([this.statePasses.run(() => this.statePass(true)), this.filePasses.run(() => this.filePass(true))]);
    return state && files;
  }

  // ---- changing over (service.ts) ----------------------------------------

  /**
   * Everything recent the other machine has. Rejects when that is out of
   * reach or the state is not complete. Single files that cannot be copied
   * are left behind: they must not keep a machine from its duty.
   */
  fetch(): Promise<void> {
    return this.changeOver('pull');
  }

  /** The other way round. */
  deliver(): Promise<void> {
    return this.changeOver('push');
  }

  private async changeOver(way: 'push' | 'pull'): Promise<void> {
    // Over a slow line a single big file takes minutes. It has to start again afterwards.
    for (const stream of this.underWay) stream.destroy(new Error('interrupted: changing over'));
    const state = this.statePasses.run(async () => {
      if (!(await severalTimes(() => this.statePass(true)))) throw new Error('could not copy the whole state');
    });
    const files = this.filePasses.run(() => severalTimes((first) => this.filePass(first, way)));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => (timer = setTimeout(resolve, this.every.changeOverMs, false)));
    try {
      const [complete] = await Promise.all([Promise.race([files, late]), state]);
      if (complete) return;
      const { outstanding, stuck, unread } = this.status();
      this.deps.log('warn', 'files-left-behind', { way, outstanding, stuck: stuck.slice(0, 12), ...(unread ? { unread } : {}) });
    } finally {
      clearTimeout(timer);
      files.catch(() => {});
    }
  }

  /**
   * These before everything else, on the connection that never carries much:
   * what a run on the other machine starts from, and what it leaves. Relative
   * to home; a directory stands for all that is in it, but for old files that
   * are still on their way: in the first days that is most of them. Rejects
   * when not all of it got there in time.
   */
  async hurry(way: 'push' | 'pull', paths: readonly string[], withinMs: number): Promise<void> {
    const { there } = this.deps;
    const asked = (path: string): boolean => paths.includes(path) || isBelow(path, paths);
    const trees = this.files.filter(({ tree: { path } }) => asked(path) || paths.some((wanted) => isBelow(wanted, [path])));
    const steps: readonly Step[] = [...STEPS[way], 'merge'];
    const from = this.now();
    for (let looks = 1; ; looks++) {
      // All of it once; after that, what changes is noticed as it happens.
      const full = looks === 1;
      await this.fileLooks.run(() => this.look(trees, there, full));
      const copies = [...this.work(trees, 'both')].filter(
        (work) => steps.includes(work.step) && (paths.includes(pathOf(work)) || (asked(pathOf(work)) && !this.isAged(work))),
      );
      const free = (work: Work): boolean => !this.busy.has(pathOf(work));
      let left = copies.length - copies.filter(free).length;
      for (const batch of batches(copies.filter(free))) left += await this.carryOut(batch, there);
      await this.save(trees);
      if (left === 0) {
        if (this.now() - from > SLOW_MS) this.deps.log('info', 'hurried-slowly', { way, ms: this.now() - from, looks, last: copies.map(pathOf).slice(0, 5) });
        return;
      }
      // Written to, or on its way with the rest, just now.
      if (this.stopped || this.now() + 500 > from + withinMs) throw new Error(`${left} of ${copies.length} files not copied (${way})`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** Whether the directory (relative to home) is kept the same on both. */
  covers(dir: string): boolean {
    return this.files.some(({ tree }) => dir === tree.path || isBelow(dir, [tree.path]));
  }

  /** When the bridge's state was last the same on both machines. */
  completeAt(): number | undefined {
    return this.stateAt;
  }

  takeConflicts(): string[] {
    const paths = [...this.conflicts];
    this.conflicts.clear();
    return paths;
  }

  status(): SyncStatus {
    const count = (what: (both: Both) => number): number => this.files.reduce((sum, both) => sum + what(both), 0);
    const tooBig = count((both) => [...both.todo].filter((path) => isTooBig(both, path)).length);
    const unread = this.files.flatMap((both) => both.unread.map((dir) => join(both.tree.path, dir)));
    return {
      ...(this.stateAt === undefined ? {} : { stateAt: this.stateAt }),
      ...(this.filesAt === undefined ? {} : { filesAt: this.filesAt }),
      ...(this.fetchedAt === undefined ? {} : { fetchedAt: this.fetchedAt }),
      outstanding: count(({ todo }) => todo.size) - tooBig,
      tooBig,
      old: this.old.length,
      oldBytes: this.old.reduce((sum, work) => sum + toCopy(work), 0),
      stuck: this.files.flatMap((both) => [...both.failed.keys()].filter((path) => this.isStuck(both, path)).map((path) => join(both.tree.path, path))),
      ...(unread.length > 0 ? { unread } : {}),
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }

  // ---- state -------------------------------------------------------------

  /** True when whatever could go in the direction that counts now has gone there. */
  private async statePass(full = false): Promise<boolean> {
    const { here, there, onDuty } = this.deps;
    const startedAt = this.now();
    const way: Way = onDuty() ? 'push' : 'pull';
    const due = this.state.filter((both) => full || startedAt - both.lookedAt >= both.tree.state!);
    const open = await this.look(due, there, full);
    for (const { tree, problem, here: ours, there: theirs, agreed } of this.state) {
      if (problem) throw new Error(`${tree.name}: ${problem}`);
      if ((way === 'push' ? ours : theirs).size === 0 && agreed.size > 0) throw new Error(`${tree.name}: nothing left ${way === 'push' ? 'here' : 'there'}`);
    }
    const copy: Work[] = [];
    let same = true;
    for (const work of this.work(this.state, way)) {
      if (work.step === 'merge') await this.mergeState(work);
      else if (work.step !== 'wait' && (open || way === 'pull')) copy.push(work);
      // Pushing, a file of theirs that this machine knows nothing about does not matter.
      if (work.step === 'merge' || (work.step === 'wait' ? way === 'pull' : !open && way === 'push')) same = false;
    }
    if (copy.length > 0) {
      const rank = ({ path }: Work) => (STATE_ORDER.includes(path) ? STATE_ORDER.indexOf(path) : STATE_ORDER.length);
      copy.sort((a, b) => rank(a) - rank(b));
      const [from, to] = way === 'push' ? [here, there] : [there, here];
      const taken = await transfer(from, to, copy.map((work) => ({ path: pathOf(work) })), true);
      copy.forEach((work, i) => this.settle(work, taken[i]!.entry ?? undefined));
      // While duty stays where it is there is something every second or two.
      if (full && way === 'pull') this.deps.log('info', 'state-copied', { count: copy.length, files: copy.slice(0, 12).map(({ path }) => path) });
    }
    await this.save(this.state);
    if (same) {
      this.stateAt = startedAt;
      if (this.now() - this.markedAt >= this.every.markMs) {
        await this.deps.mark(startedAt, this.filesAt !== undefined, this.old.length);
        this.markedAt = this.now();
      }
    }
    return open || way === 'pull';
  }

  private async mergeState(work: Work): Promise<void> {
    const { here, there } = this.deps;
    const path = pathOf(work);
    const [ours, theirs] = await Promise.all([single(await here.give([{ path }])), single(await there.give([{ path }]))]);
    if (!ours.entry || !theirs.entry) return;
    // Until this machine is on duty again the copies stay different, and every change over there is merged anew.
    const beforeFile = join(this.deps.dir, `merged-${path.replaceAll('/', '_')}`);
    const before = await readFile(beforeFile, 'utf8').catch(() => undefined);
    const text = theirs.data.toString('utf8');
    const merged = mergeState(basename(path), ours.data.toString('utf8'), text, this.stateAt ?? 0, before);
    this.deps.log('info', 'state-merged', { path, added: merged !== undefined });
    await this.put(join(TRASH, datedName(path)), ours.data, ours.entry);
    // With what only we knew it is newer than theirs, and goes there once this machine is on duty.
    const [taken] = await this.put(path, merged === undefined ? theirs.data : Buffer.from(merged), theirs.entry, merged === undefined ? {} : { at: this.now() });
    if (merged !== undefined) await writeFileAtomic(beforeFile, text);
    work.both.here.set(work.path, taken!.entry!);
    work.both.agreed.set(work.path, theirs.entry);
  }

  // ---- files -------------------------------------------------------------

  /** True when nothing recent is outstanding. `only`: leave what goes the other way for later. */
  private async filePass(full = false, only?: 'push' | 'pull'): Promise<boolean> {
    const there = this.deps.thereForFiles ?? this.deps.there;
    const startedAt = this.now();
    const open = await this.fileLooks.run(() => this.look(this.files, there, full));
    const readable = this.files.filter(({ problem }) => !problem);
    for (const both of readable) this.distrust(both);
    const recent: Work[] = [];
    const old: Work[] = [];
    let waiting = 0;
    for (const work of this.work(readable, 'both')) {
      if (this.isStuck(work.both, work.path)) continue;
      if (this.busy.has(pathOf(work))) waiting++;
      else if (!open && (work.step === 'push' || work.step === 'drop-there')) waiting++;
      else (this.isOld(work) ? old : recent).push(work);
    }
    await this.save(this.files);
    this.old = inOrder(old, (work) => changedAt(work) + (isUseful(work) ? Number.MAX_SAFE_INTEGER / 2 : 0));
    let failed = 0;
    const run = async (batch: Work[]) => (failed += await this.carryOut(batch));
    // Changing over there is little time: one big file must not keep all the small ones.
    const wanted = only ? inOrder(recent, (work) => -toCopy(work), false) : inOrder(recent);
    const some = (...steps: Step[]) => batches(wanted.filter(({ step }) => steps.includes(step)));
    await Promise.all(only ? [inTurn(some(...STEPS[only], 'merge'), run)] : [inTurn(some(...STEPS.pull, 'merge'), run), inTurn(some(...STEPS.push), run)]);
    await this.save(this.files);
    if (!only) this.drainOld();
    // But for files that did not work out, which are known by name (`status`).
    if (only !== 'push') this.fetchedAt = startedAt;
    if (failed > 0 || readable.length < this.files.length) return false;
    if (only !== 'pull' && waiting > 0) return false;
    if (!only) this.filesAt = startedAt;
    return true;
  }

  /** A side that has nothing left, or suddenly lacks a good part, lost its files rather than deleted them: give them back. */
  private distrust(both: Both): void {
    const { agreed, here, there, todo, unread } = both;
    if (agreed.size === 0 || both.tree.spool) return;
    const gone = (side: Map<string, Entry>, other: Map<string, Entry>): string[] =>
      [...todo].filter((path) => !side.has(path) && agreed.get(path) && sameEntry(other.get(path), agreed.get(path)));
    const lost = (there.size === 0 || here.size === 0 ? [...agreed.paths()] : gone(there, here)).filter((path) => !isBelow(path, unread));
    if (there.size > 0 && here.size > 0 && lost.length <= Math.max(MANY, agreed.size / 20)) return;
    this.deps.log('warn', 'files-lost', { tree: both.tree.name, where: here.size === 0 ? 'here' : 'there', count: lost.length });
    for (const path of lost) {
      agreed.set(path, undefined);
      todo.add(path);
    }
  }

  /** What is big or old waits for a quiet moment, one batch at a time with a pause after it as long as it took. */
  private drainOld(): void {
    this.drainingOld ??= (async () => {
      while (!this.stopped && this.old.length > 0) {
        const next = this.old.map((work) => this.again(work)).filter((work) => work !== undefined);
        const [batch] = batches(next);
        if (!batch) return;
        this.old = next.slice(batch.length);
        const startedAt = performance.now();
        await this.carryOut(batch);
        await this.save(this.files);
        await this.pause(Math.min(performance.now() - startedAt, 30_000));
      }
    })()
      .catch((err: unknown) => this.deps.log('warn', 'old-files-failed', { err: String(err) }))
      .finally(() => (this.drainingOld = undefined));
  }

  /** May wait: old, or big. */
  private isOld(work: Work): boolean {
    const { both, path, step } = work;
    if (step === 'drop-here' || step === 'drop-there') return false;
    const links = [both.here.get(path), both.there.get(path)].some((entry) => entry && isLink(entry));
    return !links && (this.isAged(work) || toCopy(work) > BIG);
  }

  private isAged(work: Work): boolean {
    return !work.both.tree.vital && this.now() - changedAt(work) > RECENT_MS;
  }

  /** The same file looked at once more; `undefined`: nothing to do any more. */
  private again({ both, path }: Work): Work | undefined {
    if (this.busy.has(join(both.tree.path, path)) || this.isStuck(both, path)) return undefined;
    const step = decide(both.here.get(path), both.there.get(path), both.agreed.get(path), 'both');
    return step === 'same' || step === 'wait' ? undefined : { both, path, step };
  }

  /** All of one step. Returns how many did not work out; rejects when the other side is out of reach. */
  private async carryOut(batch: Work[], there = this.deps.thereForFiles ?? this.deps.there): Promise<number> {
    const paths = batch.map(pathOf);
    for (const path of paths) this.busy.add(path);
    try {
      return await this.carryOutOne(batch, paths, there);
    } catch (err) {
      // Changed or taken into use just now: looked at again next time.
      if (err instanceof RefusedError) return batch.length;
      if (!isAboutFiles(err)) throw err;
      if (batch.length === 1) {
        this.noteFailure(batch[0]!, String(err));
        return 1;
      }
    } finally {
      for (const path of paths) this.busy.delete(path);
    }
    // One of them is the reason, and the others are not to wait for it.
    let failed = 0;
    for (const work of batch) failed += await this.carryOut([work], there);
    return failed;
  }

  private async carryOutOne(batch: Work[], paths: string[], there: SyncSide): Promise<number> {
    const { here } = this.deps;
    switch (batch[0]!.step) {
      case 'push':
        return this.copy(batch, here, there);
      case 'pull':
        return this.copy(batch, there, here);
      case 'drop-there':
      case 'drop-here':
        await this.discard(batch, paths, batch[0]!.step === 'drop-here' ? here : there);
        return 0;
      case 'merge': {
        let failed = 0;
        for (const work of batch) failed += await this.merge(work, here, there);
        return failed;
      }
      default:
        return 0;
    }
  }

  private async copy(batch: Work[], from: SyncSide, to: SyncSide): Promise<number> {
    const wanted = batch.map((work) => {
      const { both, path, step } = work;
      const old = (step === 'push' ? both.there : both.here).get(path);
      const from = work.from ?? (old && old[0] > 0 && GROWS.test(path) && !both.whole.has(path) ? old[0] : undefined);
      return { path: pathOf(work), over: old ?? null, ...(from ? { from } : {}) };
    });
    const taken = await transfer(from, to, wanted, false, this.underWay);
    let failed = 0;
    batch.forEach((work, i) => {
      const { entry, problem } = taken[i] ?? ({ problem: 'missing' } as Partial<Taken>);
      if (!problem && entry) {
        work.both.whole.delete(work.path);
        this.settle(work, entry);
        return;
      }
      failed++;
      if (problem === 'differs') work.both.whole.add(work.path);
      // What was `changed` looks different next time. If not, there is something about it that nobody sees.
      else if (problem !== 'in-use') this.noteFailure(work, problem);
    });
    return failed;
  }

  private async discard(batch: Work[], paths: string[], side: SyncSide): Promise<void> {
    await side.discard(paths, batch.map(({ both, path, step }) => (step === 'drop-here' ? both.here : both.there).get(path) ?? null));
    for (const work of batch) this.settle(work, undefined);
  }

  private noteFailure({ both, path, step }: Work, problem: string | undefined): void {
    const [here, there] = [both.here.get(path), both.there.get(path)];
    const before = both.failed.get(path);
    const times = before && sameEntry(before.here, here) && sameEntry(before.there, there) ? before.times + 1 : 1;
    both.failed.set(path, { here, there, times });
    if (times === TRIES) this.deps.log('warn', 'copy-failed', { path: join(both.tree.path, path), step, problem });
  }

  private isStuck(both: Both, path: string): boolean {
    const failure = both.failed.get(path);
    return failure !== undefined && failure.times >= TRIES && sameEntry(failure.here, both.here.get(path)) && sameEntry(failure.there, both.there.get(path));
  }

  /** Changed on both sides: one counts, the other is set aside. Returns how many did not work out. */
  private async merge(work: Work, here: SyncSide, there: SyncSide): Promise<number> {
    const { both, path } = work;
    const full = pathOf(work);
    const [ours, theirs] = [both.here.get(path)!, both.there.get(path)!];
    const agreed = both.agreed.get(path);
    const files = !isLink(ours) && !isLink(theirs);
    if (files && ours[0] === theirs[0] && (await sameContent(here, there, full))) {
      await here.touch(full, theirs);
      this.settle(work, theirs);
      return 0;
    }
    if (files && basename(path) === 'MEMORY.md') {
      const [mine, other] = await Promise.all([this.read(here, full), this.read(there, full)]);
      if (!mine.entry || !other.entry) return 1;
      const text = mergeLines(mine.data.toString('utf8'), other.data.toString('utf8'));
      const [taken] = await this.put(full, Buffer.from(text), ours, { at: this.now(), over: ours });
      both.here.set(path, taken!.entry!);
      both.agreed.set(path, theirs);
      return this.copy([{ both, path, step: 'push' }], here, there);
    }
    const grows = files && GROWS.test(path);
    /** Up to here they are the same. */
    const shared = grows ? await sharedStart(here, there, full, [Math.min(ours[0], theirs[0]), agreed?.[0] ?? 0]) : 0;
    const oursWins =
      // One is only behind.
      (shared > 0 && shared === theirs[0]) ||
      (!(shared > 0 && shared === ours[0]) &&
        // A conversation went on where someone was on duty. The clock does not tell: woken up, this machine may still have written a line.
        !(grows && !this.deps.onDuty()) &&
        // Never the same before: this machine's word counts.
        (!agreed || (ours[1] >= theirs[1] && !isLink(theirs))));
    const loses = oursWins ? theirs : ours;
    if (files && loses[0] > shared) {
      if (!(await this.keep(oursWins ? there : here, full, shared))) return 1;
      // The last lines of a cut-off conversation are kept, but nothing anyone has to look at.
      if (agreed && !grows) this.conflicts.add(`~/${full}`);
    }
    if (loses[0] !== shared) this.deps.log('info', 'changed-on-both', { path: full, kept: oursWins ? 'here' : 'there' });
    // As if only the other one had been changed. A conversation in two versions still has to be known by what they share.
    if (shared === 0 || shared === loses[0]) both.agreed.set(path, loses);
    if (grows && shared === 0) both.whole.add(path);
    const copy: Work = { both, path, step: oursWins ? 'push' : 'pull', ...(shared > 0 ? { from: shared } : {}) };
    return oursWins ? this.copy([copy], here, there) : this.copy([copy], there, here);
  }

  /** Puts what follows the first `from` bytes among the conflicts, a piece at a time: a log can be larger than memory should have to hold. `false`: the file is gone. */
  private async keep(side: SyncSide, path: string, from: number): Promise<boolean> {
    const stream = await side.give([{ path, ...(from > 0 ? { from } : {}) }]);
    this.underWay.add(stream);
    let kept = false;
    try {
      await unpack(stream, async ({ entry, problem, from: start = 0 }, body) => {
        if (problem) throw new Error(problem);
        if (!entry) return;
        const copy: Entry = [entry[0] - start, entry[1], entry[2]];
        const packed = pack(
          (async function* () {
            yield { path: join(CONFLICTS, datedName(path)), entry: copy, body };
          })(),
        );
        try {
          await this.deps.here.take(packed, true);
        } finally {
          packed.destroy();
        }
        kept = true;
      });
    } finally {
      this.underWay.delete(stream);
      stream.destroy();
    }
    return kept;
  }

  /** The whole of one small file. */
  private async read(side: SyncSide, path: string): Promise<{ entry: Entry | null; data: Buffer }> {
    const stream = await side.give([{ path }]);
    this.underWay.add(stream);
    try {
      return await single(stream);
    } finally {
      this.underWay.delete(stream);
    }
  }

  // ---- both kinds --------------------------------------------------------

  /** Asks both sides what is new. Returns whether the other one lets its files be changed. */
  private async look(trees: Both[], there: SyncSide, full: boolean): Promise<boolean> {
    const ask = (since: (both: Both) => string | undefined) =>
      trees.map((both) => ({ spec: both.spec, ...(since(both) ? { since: since(both) } : {}), ...(full ? { full } : {}) }));
    const lookedAt = this.now();
    const settled = new Set<string>();
    this.looks.add(settled);
    const [ours, theirs] = await Promise.all([this.deps.here.look(ask((b) => b.sinceHere)), there.look(ask((b) => b.sinceThere))]).finally(() =>
      this.looks.delete(settled),
    );
    trees.forEach((both, i) => {
      const [mine, other] = [ours.trees[i]!, theirs.trees[i]!];
      const unread = 'error' in mine || 'error' in other ? both.unread : [...new Set([...(mine.unread ?? []), ...(other.unread ?? [])])];
      if (unread.length > 0 && unread.join() !== both.unread.join()) this.deps.log('warn', 'dirs-unreadable', { tree: both.tree.name, dirs: unread.slice(0, 12) });
      both.unread = unread;
      const problem =
        'error' in mine
          ? `here: ${mine.error}`
          : 'error' in other
            ? `there: ${other.error}`
            : // State is copied all at once or not at all.
              both.tree.state !== undefined && unread.length > 0
              ? `cannot read ${unread.join()}`
              : undefined;
      if (problem && problem !== both.problem) this.deps.log('warn', 'tree-unreadable', { tree: both.tree.name, problem });
      both.problem = problem;
      if (problem) return;
      both.lookedAt = lookedAt;
      const first = both.sinceHere === undefined || both.sinceThere === undefined;
      const meanwhile = (path: string): boolean => settled.has(join(both.tree.path, path));
      both.sinceHere = apply(mine as Changes, both.here, both.todo, meanwhile);
      both.sinceThere = apply(other as Changes, both.there, both.todo, meanwhile);
      // Gone from both since the journal was written.
      if (first) for (const path of both.agreed.paths()) if (!both.here.has(path) && !both.there.has(path)) both.todo.add(path);
    });
    return theirs.open;
  }

  /** What is different, settling on the way what is not. */
  private *work(trees: Both[], way: Way): Generator<Work> {
    for (const both of trees) {
      for (const path of both.todo) {
        if (isBelow(path, both.unread)) continue;
        const step = decide(both.here.get(path), both.there.get(path), both.agreed.get(path), way);
        if (step === 'same') {
          both.agreed.set(path, both.here.get(path));
          both.todo.delete(path);
        } else if (!isTooBig(both, path)) yield { both, path, step };
      }
    }
  }

  /** Both sides have `entry` now. Anything that happened to the file since shows at the next look. */
  private settle({ both, path }: Work, entry: Entry | undefined): void {
    for (const settled of this.looks) settled.add(join(both.tree.path, path));
    for (const side of [both.here, both.there]) {
      if (entry) side.set(path, entry);
      else side.delete(path);
    }
    both.agreed.set(path, entry);
    both.todo.delete(path);
    both.failed.delete(path);
  }

  private put(path: string, data: Buffer, like: Entry, { at, over }: { at?: number; over?: Entry } = {}): Promise<Taken[]> {
    const entry: Entry = [data.length, at ?? like[1], like[2]];
    return this.deps.here.take(
      pack(
        (async function* () {
          yield { path, entry, ...(over ? { over } : {}), body: Readable.from([data]) as AsyncIterable<Buffer> };
        })(),
      ),
      true,
    );
  }

  private async save(trees: Both[]): Promise<void> {
    for (const { agreed } of trees) await agreed.save();
  }

  private repeat(everyMs: number, pass: () => Promise<boolean>): void {
    const next = (ms: number) => {
      if (this.stopped) return;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        pass().then(
          () => {
            if (this.problem) this.deps.log('info', 'sync-back');
            this.problem = undefined;
            next(everyMs);
          },
          (err: unknown) => {
            // Once per outage, not once per try.
            if (!this.problem) this.deps.log('warn', 'sync-failed', { err: String(err) });
            this.problem = String(err);
            next(this.every.retryMs);
          },
        );
      }, ms);
      this.timers.add(timer);
    };
    next(0);
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        resolve();
      }, ms);
      this.timers.add(timer);
    });
  }
}

const pathOf = ({ both, path }: Work): string => join(both.tree.path, path);
/** The other machine answered, or the disk here did: nothing is wrong with the connection. */
const isAboutFiles = (err: unknown): boolean => err instanceof AnsweredError || typeof (err as NodeJS.ErrnoException).path === 'string';
const isTooBig = ({ tree, here, there }: Both, path: string): boolean =>
  tree.max !== undefined && Math.max(here.get(path)?.[0] ?? 0, there.get(path)?.[0] ?? 0) > tree.max;

/**
 * Returns where the next look goes on from. `meanwhile`: copied or removed by
 * ourselves while the question was on its way, so the answer may be about the
 * time before. If it says anything new, that is no news, least of all that
 * the file is gone: ask from the beginning next time.
 */
function apply(changes: Changes, side: Map<string, Entry>, todo: Set<string>, meanwhile: (path: string) => boolean): string | undefined {
  let doubtful = false;
  const found = (path: string, entry: Entry | undefined): void => {
    if (sameEntry(side.get(path), entry) && side.has(path) === (entry !== undefined)) return;
    if (meanwhile(path)) return void (doubtful = true);
    if (entry) side.set(path, entry);
    else side.delete(path);
    todo.add(path);
  };
  if (changes.full) for (const path of [...side.keys()]) if (!(path in changes.entries)) found(path, undefined);
  for (const [path, entry] of Object.entries(changes.entries)) found(path, entry ?? undefined);
  return doubtful ? undefined : changes.token;
}

async function transfer(
  from: SyncSide,
  to: SyncSide,
  wanted: Wanted[],
  together?: boolean,
  underWay?: Set<Readable>,
): Promise<Taken[]> {
  const stream = await from.give(wanted);
  underWay?.add(stream);
  try {
    return await to.take(stream, together);
  } finally {
    underWay?.delete(stream);
    // Not read to the end if `to` gave up: the file it was at is still open.
    stream.destroy();
  }
}

async function sameContent(here: SyncSide, there: SyncSide, path: string, bytes?: number): Promise<boolean> {
  const [ours, theirs] = await Promise.all([here.hash(path, bytes), there.hash(path, bytes)]);
  return ours === theirs;
}

/** The longest of these beginnings that is the same on both. */
async function sharedStart(here: SyncSide, there: SyncSide, path: string, lengths: number[]): Promise<number> {
  for (const bytes of lengths) if (bytes > 0 && (await sameContent(here, there, path, bytes))) return bytes;
  return 0;
}

const isUseful = (work: Work): boolean => USEFUL.test(work.path) && toCopy(work) <= SMALL;
const changedAt = ({ both, path }: Work): number => Math.max(both.here.get(path)?.[1] ?? 0, both.there.get(path)?.[1] ?? 0);
/** How much goes over the line, more or less. */
const toCopy = ({ both, path, step }: Work): number => {
  const [ours, theirs] = [both.here, both.there].map((side) => Math.max(side.get(path)?.[0] ?? 0, 0)) as [number, number];
  const adds = GROWS.test(path) && !both.whole.has(path);
  if (step === 'push') return adds && theirs <= ours ? ours - theirs : ours;
  if (step === 'pull') return adds && ours <= theirs ? theirs - ours : theirs;
  if (step === 'merge') return ours + theirs - (adds ? 2 * Math.min(both.agreed.get(path)?.[0] ?? 0, ours, theirs) : 0);
  return 0;
};
/** What the other machine cannot do without, then the newest. */
const inOrder = (list: Work[], first: (work: Work) => number = changedAt, vitalFirst = true): Work[] =>
  list
    .map((work) => ({ work, vital: vitalFirst && work.both.tree.vital ? 1 : 0, rank: first(work) }))
    .sort((a, b) => b.vital - a.vital || b.rank - a.rank)
    .map(({ work }) => work);

/** Neighbours with the same step, up to a size worth one request. */
function* batches(list: Work[]): Generator<Work[]> {
  let batch: Work[] = [];
  let bytes = 0;
  for (const work of list) {
    const size = toCopy(work);
    // One that has to be compared first is on its own: whatever goes wrong with it is only about it.
    if (batch.length > 0 && (work.step === 'merge' || batch[0]!.step !== work.step || batch.length >= BATCH_FILES || bytes + size > BATCH_BYTES)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(work);
    bytes += size;
  }
  if (batch.length > 0) yield batch;
}

/** A file that changed just while it was copied is no reason to give up. */
async function severalTimes(pass: (first: boolean) => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 5; i++) if (await pass(i === 0)) return true;
  return false;
}

async function inTurn<T>(items: Iterable<T>, run: (item: T) => Promise<unknown>): Promise<void> {
  for (const item of items) await run(item);
}

/** One after the other, whatever became of the one before. */
class Serial {
  private last: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.last.catch(() => {}).then(work);
    this.last = next;
    return next;
  }
}
