import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HaRole } from './controller';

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
  /** Where takeovers are reported, besides the owner's private chat: a message to reply to in its topic. */
  journal?: string;
  /** How the primary reaches the standby. Only on the primary. */
  peer?: PeerAddress;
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
  if (role === 'primary' && !peer) throw new Error('ha.json: the primary needs "peer"');
  if (role === 'standby' && peer) throw new Error('ha.json: only the primary has a "peer"');
  return {
    machine: string(value.machine, 'machine'),
    role,
    labels: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, string(v, `labels.${k}`)])),
    board: { app: string(board.app, 'board.app'), table: string(board.table, 'board.table') },
    ...(value.witness === undefined ? {} : { witness: string(value.witness, 'witness') }),
    ...(value.journal === undefined ? {} : { journal: string(value.journal, 'journal') }),
    ...(peer ? { peer: { ssh: string(peer.ssh, 'peer.ssh'), identity: home(string(peer.identity, 'peer.identity')) } } : {}),
  };
}

const home = (path: string): string => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`ha.json: ${what} must be a non-empty string`);
  return value;
}
