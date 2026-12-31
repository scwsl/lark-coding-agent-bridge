import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from './logger';

/**
 * Who started the current turn and from where, for tools the agent runs
 * (e.g. the device-command script's ledger). The bridge rewrites the file on
 * every batch, so a process kept alive across turns still reads the current
 * sender; the agent learns its path from `LARK_CHANNEL_RUN_CONTEXT` and never
 * has to (and should not) fill these facts in itself.
 *
 * Files live in the profile directory, `<profileDir>/run-context/<16 hex>.json`
 * (`~/.lark-channel/profiles/<profile>/run-context/` by default; under
 * `$LARK_CHANNEL_HOME` when that is set): one per scope, name = the first 16
 * hex of the SHA-1 of the scope, directory 0700, files 0600. Start-up removes
 * the ones not touched for a week ({@link pruneRunContexts}).
 */
export interface RunContext {
  /** 这一轮的答复不走卡片（云文档评论、会议发言），收尾检查撤不回已写的文字，不检查。 */
  noReplyCheck?: true;
  scope: string;
  chatId: string;
  /** p2p = private chat (Alice's entry lands here too), group, or a topic. */
  mode: 'p2p' | 'group' | 'topic';
  /**
   * The chat itself, private or group, which `mode: 'topic'` hides: in a
   * private chat's topic `--user-id <sender>` is this conversation, in a group's
   * it is a direct message. Absent when not known (a topic scheduled job).
   */
  chatType?: 'p2p' | 'group';
  threadId?: string;
  chatName?: string;
  senders: { openId: string; name?: string; type?: 'user' | 'bot' }[];
  ownerRun: boolean;
  /** A private chat with someone other than the owner (`access.publicDm`). */
  publicDm: boolean;
  messageIds: string[];
  updatedAt: string;
  /** Where the run came from when it is not a chat message: a scheduled job, a meeting, a doc comment. */
  source?: 'cron' | 'meeting' | 'comment';
  /** Scheduled job id (`source: 'cron'`). */
  jobId?: string;
  /** Set (shortly after the turn starts) when the sender came in through an outside entry such as Alice. */
  entry?: { source: string; visitedAt: string };
}

/** Tests point this elsewhere (tests/setup) so a suite run never writes the live profile's files. */
function runContextDir(profileDir: string): string {
  return process.env.LARK_CHANNEL_RUN_CONTEXT_DIR || join(profileDir, 'run-context');
}

export function runContextPath(profileDir: string, scope: string): string {
  const name = createHash('sha1').update(scope).digest('hex').slice(0, 16);
  return join(runContextDir(profileDir), `${name}.json`);
}

/** How long a scope's context file may sit untouched before start-up removes it. */
export const RUN_CONTEXT_MAX_AGE_DAYS = 7;

/**
 * Remove context files (and temp files a crash left behind) in `dir` whose last
 * write is older than `maxAgeDays`; nothing else in the directory is touched.
 * A scope in use rewrites its file every batch, so it never ages out. Returns
 * how many were removed; a missing directory is not an error.
 */
function pruneDir(dir: string, maxAgeDays: number, now: number): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!/^[0-9a-f]{16}\.json(\.\d+\.tmp)?$/.test(name)) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs <= maxAgeDays * 86_400_000) continue;
      unlinkSync(path);
      removed++;
    } catch {
      /* gone already, or not ours to remove */
    }
  }
  return removed;
}

export function pruneRunContexts(
  profileDir: string,
  opts: { maxAgeDays?: number; now?: number } = {},
): number {
  return pruneDir(runContextDir(profileDir), opts.maxAgeDays ?? RUN_CONTEXT_MAX_AGE_DAYS, opts.now ?? Date.now());
}

/**
 * Files written by earlier versions into `<rootDir>/run-context/` (shared by all
 * profiles, never cleaned): age them out the same way and drop the directory
 * once it is empty.
 */
export function pruneLegacyRunContexts(rootDir: string, opts: { maxAgeDays?: number; now?: number } = {}): number {
  // Tests point the live directory elsewhere; they must not reach into the real one.
  if (process.env.LARK_CHANNEL_RUN_CONTEXT_DIR) return 0;
  const dir = join(rootDir, 'run-context');
  const removed = pruneDir(dir, opts.maxAgeDays ?? RUN_CONTEXT_MAX_AGE_DAYS, opts.now ?? Date.now());
  try {
    rmdirSync(dir); // only succeeds when empty
  } catch {
    /* still has files, or no directory */
  }
  return removed;
}

/**
 * Write atomically, owner-only (0600: it names the senders and the chat);
 * returns the path, or undefined when the write failed.
 */
export function writeRunContext(profileDir: string, ctx: RunContext): string | undefined {
  const path = runContextPath(profileDir, ctx.scope);
  try {
    mkdirSync(runContextDir(profileDir), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(ctx, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
    return path;
  } catch (err) {
    // The turn still runs; scripts reading the context then see none.
    log.warn('run-context', 'write-failed', { scope: ctx.scope, err: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}
