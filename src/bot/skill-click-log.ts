import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildLarkChannelEnv } from '../agent/lark-channel-env';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';

const RETAIN_MS = 90 * 86_400_000;
const HOOK_TIMEOUT_MS = 60_000;
/** Hooks waiting behind the running one. Past this a click is only logged; a skill that cares re-reads the log. */
const HOOK_MAX_WAITING = 20;

export interface SkillClick {
  operator: string;
  operatorName?: string;
  chatId: string;
  messageId: string;
  /** `skill` plus the button's own identifier fields (`action`, `plan`, …), already validated. */
  click: Record<string, string>;
  form?: Record<string, unknown>;
  /** Whether bridge access control let the click through to the agent. */
  allowed: boolean;
}

export interface SkillClickLogOptions {
  profileDir: string;
  profile: string;
  rootDir?: string;
  /** `skills.clickHooks`, read on every click so a config change applies at once. */
  hooks: () => Record<string, string[]> | undefined;
  now?: () => number;
  run?: (command: string[], env: NodeJS.ProcessEnv) => Promise<void>;
}

/**
 * Every click on a skill card's button, with the open_id Feishu vouched for:
 * an append-only JSONL file (0600) in the profile dir. A skill reads it to
 * learn who really clicked — including people access control turned away,
 * whose click never reaches the agent — without trusting what an agent types
 * on a command line.
 *
 * A skill listed in `skills.clickHooks` also has its command run once per
 * click as `<command> click --id <id>`, one at a time and off the click path.
 */
export class SkillClickLog {
  readonly path: string;
  private readonly opts: SkillClickLogOptions;
  private readonly now: () => number;
  private writing: Promise<void> = Promise.resolve();
  private hooks: Promise<void> = Promise.resolve();
  private waiting = 0;

  constructor(opts: SkillClickLogOptions) {
    this.opts = opts;
    this.path = join(opts.profileDir, 'card-clicks.jsonl');
    this.now = opts.now ?? Date.now;
  }

  /** Drop lines past the retention window. */
  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const lines = text.split('\n').filter(Boolean);
    const cutoff = this.now() - RETAIN_MS;
    const kept = lines.filter((line) => {
      try {
        return Date.parse((JSON.parse(line) as { at?: string }).at ?? '') >= cutoff;
      } catch {
        return false;
      }
    });
    if (kept.length !== lines.length) {
      await writeFileAtomic(this.path, kept.map((line) => `${line}\n`).join(''), { mode: 0o600 });
    }
  }

  /** Resolves once the line is on disk (so the agent's command can read it); never rejects, never waits for the hook. */
  async record(entry: SkillClick): Promise<void> {
    const id = randomUUID();
    const { click, form, ...who } = entry;
    // Bridge-set fields last: a button value must not be able to pose as one of them.
    const line = `${JSON.stringify({ ...click, id, at: new Date(this.now()).toISOString(), ...who, form })}\n`;
    let ok = true;
    this.writing = this.writing
      .then(() => appendFile(this.path, line, { mode: 0o600 }))
      .catch((err) => {
        ok = false;
        log.warn('cardAction', 'click-log-failed', { err: String(err) });
      });
    await this.writing;
    if (ok) this.queueHook(click.skill ?? '', id);
  }

  /** For tests and shutdown. */
  async idle(): Promise<void> {
    await this.writing;
    await this.hooks;
  }

  private queueHook(skill: string, id: string): void {
    const hooks = this.opts.hooks();
    const command = hooks && Object.hasOwn(hooks, skill) ? hooks[skill] : undefined;
    if (!command) return;
    if (this.waiting >= HOOK_MAX_WAITING) {
      log.warn('cardAction', 'click-hook-dropped', { skill, id });
      return;
    }
    this.waiting += 1;
    const env = {
      ...process.env,
      ...buildLarkChannelEnv({
        profile: this.opts.profile,
        rootDir: this.opts.rootDir,
        larkCliConfigDir: join(this.opts.profileDir, 'lark-cli'),
        larkCliSourceConfigFile: join(this.opts.profileDir, 'lark-cli-source', 'config.json'),
      }),
    };
    this.hooks = this.hooks
      .then(() => (this.opts.run ?? runHook)([...command, 'click', '--id', id], env))
      .catch((err) => log.warn('cardAction', 'click-hook-failed', { skill, id, err: String(err).slice(0, 300) }))
      .finally(() => {
        this.waiting -= 1;
      });
  }
}

function runHook(command: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const [file, ...args] = command;
  return new Promise((resolve, reject) => {
    execFile(file as string, args, { env, timeout: HOOK_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, _out, stderr) => {
      if (err) reject(new Error(`${err.message.slice(0, 120)} ${stderr.slice(-150)}`));
      else resolve();
    });
  });
}
