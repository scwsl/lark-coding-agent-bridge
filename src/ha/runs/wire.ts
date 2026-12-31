import type { RunContext } from '../../core/run-context';
import type { AgentBotIdentity, AgentEvent, AgentRunOptions } from '../../agent/types';
import type { Moment } from '../clock';

/**
 * 派活: the machine on duty has agent processes run on the other one and shows
 * what they do as if they ran here. Both machines take part in every rule:
 * bump this when a request, an answer or a time limit changes its meaning, and
 * the machine on duty keeps its runs to itself until both are up to date.
 */
export const RUNS_PROTOCOL = 2;

/** Sent every so often while there may be runs over there; whoever hears nothing acts on its own. */
export const KEEP_MS = 10_000;
/**
 * The runs end this long after the last answer the other machine is known to
 * have received, and are taken for gone {@link LOST_MS} after the last answer
 * that arrived: never two processes at work on one conversation.
 */
export const HOSTED_MS = 120_000;
export const LOST_MS = 150_000;
/** No run is started on an acquaintance older than this. */
export const FRESH_MS = 30_000;

/** In every request: which process is asking, in what order, and the last {@link Stamped} it got back. */
export interface Asked {
  v: number;
  /** When the asking process started; an older one has nothing to say any more. */
  owner: number;
  seq: number;
  echo?: Moment;
}

/** In every answer: when it was given, by the clock of the machine answering. */
export interface Stamped {
  stamp: Moment;
}

/** What an agent process is started with; accounts, sizes and guards are settled before. */
export type HostedOptions = Pick<
  AgentRunOptions,
  'prompt' | 'cwd' | 'sessionId' | 'model' | 'effort' | 'permissionMode' | 'stopGraceMs' | 'compactWindowTokens' | 'subagentModel'
>;

export interface StartAsked extends Asked {
  /** One process; asking again with the same id starts nothing new. */
  id: string;
  account: string;
  opts: HostedOptions;
  identity?: AgentBotIdentity;
  /** The conversation was on the other machine until now: it has to be told where it is. */
  moved?: boolean;
  /** Who asked for the run, for the tools that want to know (core/run-context.ts). */
  context?: RunContext;
}

export interface KeepAsked extends Asked {
  /** The runs that are wanted, with how many of their events have arrived. All others end. */
  runs: Record<string, number>;
}

export interface KeepAnswered extends Stamped {
  /** Why no run would be taken right now. */
  why?: string;
  /** Why no new conversation should come, while those that are there go on. */
  full?: string;
  /** Accounts this machine is logged in to. */
  accounts: string[];
  /** Branches checked out on this machine (trees.ts). */
  trees?: string[];
  /** Processes still running. */
  runs: string[];
}

export interface InputAsked extends Asked {
  id: string;
  /** Counts the messages to this process: one that arrives twice is handed over once. */
  n: number;
  prompt: string;
  /** Set for something to add to the turn at hand (`inject`), else it is the next turn (`send`). */
  preview?: string;
  context?: RunContext;
}

export interface InputAnswered extends Stamped {
  /** The process was still listening. */
  taken: boolean;
}

export interface EventsAsked {
  owner: number;
  id: string;
  /** How many events have arrived already. */
  from: number;
}

export interface KnowledgeAsked extends Asked {
  /** The question's number. */
  n: number;
  answer: string;
}

/** One line of the answer to {@link EventsAsked}; an empty line only says that the connection is alive. */
export type RunLine =
  | { n: number; event: AgentEvent }
  /** A question to the knowledge search, answered with {@link KnowledgeAsked}. Not repeated: whoever asked does not wait long. */
  | { ask: number; line: string }
  /** The process ended by itself (or was asked to). */
  | { end: 'exit' }
  /** This machine ended it; what it was doing is unfinished. */
  | { end: 'cut'; why: string };

export function hostedOptions(opts: AgentRunOptions): HostedOptions {
  const { prompt, cwd, sessionId, model, effort, permissionMode, stopGraceMs, compactWindowTokens, subagentModel } = opts;
  return { prompt, cwd, sessionId, model, effort, permissionMode, stopGraceMs, compactWindowTokens, subagentModel };
}
