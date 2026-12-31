import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import type { Readable } from 'node:stream';
import { claudeAccountPool } from '../../agent/claude/accounts';
import { ClaudeAdapter } from '../../agent/claude/adapter';
import { projectDirName, projectsDir } from '../../agent/claude/project-dir';
import { transcriptPath } from '../../agent/claude/session-cost';
import type { AppPaths } from '../../config/app-paths';
import type { ProfileConfig } from '../../config/profile-schema';
import { writeRunContext, type RunContext } from '../../core/run-context';
import { askLine } from '../../platform/line-socket';
import { createRuntimeAgent } from '../../runtime/agent-runtime';
import { dutySettled, onDuty } from '../../runtime/duty';
import { haPeerSocketPath } from '../pair';
import { callPeer, streamFromPeer } from '../peer-link';
import type { SyncEngine } from '../sync/engine';
import { HostedRuns, type HostedTimes } from './hosted';
import { Placements, placementsPath, Placing, Subjects, type RunRules } from './placing';
import { awayPrompt, HOSTED_NOTE } from './prompts';
import { SentRuns, type SentTimes } from './sent';
import { checkedOut } from './trees';
import type { Stamped } from './wire';

/** The other machine must have the last words of a turn before the next one may start here. */
const PULL_MS = 60_000;
/** Longer than anybody over there waits for an answer. */
const KNOWLEDGE_MS = 5_000;

export interface RunTimes {
  sent?: Partial<SentTimes>;
  hosted?: Partial<HostedTimes>;
}

/** 派活, on the primary: what goes to the standby, and how it is followed there. */
export function placeRuns(opts: {
  rules: RunRules;
  /** Where the branches are looked for (trees.ts). */
  repos?: readonly string[];
  appPaths: Pick<AppPaths, 'rootDir' | 'profileDir' | 'mediaDir'>;
  engine: Pick<SyncEngine, 'hurry' | 'covers'>;
  /** Runs at work, wherever they are. */
  active: () => number;
  home?: string;
  times?: RunTimes;
}): { sent: SentRuns; placing: Placing } {
  const { rules, repos = [], appPaths, engine, active, home = homedir(), times } = opts;
  const { rootDir, profileDir, mediaDir } = appPaths;
  const socket = haPeerSocketPath(rootDir);
  const placements = new Placements(placementsPath(profileDir));
  const inHome = (path: string): string => relative(home, path);
  const session = (sessionId: string | undefined, cwd: string): string[] => {
    const dir = join(projectsDir(), projectDirName(cwd));
    const file = sessionId ? (transcriptPath(sessionId, cwd) ?? join(dir, `${sessionId}.jsonl`)) : undefined;
    return [join(dir, 'memory'), ...(file ? [file, file.slice(0, -'.jsonl'.length)] : [])];
  };
  const hurry = (way: 'push' | 'pull', paths: readonly string[], withinMs: number): Promise<void> => engine.hurry(way, paths.map(inHome), withinMs);

  const sent = new SentRuns({
    call: (route, body) => callPeer<Stamped>(socket, route, body),
    stream: (route, body): Promise<Readable> => streamFromPeer(socket, route, body),
    pull: (sessionId, cwd) => hurry('pull', [...session(sessionId, cwd), cwd], PULL_MS),
    onDuty,
    dutySettled,
    resumable: (sessionId, cwd) => transcriptPath(sessionId, cwd) !== undefined,
    readContext,
    onSession: (sessionId) => placements.set(sessionId, 'hosted'),
    onHome: (sessionId) => placements.delete(sessionId),
    knowledge: (line) => askLine(knowledgeSocket(profileDir), line, KNOWLEDGE_MS),
    ...(rules.note ? { note: rules.note } : {}),
    ...(times?.sent ? { times: times.sent } : {}),
  });
  const pool = claudeAccountPool(profileDir);
  sent.useAccounts(() => pool.accounts().map((account) => account.id));
  const placing = new Placing({
    rules,
    sent,
    placements,
    subjects: new Subjects(join(profileDir, 'ha-subjects.json')),
    trees: async () => ({ here: await checkedOut(repos), there: sent.trees }),
    active,
    covers: (dir) => engine.covers(inHome(dir)),
    files: { session, sent: [mediaDir] },
    hurry,
  });
  return { sent, placing };
}

/** 派活, on the standby: runs what the primary asks for. Undefined for agents that cannot be asked. */
export function hostRuns(opts: {
  appPaths: AppPaths;
  profileConfig: ProfileConfig;
  repos?: readonly string[];
  /** What the agents are told about this machine. */
  note?: string;
  why: () => string | undefined;
  /** Why it takes no new conversations, while those it has go on. */
  full?: () => string | undefined;
  times?: RunTimes;
}): HostedRuns | undefined {
  const { appPaths, profileConfig, repos = [], note, why, full, times } = opts;
  const agent = createRuntimeAgent(profileConfig, appPaths);
  if (!(agent instanceof ClaudeAdapter)) return undefined;
  const pool = claudeAccountPool(appPaths.profileDir);
  const machineNote = [...(note ? [note] : []), HOSTED_NOTE].join('\n\n');
  return new HostedRuns({
    spawn: async (run, account, identity, moved) => {
      if (run.cwd && !existsSync(run.cwd)) throw new Error(`从机上没有这个目录：${run.cwd}`);
      const told = moved ? { ...run, prompt: awayPrompt(run.prompt, machineNote) } : run;
      return agent.spawnOn(told, account, identity ? { ...identity, machineNote } : undefined);
    },
    accounts: async () => {
      await pool.refresh();
      return pool.accounts().map((account) => account.id);
    },
    trees: () => checkedOut(repos),
    why,
    ...(full ? { full } : {}),
    writeContext: (context) => writeRunContext(appPaths.profileDir, context),
    knowledgeSocket: knowledgeSocket(appPaths.profileDir),
    ...(times?.hosted ? { times: times.hosted } : {}),
  });
}

const knowledgeSocket = (profileDir: string): string => join(profileDir, 'kb.sock');

function readContext(file: string): RunContext | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as RunContext;
  } catch {
    return undefined;
  }
}
