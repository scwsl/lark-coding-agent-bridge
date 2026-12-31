import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClaudeElsewhere, Placed, RemotePlace } from '../../agent/claude/elsewhere';
import type { AgentRunOptions, RunPlacement } from '../../agent/types';
import { log } from '../../core/logger';
import { writeFileAtomicSync } from '../../platform/atomic-write';
import { ALONE_NOTE, awayPrompt, homePrompt, treePrompt } from './prompts';
import type { Trip } from './sent';
import { branchesOf, subjectOf } from './trees';

/** `runs` in the primary's `ha.json`. */
export interface RunRules {
  /** Without it a run goes to the other machine only when asked for by name, and stays there with its conversation. */
  auto: boolean;
  /** So many runs at work on this machine, and it is full: a new conversation goes to the other one. */
  busy: number;
  /** The other machine gets no more than this at a time. */
  max: number;
  /** Words that tell of something only this machine has. */
  here: string[];
  /** Words that tell of work this machine does better, e.g. for its network: only goes over when this one is full. */
  first?: string[];
  /** Words that tell of work for the other machine, even with nothing going on here. */
  there: string[];
  /** What to know when a conversation comes back, e.g. how to get at code that was not committed over there. */
  note?: string;
}

export interface Situation {
  /** Absent: this is not a run that may leave. */
  placement?: RunPlacement;
  /** Where its conversation was last; absent for a new one. */
  was?: 'here' | 'there';
  /** The only machine that has the branch checked out it is about. */
  tree?: 'here' | 'there';
  /** …and that was said by an earlier message, not by this one. */
  implied?: boolean;
  /** Why the other machine takes nothing. */
  why?: string;
  /** Why it takes no new conversations. */
  full?: string;
  /** How many runs are at work on this machine, and on the other one. */
  here: number;
  there: number;
}

/** `note`: shown to the user, who would otherwise wonder. */
export function decide(rules: RunRules, { placement, was, tree, implied, why, full: crowded, here, there }: Situation): { to: 'here' | 'there'; note?: string } {
  if (!placement) return { to: 'here' };
  const full = there >= rules.max ? `那边已经有 ${there} 个任务` : crowded;
  if (placement.wanted === 'there') {
    const not = why ?? (was === 'there' ? undefined : full);
    return not ? { to: 'here', note: `从机现在接不了（${not}），这条在主机处理` } : { to: 'there' };
  }
  if (placement.wanted === 'here') return { to: 'here' };
  const room = here < rules.busy;
  const kind = kindOf(rules, placement.text);
  // Two copies of one branch, each with its own changes, are worse than a full or slower machine.
  if (tree && kind !== 'here' && !(implied && kind === 'first')) {
    if (tree === 'here') return { to: 'here', ...(was === 'there' ? { note: '要改的工作区在主机，改在主机处理' } : {}) };
    if (rules.auto || was === 'there') return why ? { to: 'here', note: `工作区在从机，但从机现在接不了（${why}），由主机接过来做` } : { to: 'there' };
  }
  if (was === 'there') {
    if (why) return { to: 'here', note: `从机现在接不了（${why}），改在主机处理` };
    if (kind === 'here') return { to: 'here', note: '这条要用主机上才有的资源，改在主机处理' };
    return kind === 'first' && room ? { to: 'here', note: '排查和查数在主机上更快，改在主机处理' } : { to: 'there' };
  }
  if (was === 'here' || !rules.auto || why || full || kind === 'here') return { to: 'here' };
  if (!room) return { to: 'there' };
  return { to: kind === 'there' ? 'there' : 'here' };
}

/**
 * The first line says what is wanted; what follows is often background (a
 * task handed over with its findings, paths, forwarded messages) and only
 * counts when the first line tells nothing.
 */
function kindOf(rules: RunRules, text: string): 'here' | 'first' | 'there' | undefined {
  const whole = text.trim().toLowerCase();
  for (const part of [whole.split('\n', 1)[0]!, whole]) {
    for (const kind of ['here', 'first', 'there'] as const) {
      if (rules[kind]?.some((word) => part.includes(word.toLowerCase()))) return kind;
    }
  }
  return undefined;
}

/** A conversation not heard of for this long: where it was does not matter any more. */
const KEEP_MS = 14 * 24 * 3_600_000;

/** How a conversation was last continued on the standby: for the primary, or by the standby on duty. */
export type Away = 'hosted' | 'alone';

/** Something to remember of every conversation. The file is part of the bot's state and goes from machine to machine with it, so it is read anew every time. */
class PerSession<T extends object> {
  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {}

  protected entry(sessionId: string): T | undefined {
    return this.read()[sessionId];
  }

  protected put(sessionId: string, entry: T): void {
    const now = this.now();
    const kept = Object.entries(this.read()).filter(([, { at }]) => now - at <= KEEP_MS);
    this.write({ ...Object.fromEntries(kept), [sessionId]: { ...entry, at: now } });
  }

  delete(sessionId: string): void {
    const { [sessionId]: known, ...others } = this.read();
    if (known) this.write(others);
  }

  private read(): Record<string, T & { at: number }> {
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, T & { at: number }>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('ha', 'placements-unreadable', { err: String(err) });
      return {};
    }
  }

  private write(all: Record<string, T & { at: number }>): void {
    try {
      writeFileAtomicSync(this.path, JSON.stringify(all));
    } catch (err) {
      log.warn('ha', 'placements-not-saved', { err: String(err) });
    }
  }
}

/** Which conversations were last continued on the standby. */
export class Placements extends PerSession<{ as: Away }> {
  get(sessionId: string): Away | undefined {
    return this.entry(sessionId)?.as;
  }

  set(sessionId: string, as: Away): void {
    this.put(sessionId, { as });
  }
}

/** What each conversation was last said to be about (trees.ts): the next message often is just "go on". */
export class Subjects extends PerSession<{ names: string[] }> {
  get(sessionId: string): string[] {
    return this.entry(sessionId)?.names ?? [];
  }

  set(sessionId: string, names: string[]): void {
    this.put(sessionId, { names });
  }
}

/**
 * For a machine that keeps its runs to itself: the standby on duty (`note`:
 * what holds there), or a primary that sends nothing over. Conversations that
 * come from the other machine are told.
 */
export class Staying implements ClaudeElsewhere {
  constructor(
    private readonly placements: Placements,
    private readonly standby?: { note?: string },
  ) {}

  async place({ sessionId, prompt }: AgentRunOptions): Promise<Placed> {
    const { placements, standby } = this;
    const was = sessionId ? placements.get(sessionId) : undefined;
    if (standby) {
      const note = [...(standby.note ? [standby.note] : []), ALONE_NOTE].join('\n\n');
      return {
        ...(sessionId && was !== 'alone' ? { prompt: awayPrompt(prompt, note) } : {}),
        onSession: (id) => {
          if (placements.get(id) !== 'alone') placements.set(id, 'alone');
        },
      };
    }
    if (!was) return {};
    placements.delete(sessionId!);
    return { prompt: homePrompt(prompt) };
  }
}

export interface PlacingDeps {
  rules: RunRules;
  sent: {
    why(): string | undefined;
    full(): string | undefined;
    readonly count: number;
    settled(sessionId: string): Promise<void>;
    place(trip: Pick<Trip, 'moved' | 'away'>): RemotePlace;
  };
  placements: Placements;
  subjects: Subjects;
  /** Branches checked out on either machine. */
  trees(): Promise<{ here: readonly string[]; there: readonly string[] }>;
  /** Runs at work, wherever they are. */
  active(): number;
  /** The directory is kept the same on both machines. */
  covers(dir: string): boolean;
  /** What a run starts from, or has left. */
  files: {
    /** Of one conversation, or what every new one starts with. */
    session(sessionId: string | undefined, cwd: string): string[];
    /** What people sent along. */
    sent: string[];
  };
  /** Copy these at once. Rejects when not all of it got there in time. */
  hurry(way: 'push' | 'pull', paths: string[], withinMs: number): Promise<void>;
}

interface About {
  /** Said by the message itself. */
  named: string[];
  /** Branches for it, on this machine and on the other one. */
  here: string[];
  there: string[];
}

const PUSH_MS = 30_000;
const PULL_MS = 60_000;

/** Settles for every run which machine it goes to, and sees to it that what it needs is there. */
export class Placing implements ClaudeElsewhere {
  /** On their way, and not counted anywhere yet. */
  private leaving = 0;

  constructor(private readonly deps: PlacingDeps) {}

  async place(opts: AgentRunOptions): Promise<Placed> {
    const { subjects } = this.deps;
    const about = await this.about(opts);
    const placed = await this.settle(opts, about);
    const { named } = about;
    if (named.length === 0) return placed;
    const onSession = (id: string): void => {
      if (subjects.get(id).join() !== named.join()) subjects.set(id, named);
    };
    return { ...placed, onSession };
  }

  /** What the message is about, and where the branches for it are. */
  private async about({ sessionId, placement }: AgentRunOptions): Promise<About> {
    if (!placement) return { named: [], here: [], there: [] };
    const { here, there } = await this.deps.trees();
    const named = subjectOf(placement.text, [...here, ...there]);
    const subject = named.length === 0 && sessionId ? this.deps.subjects.get(sessionId) : named;
    return { named, here: branchesOf(subject, here), there: branchesOf(subject, there) };
  }

  private async settle(opts: AgentRunOptions, about: About): Promise<Placed> {
    const { rules, sent, placements } = this.deps;
    const { sessionId, cwd } = opts;
    const tree = about.here.length > 0 === about.there.length > 0 ? undefined : about.here.length > 0 ? 'here' : 'there';
    const away = sessionId ? placements.get(sessionId) : undefined;
    const was = sessionId ? (away === 'hosted' ? 'there' : 'here') : undefined;
    // Somebody else's run is held to its limits by this machine; a run of the owner has none.
    const placement = opts.guard || opts.approvals ? undefined : opts.placement;
    const why = cwd && this.deps.covers(cwd) ? sent.why() : '工作目录没有同步';
    const full = sent.full();
    const there = sent.count + this.leaving;
    const decision = decide(rules, {
      ...(placement ? { placement } : {}),
      ...(was ? { was } : {}),
      ...(tree ? { tree, implied: about.named.length === 0 } : {}),
      ...(why ? { why } : {}),
      ...(full ? { full } : {}),
      here: Math.max(0, this.deps.active() - sent.count),
      there,
    });
    let { note } = decision;
    if (decision.to === 'there') {
      this.leaving++;
      const startedAt = Date.now();
      try {
        if (sessionId) await sent.settled(sessionId);
        const files = [...this.deps.files.session(was === 'there' ? undefined : sessionId, cwd!), cwd!, ...this.deps.files.sent];
        placement?.onCopy?.('push');
        const problem = await this.copy('push', files, PUSH_MS);
        // Where the conversation already is, it goes on with what is there.
        if (!problem || was === 'there') {
          log.info('ha', 'run-placed', { runId: opts.runId, was, ms: Date.now() - startedAt, ...(problem ? { problem } : {}) });
          return { there: sent.place({ moved: was === 'here', away: away !== undefined }) };
        }
        log.warn('ha', 'run-not-placed', { runId: opts.runId, problem });
        if (placement?.wanted) note = '需要的文件没能及时传到从机，这条在主机处理';
      } finally {
        this.leaving--;
      }
    }
    const shown = note ? { note } : {};
    const elsewhere = placement !== undefined && tree === 'there';
    if (!sessionId || !away) return { ...shown, ...(elsewhere ? { prompt: treePrompt(opts.prompt, about.there, rules.note) } : {}) };
    // What the standby did while it was on duty itself has come back with the duty.
    if (away === 'hosted') {
      await sent.settled(sessionId);
      placement?.onCopy?.('pull');
      const problem = await this.copy('pull', [...this.deps.files.session(sessionId, cwd ?? ''), ...(cwd ? [cwd] : [])], PULL_MS);
      if (problem) log.warn('ha', 'run-moved-without-files', { runId: opts.runId, problem });
    }
    placements.delete(sessionId);
    return { ...shown, prompt: homePrompt(elsewhere ? treePrompt(opts.prompt, about.there) : opts.prompt, rules.note) };
  }

  /** A single big file is not given up halfway by itself: whoever waits for it may still go on. */
  private async copy(way: 'push' | 'pull', paths: string[], withinMs: number): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`not done after ${withinMs / 1000} s`)), withinMs + 2_000);
    });
    try {
      await Promise.race([this.deps.hurry(way, paths, withinMs), late]);
      return undefined;
    } catch (err) {
      return String(err);
    } finally {
      clearTimeout(timer);
    }
  }
}

export const placementsPath = (profileDir: string): string => join(profileDir, 'ha-placements.json');
