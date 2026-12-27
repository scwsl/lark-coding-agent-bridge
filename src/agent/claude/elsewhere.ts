import type { AgentBotIdentity, AgentRun, AgentRunOptions } from '../types';
import type { PickedAccount } from './accounts';

/**
 * 派活: running a claude process on the other machine of a pair. Accounts,
 * quotas and moving between accounts stay with the adapter on this machine;
 * all it leaves to somebody else is starting one process on one account.
 */
export interface ClaudeElsewhere {
  /** Where the run goes, settled before it starts; may take a while (files have to be there first). */
  place(opts: AgentRunOptions): Promise<Placed>;
}

export interface Placed {
  /** The other machine; absent when the run stays on this one. */
  there?: RemotePlace;
  /** Asked instead of the original prompt: the conversation has changed machines. */
  prompt?: string;
  /** Shown on the card before anything else. */
  note?: string;
  /** Told the conversation of every process of the run. */
  onSession?(sessionId: string): void;
}

/** The other machine for one run — until the run comes back; from then on everything about it is local. */
export interface RemotePlace {
  /** Accounts that cannot be used there. */
  without(): ReadonlySet<string>;
  /** Added to the account's name on the card. */
  suffix(): string;
  spawn(opts: AgentRunOptions, on: RemoteSpawn): AgentRun;
}

export interface RemoteSpawn {
  account: PickedAccount;
  identity: AgentBotIdentity | undefined;
  /** Starts the same process on this machine: what the run comes back to. */
  local(opts: AgentRunOptions): AgentRun;
}
