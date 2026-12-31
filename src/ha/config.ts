import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HaRole } from './controller';
import type { RunRules } from './runs/placing';

/**
 * `~/.lark-channel/ha.json`: makes this machine one half of a pair. Belongs
 * to the machine and is never synced. No file, or `enabled: false`: an
 * ordinary single-machine bridge, not touched by anything in `src/ha/` —
 * which is also the way out should the pair ever misbehave.
 */
export interface HaConfig {
  /** Name on the board. */
  machine: string;
  role: HaRole;
  /** What people call the two machines. */
  labels: Record<string, string>;
  board: { app: string; table: string };
  /** Message whose reactions serve as the second channel. */
  witness?: string;
  /** Takeovers are reported to this person's private chat (open_id)… */
  owner?: string;
  /** …and in the topic of this message. */
  journal?: string;
  /** An address the agent cannot work without; a machine that cannot reach it is not fit for duty. */
  probe?: string;
  /** What this machine cannot do: jobs it leaves to the other one, subscription accounts it has no login for, and what its agents are told. */
  limits?: { jobs: string[]; accounts: string[]; note?: string };
  /** Scheduled scripts to run while on duty (tasks.ts); on the primary, launchd has them. Only on the standby. */
  tasks?: string;
  /** How the primary reaches the standby. Only on the primary. */
  peer?: PeerAddress;
  /** Repositories both machines work in: a run about a branch goes to the machine that has it checked out. */
  repos?: string[];
  /** 派活: which runs the primary has the standby do. Left out: none. Only on the primary. */
  runs?: RunRules;
}

export interface PeerAddress {
  /** `user@host`. */
  ssh: string;
  identity: string;
}

export const haConfigPath = (rootDir: string): string => join(rootDir, 'ha.json');

/** @param evenIfDisabled for `ha init` and `ha drill`, which come before enabling it. */
export async function loadHaConfig(rootDir: string, evenIfDisabled = false): Promise<HaConfig | undefined> {
  let text: string;
  try {
    text = await readFile(haConfigPath(rootDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  return parseHaConfig(JSON.parse(text), evenIfDisabled);
}

/** Throws on anything incomplete: half a pair must not start as a single machine. */
export function parseHaConfig(raw: unknown, evenIfDisabled = false): HaConfig | undefined {
  const value = object(raw, 'ha.json');
  if (value.enabled !== true && !evenIfDisabled) return undefined;
  const role = value.role;
  if (role !== 'primary' && role !== 'standby') throw new Error('ha.json: role must be "primary" or "standby"');
  const board = object(value.board, 'ha.json: board');
  const labels = value.labels === undefined ? {} : object(value.labels, 'ha.json: labels');
  const peer = value.peer === undefined ? undefined : object(value.peer, 'ha.json: peer');
  const limits = value.limits === undefined ? undefined : object(value.limits, 'ha.json: limits');
  if (role === 'primary' && !peer) throw new Error('ha.json: the primary needs "peer"');
  if (role === 'standby' && peer) throw new Error('ha.json: only the primary has a "peer"');
  if (role === 'standby' && value.runs !== undefined) throw new Error('ha.json: "runs" is for the primary; the standby does what it is given');
  if (role === 'primary' && value.tasks !== undefined) throw new Error('ha.json: "tasks" is for the standby; the primary has launchd');
  return {
    machine: string(value.machine, 'machine'),
    role,
    labels: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, string(v, `labels.${k}`)])),
    board: { app: string(board.app, 'board.app'), table: string(board.table, 'board.table') },
    ...optional(value, 'witness'),
    ...optional(value, 'owner'),
    ...optional(value, 'journal'),
    ...optional(value, 'probe'),
    ...(value.tasks === undefined ? {} : { tasks: home(string(value.tasks, 'tasks')) }),
    ...(limits ? { limits: { jobs: strings(limits.jobs, 'limits.jobs'), accounts: strings(limits.accounts, 'limits.accounts'), ...optional(limits, 'note') } } : {}),
    ...(peer ? { peer: { ssh: string(peer.ssh, 'peer.ssh'), identity: home(string(peer.identity, 'peer.identity')) } } : {}),
    ...(value.repos === undefined ? {} : { repos: strings(value.repos, 'repos').map(home) }),
    ...(value.runs === undefined ? {} : { runs: runRules(object(value.runs, 'ha.json: runs')) }),
  };
}

function runRules(value: Record<string, unknown>): RunRules {
  const { auto = false } = value;
  if (typeof auto !== 'boolean') throw new Error('ha.json: runs.auto is true or false');
  const count = (key: string, otherwise: number): number => {
    const n = value[key] ?? otherwise;
    if (!Number.isInteger(n) || (n as number) < 1) throw new Error(`ha.json: runs.${key} must be a positive whole number`);
    return n as number;
  };
  return {
    auto,
    busy: count('busy', 2),
    max: count('max', 4),
    here: strings(value.here, 'runs.here'),
    ...(value.first === undefined ? {} : { first: strings(value.first, 'runs.first') }),
    there: strings(value.there, 'runs.there'),
    ...optional(value, 'note'),
  };
}

function optional<K extends string>(value: Record<string, unknown>, key: K): { [P in K]?: string } {
  return value[key] === undefined ? {} : ({ [key]: string(value[key], key) } as { [P in K]?: string });
}

const home = (path: string): string => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function strings(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`ha.json: ${what} must be a list`);
  return value.map((item) => string(item, what));
}

function string(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`ha.json: ${what} must be a non-empty string`);
  return value;
}
