import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClaudeElsewhere, Placed, RemotePlace } from '../../agent/claude/elsewhere';
import type { AgentRunOptions, RunPlacement } from '../../agent/types';
import { log } from '../../core/logger';
import { writeFileAtomicSync } from '../../platform/atomic-write';
import { movedPrompt } from './prompts';

/** `runs` in the primary's `ha.json`. */
export interface RunRules {
  /** Without it a run goes to the other machine only when asked for by name, and stays there with its conversation. */
  auto: boolean;
  /** So many runs at work on this machine, and a new conversation goes to the other one. */
  busy: number;
  /** The other machine gets no more than this at a time. */
  max: number;
  /** Words that tell of something only this machine has. */
  here: string[];
  /** Words that tell of long work: rather over there. */
  there: string[];
}

export interface Situation {
  /** Absent: this is not a run that may leave. */
  placement?: RunPlacement;
  /** Where its conversation was last; absent for a new one. */
  was?: 'here' | 'there';
  /** Why the other machine takes nothing. */
  why?: string;
  /** How many runs are at work on this machine, and on the other one. */
  here: number;
  there: number;
}

/** `note`: shown to the user, who would otherwise wonder. */
export function decide(rules: RunRules, { placement, was, why, here, there }: Situation): { to: 'here' | 'there'; note?: string } {
  if (!placement) return { to: 'here' };
  const full = there >= rules.max ? `那边已经有 ${there} 个任务` : undefined;
  if (placement.wanted === 'there') {
    const not = why ?? (was === 'there' ? undefined : full);
    return not ? { to: 'here', note: `从机现在接不了（${not}），这条在主机处理` } : { to: 'there' };
  }
  if (placement.wanted === 'here') return { to: 'here' };
  const text = placement.text.toLowerCase();
  const tellsOf = (words: readonly string[]): boolean => words.some((word) => text.includes(word.toLowerCase()));
  if (was === 'there') {
    if (why) return { to: 'here', note: `从机现在接不了（${why}），改在主机处理` };
    return tellsOf(rules.here) ? { to: 'here', note: '这条要用主机上才有的资源，改在主机处理' } : { to: 'there' };
  }
  if (was === 'here' || !rules.auto || why || full || tellsOf(rules.here)) return { to: 'here' };
  return { to: tellsOf(rules.there) || here >= rules.busy ? 'there' : 'here' };
}

/** A conversation not heard of for this long: where it was does not matter any more. */
const KEEP_MS = 14 * 24 * 3_600_000;

/** Which conversations were last continued on the other machine. */
export class Placements {
  private readonly there: Map<string, number>;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {
    let read: Record<string, number> = {};
    try {
      read = JSON.parse(readFileSync(path, 'utf8')) as Record<string, number>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('ha', 'placements-unreadable', { err: String(err) });
    }
    this.there = new Map(Object.entries(read));
  }

  has(sessionId: string): boolean {
    return this.there.has(sessionId);
  }

  add(sessionId: string): void {
    const now = this.now();
    for (const [id, at] of this.there) if (now - at > KEEP_MS) this.there.delete(id);
    this.there.set(sessionId, now);
    this.save();
  }

  delete(sessionId: string): void {
    if (this.there.delete(sessionId)) this.save();
  }

  private save(): void {
    try {
      writeFileAtomicSync(this.path, JSON.stringify(Object.fromEntries(this.there)));
    } catch (err) {
      log.warn('ha', 'placements-not-saved', { err: String(err) });
    }
  }
}

export interface PlacingDeps {
  rules: RunRules;
  sent: {
    why(): string | undefined;
    readonly count: number;
    settled(sessionId: string): Promise<void>;
    place(): RemotePlace;
  };
  placements: Placements;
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

const PUSH_MS = 30_000;
const PULL_MS = 60_000;

/** Settles for every run which machine it goes to, and sees to it that what it needs is there. */
export class Placing implements ClaudeElsewhere {
  /** On their way, and not counted anywhere yet. */
  private leaving = 0;

  constructor(private readonly deps: PlacingDeps) {}

  async place(opts: AgentRunOptions): Promise<Placed> {
    const { rules, sent, placements } = this.deps;
    const { sessionId, cwd } = opts;
    const was = sessionId ? (placements.has(sessionId) ? 'there' : 'here') : undefined;
    // Somebody else's run is held to its limits by this machine; a run of the owner has none.
    const placement = opts.guard || opts.approvals ? undefined : opts.placement;
    const why = cwd && this.deps.covers(cwd) ? sent.why() : '工作目录没有同步';
    const there = sent.count + this.leaving;
    const decision = decide(rules, {
      ...(placement ? { placement } : {}),
      ...(was ? { was } : {}),
      ...(why ? { why } : {}),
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
        const problem = await this.copy('push', files, PUSH_MS);
        // Where the conversation already is, it goes on with what is there.
        if (!problem || was === 'there') {
          log.info('ha', 'run-placed', { runId: opts.runId, was, ms: Date.now() - startedAt, ...(problem ? { problem } : {}) });
          return { there: sent.place(), ...(was === 'here' ? { prompt: movedPrompt(opts.prompt, 'there') } : {}) };
        }
        log.warn('ha', 'run-not-placed', { runId: opts.runId, problem });
        if (placement?.wanted) note = '需要的文件没能及时传到从机，这条在主机处理';
      } finally {
        this.leaving--;
      }
    }
    const shown = note ? { note } : {};
    if (was !== 'there') return shown;
    await sent.settled(sessionId!);
    const problem = await this.copy('pull', [...this.deps.files.session(sessionId, cwd ?? ''), ...(cwd ? [cwd] : [])], PULL_MS);
    if (problem) log.warn('ha', 'run-moved-without-files', { runId: opts.runId, problem });
    placements.delete(sessionId!);
    return { ...shown, prompt: movedPrompt(opts.prompt, 'here') };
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

export const placementsPath = (rootDir: string): string => join(rootDir, 'ha-placements.json');
