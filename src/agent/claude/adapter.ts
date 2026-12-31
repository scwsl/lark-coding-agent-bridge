import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { log } from '../../core/logger';
import { mergeProcessEnv, spawnProcess, type SpawnedProcessByStdio } from '../../platform/spawn';
import { trackAgentChild } from '../../platform/child-ledger';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import { isAlive, listDescendants, signalAll } from '../process-tree';
import { bridgeRoot, claudeGuardArgs } from '../../policy/owner-guard';
import {
  CLAUDE_DEFAULT_PERMISSION_MODE,
  type AgentAdapter,
  type AgentBotIdentity,
  type AgentEvent,
  type AgentRun,
  type AgentRunOptions,
} from '../types';
import { claudeAccountName } from './account';
import { runWithAccountFailover } from './account-failover';
import type { ClaudeElsewhere, Placed } from './elsewhere';
import { probeAccountQuota, refreshPickQuota } from './quota-probe';
import type { ClaudeAccountPool, PickedAccount } from './accounts';
import { shareProjectDir } from './project-dir';
import { restoredSessionCost } from './session-cost';
import { translateEvent } from './stream-json';

export interface ClaudeAdapterOptions {
  binary?: string;
  larkChannel?: LarkChannelEnvContext;
  /** The profile's subscription accounts; runs move to another one when the quota runs out. */
  accounts?: ClaudeAccountPool;
  /**
   * Check a stale account's quota before a run starts on it (see
   * refreshPickQuota). Default true; tests whose fake CLI answers no probe turn it off.
   */
  probeQuota?: boolean;
}

type ClaudeChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude';
  readonly displayName = 'Claude Code';

  private readonly binary: string;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private readonly accounts: ClaudeAccountPool | undefined;
  private botIdentity: AgentBotIdentity | undefined;
  /** When each account's quota was last checked before a run (see refreshPickQuota). */
  private readonly quotaCheckedAt = new Map<string, number>();
  private readonly probeQuota: boolean;
  private elsewhere: ClaudeElsewhere | undefined;
  /** Where the runs that are about to start go. */
  private readonly placed = new WeakMap<AgentRunOptions, Placed>();

  constructor(opts: ClaudeAdapterOptions = {}) {
    this.binary = opts.binary ?? 'claude';
    this.larkChannel = opts.larkChannel;
    this.accounts = opts.accounts;
    this.probeQuota = opts.probeQuota ?? true;
  }

  async prepareRun(opts?: AgentRunOptions): Promise<void> {
    // Pick up accounts added or removed since the last run.
    await this.accounts?.refresh();
    const placed = opts && this.accounts ? await this.elsewhere?.place(opts) : undefined;
    if (placed) this.placed.set(opts!, placed);
    // Then check that the account the run would get still has the room the
    // bridge last saw: its owner may have used it since.
    if (this.probeQuota && this.accounts?.multi) {
      await refreshPickQuota(this.accounts, {
        ...(opts?.accountLineCap ? { cap: opts.accountLineCap } : {}),
        ...(placed?.there ? { exclude: placed.there.without() } : {}),
        probe: (pool, account) => probeAccountQuota(pool, account, this.binary),
        checkedAt: this.quotaCheckedAt,
      });
    }
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  /** Lets runs go to the other machine of a pair (or, with `undefined`, no longer). */
  setElsewhere(elsewhere: ClaudeElsewhere | undefined): void {
    this.elsewhere = elsewhere;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: 'claude',
      agentName: 'Claude Code',
      command: this.binary,
      binaryPath: this.binary,
    });
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for ClaudeAdapter.run');
    }
    const pool = this.accounts;
    if (!pool) return this.spawnRun(opts, undefined);
    const { there, prompt, note, onSession } = this.placed.get(opts) ?? {};
    return runWithAccountFailover(prompt === undefined ? opts : { ...opts, prompt }, {
      pool,
      spawn: (attemptOpts, account) => {
        const local = (localOpts: AgentRunOptions): AgentRun => this.spawnRun(localOpts, account);
        return there ? there.spawn(attemptOpts, { account, identity: this.botIdentity, local }) : local(attemptOpts);
      },
      // The CLI's own login shows the owner's label when one is set (`claude-account set default --label`),
      // and only falls back to the name `claude auth status` reports.
      labelOf: async (account) => {
        const label = account.env.CLAUDE_CODE_OAUTH_TOKEN || account.label ? account.label : await claudeAccountName();
        return there ? `${label ?? account.id}${there.suffix()}` : label;
      },
      ...(there ? { without: () => there.without() } : {}),
      ...(note ? { note } : {}),
      ...(onSession ? { onSession } : {}),
    });
  }

  /**
   * One process on exactly this account, for the machine of the pair that
   * chose it: no picking, no moving to another one.
   */
  async spawnOn(opts: AgentRunOptions, accountId: string, identity: AgentBotIdentity | undefined): Promise<AgentRun> {
    await this.accounts?.refresh();
    const account = this.accounts?.accounts().find((a) => a.id === accountId);
    if (!account) throw new Error(`no such Claude account here: ${accountId}`);
    return this.spawnRun(opts, account, identity);
  }

  /** One claude process, on `account` (undefined: the CLI's own login, untouched). */
  private spawnRun(opts: AgentRunOptions, account: PickedAccount | undefined, identity = this.botIdentity): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for ClaudeAdapter.run');
    }

    // The prompt and bridge system prompt must NOT go through argv. On Windows,
    // `claude` resolves to a `claude.cmd` shim and cross-spawn routes it through
    // `cmd.exe /d /s /c`, which interprets `<` and `>` as redirection operators
    // — that silently eats the prompt's `<bridge_context>` XML, so claude runs
    // with an empty request and replies with its default greeting instead of a
    // stream-json response. Pass the prompt via stdin and the appended system
    // prompt via a temp file (the same approach the Codex adapter uses) so no
    // special characters ever reach the shell.
    const systemPromptFile = writeSystemPromptFile(buildBridgeSystemPrompt(identity));

    // stdin stays open (`--input-format stream-json`) so mid-run supplements
    // can be fed in through `inject`; `--replay-user-messages` echoes each
    // message back once claude has consumed it, which is what tells a real
    // end of run apart from an intermediate turn (see ClaudeInput). A turn
    // that ends with background tasks still running keeps it open too: the
    // process lives on to run the turns those tasks trigger, and the bridge
    // hands it the next user message (`send`) instead of killing that work.
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--replay-user-messages',
      '--verbose',
      '--permission-mode',
      gatedPermissionMode(opts),
      '--append-system-prompt-file',
      systemPromptFile.path,
    ];
    if (opts.sessionId) args.push('--resume', opts.sessionId);
    if (opts.model) args.push('--model', opts.model);
    if (opts.effort) args.push('--effort', opts.effort);
    // The owner guard (non-owner runs) and the approval hook (gated runs) are
    // both PreToolUse hooks; Claude takes one `--settings`, so they share a
    // single settings *file* (also keeps quotes off argv for cmd.exe).
    const guard = opts.guard ? claudeGuardArgs(opts.guard) : undefined;
    const { args: guardArgs, settings: guardSettings } = splitSettingsArg(guard?.args ?? []);
    args.push(...guardArgs);
    const settings = mergeHookSettings(
      guardSettings,
      opts.approvals?.hookCommand
        ? approvalHookSettings(opts.approvals.hookCommand, opts.approvals.hookTimeoutSec ?? 330)
        : undefined,
      // 话题发送守卫：对所有人的轮次都生效（有 run-context 才装）。
      opts.runContextFile ? topicSendHookSettings() : undefined,
      // 中途知识推送：工具调用后按 SN、帧、报错、技能再检索一次（bridge 的 kb.sock 在才装）。
      opts.runContextFile ? knowledgeHookSettings(opts.runContextFile) : undefined,
      // 收尾检查：最终回复里反复犯过的几类错，没有依据就让 agent 重核一次。
      opts.runContextFile ? replyCheckHookSettings(opts.runContextFile) : undefined,
    );
    const settingsFile = settings ? writeSettingsFile(settings) : undefined;
    if (settingsFile) args.push('--settings', settingsFile.path);

    shareProjectDir(opts.cwd);
    // Read before spawn: the session total Claude is about to restore.
    const costBaseline = opts.sessionId ? (restoredSessionCost(opts.sessionId, opts.cwd) ?? 0) : 0;

    const child = spawnProcess(this.binary, args, {
      cwd: opts.cwd,
      env: mergeProcessEnv(process.env, {
        ...buildLarkChannelEnv(this.larkChannel),
        ...(guard?.env ?? {}),
        ...(opts.runContextFile ? { LARK_CHANNEL_RUN_CONTEXT: opts.runContextFile } : {}),
        // 会话智能压缩: Claude Code auto-compacts against this window instead
        // of the model's full (up to 1M-token) one.
        ...(opts.compactWindowTokens ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(opts.compactWindowTokens) } : {}),
        // Subagents default to this model; one their definition or call names wins.
        ...(opts.subagentModel ? { CLAUDE_CODE_SUBAGENT_MODEL: opts.subagentModel } : {}),
        // Another subscription account: its token outranks the CLI's own login.
        ...(account?.env ?? {}),
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ClaudeChild;
    trackAgentChild(child, this.binary);

    log.info('agent', 'spawn', {
      pid: child.pid ?? null,
      cwd: opts.cwd ?? process.cwd(),
      hasSession: Boolean(opts.sessionId),
      promptChars: opts.prompt.length,
      model: opts.model,
      effort: opts.effort,
      ...(account ? { account: account.id } : {}),
    });

    // Listeners MUST be attached synchronously here, before we return.
    // The 'error' and exit-related events can fire in the next tick; if we
    // defer attachment to the async-generator body, those events fire into
    // the void and the generator hangs.
    const stderrChunks: Buffer[] = [];
    let runtimeError: Error | null = null;
    let stderrBuffer = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      stderrBuffer += chunk.toString('utf8');
      let nl = stderrBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = stderrBuffer.slice(0, nl);
        stderrBuffer = stderrBuffer.slice(nl + 1);
        if (line.trim()) log.warn('agent', 'stderr', { line });
        if (isWindowsCommandNotFoundLine(line)) {
          runtimeError = new Error(`failed to spawn claude: ${line.trim()}`);
          child.stdout.destroy();
          child.kill();
        }
        nl = stderrBuffer.indexOf('\n');
      }
    });

    child.on('error', (err) => {
      runtimeError = err;
      systemPromptFile.cleanup();
      settingsFile?.cleanup();
    });
    const input = new ClaudeInput(child.stdin);
    child.on('exit', (code, signal) => {
      log.info('agent', 'exit', { pid: child.pid ?? null, code, signal });
      input.detach();
      systemPromptFile.cleanup();
      settingsFile?.cleanup();
    });
    child.stdin.on('error', (err) => {
      log.warn('agent', 'stdin-error', { message: err.message });
    });
    // A resumed conversation already holds the shared opening.
    input.write(opts.prompt, undefined, opts.sessionId ? undefined : opts.promptCacheChars);

    // Default 5s if caller didn't specify — claude often has live
    // subprocesses (lark-cli waiting for OAuth, long Bash, etc.) and the
    // old 500ms was nowhere near enough for them to flush state before the
    // SIGKILL cascade. Callers (channel.ts, /doctor) override per-run with
    // a value derived from preferences.
    const stopGraceMs = opts.stopGraceMs ?? 5000;
    // Set once stop() is asked for, so the SIGTERM exit (code 143) is read as
    // a stop — the same `interrupted` the codex adapter reports — not a crash.
    let stopRequested = false;

    return {
      runId: opts.runId,
      pid: child.pid,
      events: createEventStream(child, stderrChunks, () => runtimeError, input, () => stopRequested, costBaseline),
      send(prompt: string): boolean {
        const ok = input.write(prompt);
        log.info('agent', ok ? 'send' : 'send-refused', { pid: child.pid ?? null, promptChars: prompt.length });
        return ok;
      },
      inject(prompt: string, preview: string): boolean {
        const ok = input.write(prompt, preview);
        log.info('agent', ok ? 'inject' : 'inject-refused', {
          pid: child.pid ?? null,
          promptChars: prompt.length,
        });
        return ok;
      },
      async stop() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        stopRequested = true;
        // Take the whole tree down, not just claude: a stop has to end the
        // commands it started too (see listDescendants).
        const descendants = child.pid ? listDescendants(child.pid) : [];
        log.info('agent', 'stop-sigterm', {
          pid: child.pid ?? null,
          graceMs: stopGraceMs,
          descendants: descendants.length,
        });
        child.kill('SIGTERM');
        signalAll(descendants, 'SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            const survivors = descendants.filter(isAlive);
            if (child.exitCode === null && child.signalCode === null) {
              // Anything spawned during the grace window is still attached.
              if (child.pid) survivors.push(...listDescendants(child.pid));
              log.warn('agent', 'stop-sigkill', {
                pid: child.pid ?? null,
                graceMs: stopGraceMs,
                reason: 'grace-period-expired',
                descendants: survivors.length,
              });
              child.kill('SIGKILL');
            } else if (survivors.length > 0) {
              log.warn('agent', 'stop-sigkill-descendants', { count: survivors.length });
            }
            signalAll(survivors, 'SIGKILL');
            resolve();
          }, stopGraceMs);
          child.once('exit', () => {
            // claude is gone, but a child that ignored SIGTERM may not be:
            // then let the timer above force it once the grace window ends.
            if (descendants.some(isAlive)) return;
            clearTimeout(timer);
            resolve();
          });
        });
      },
      waitForExit(timeoutMs: number): Promise<boolean> {
        if (child.exitCode !== null || child.signalCode !== null) {
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          const onExit = (): void => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            child.removeListener('exit', onExit);
            resolve(false);
          }, timeoutMs);
          child.once('exit', onExit);
        });
      },
    };
  }
}

/**
 * How long an intermediate `result` (one that left written input unconsumed)
 * may be followed by silence before we stop waiting for the next turn and
 * close stdin. claude normally starts the queued turn immediately; this only
 * guards against it never doing so.
 */
const NEXT_TURN_GUARD_MS = 30_000;

/**
 * The prompt as message content: a plain string, or — when its first
 * `cacheChars` characters are shared with other runs — two blocks with a cache
 * mark on the shared one. `ttl: '1h'` because Claude Code marks its own blocks
 * that way and the API rejects a longer-lived mark after a shorter one.
 */
export function promptContent(prompt: string, cacheChars?: number): string | object[] {
  if (!cacheChars || cacheChars <= 0 || cacheChars >= prompt.length) return prompt;
  return [
    { type: 'text', text: prompt.slice(0, cacheChars), cache_control: { type: 'ephemeral', ttl: '1h' } },
    { type: 'text', text: prompt.slice(cacheChars) },
  ];
}

/**
 * The streaming stdin of one claude process, plus the bookkeeping that decides
 * when the run is really over. Every message written carries a uuid, and
 * `--replay-user-messages` echoes it back once claude actually consumes it —
 * a supplement sent mid-tool-call is echoed only when the tool finishes and
 * the model picks it up. A `result` therefore only ends the run when nothing
 * written is still unread; otherwise claude has another turn queued. That
 * also covers a resumed session whose first turn is a stale background-task
 * notification: its `result` arrives before the bridge prompt is read, and
 * treating it as the end used to swallow the user's message.
 */
class ClaudeInput {
  /** uuid → supplement preview (undefined for the run's initial prompt). */
  private readonly unread = new Map<string, string | undefined>();
  private closed = false;

  constructor(private readonly stdin: Writable) {}

  write(prompt: string, preview?: string, cacheChars?: number): boolean {
    if (this.closed || this.stdin.destroyed || this.stdin.writableEnded) return false;
    const uuid = randomUUID();
    this.unread.set(uuid, preview);
    const line = JSON.stringify({
      type: 'user',
      uuid,
      session_id: '',
      parent_tool_use_id: null,
      message: { role: 'user', content: promptContent(prompt, cacheChars) },
    });
    this.stdin.write(`${line}\n`, 'utf8');
    return true;
  }

  /** Mark a replayed message as read; returns its preview if it was a supplement. */
  ack(uuid: unknown): string | undefined {
    if (typeof uuid !== 'string' || !this.unread.has(uuid)) return undefined;
    const preview = this.unread.get(uuid);
    this.unread.delete(uuid);
    return preview;
  }

  get unreadCount(): number {
    return this.unread.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** No more input: claude finishes whatever it has and exits. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.stdin.destroyed && !this.stdin.writableEnded) this.stdin.end();
  }

  /** The process is gone; refuse further writes without touching the pipe. */
  detach(): void {
    this.closed = true;
  }
}

interface ClaudeResultLine {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  isReplay?: boolean;
  uuid?: unknown;
}

async function* createEventStream(
  child: ClaudeChild,
  stderrChunks: Buffer[],
  getError: () => Error | null,
  input: ClaudeInput,
  wasStopped: () => boolean = () => false,
  costBaseline = 0,
): AsyncGenerator<AgentEvent> {
  // `total_cost_usd` is the session's running total: restored on resume, then
  // accumulated over every turn the process runs (supplements add turns).
  // Report each turn's own share. A total below the baseline means Claude
  // restored nothing, so count from zero rather than report a free turn.
  let costSoFar = costBaseline;
  const perTurnCost = (evt: AgentEvent): AgentEvent => {
    if (evt.type !== 'usage' || evt.costUsd === undefined) return evt;
    if (evt.costUsd < costSoFar) costSoFar = 0;
    const turnCost = evt.costUsd - costSoFar;
    costSoFar = evt.costUsd;
    return { ...evt, costUsd: turnCost };
  };
  // If fork itself failed synchronously, child.pid is undefined. The 'error'
  // event (ENOENT etc.) fires in the next tick, so also check getError().
  if (!child.pid) {
    const err = getError();
    yield {
      type: 'error',
      message: err ? `failed to spawn claude: ${err.message}` : 'spawn returned no pid',
      terminationReason: 'failed',
    };
    return;
  }

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let sawStdout = false;
  let silentExitTimer: ReturnType<typeof setTimeout> | undefined;
  const closeSilentStdout = (): void => {
    silentExitTimer = setTimeout(() => {
      if (!sawStdout && !child.stdout.readableEnded) child.stdout.destroy();
    }, 50);
  };
  child.once('exit', closeSilentStdout);
  let sawResult = false;
  let finished = false;
  // Background tasks claude last reported: stdin stays open while any run.
  let background = 0;
  const track = (evt: AgentEvent): AgentEvent => {
    if (evt.type === 'background') background = evt.count;
    return perTurnCost(evt);
  };
  // The `done` of the last turn that was not taken as the end: replayed if
  // claude exits without a final one, so the session id is not lost.
  let heldDone: AgentEvent | undefined;
  let nextTurnGuard: ReturnType<typeof setTimeout> | undefined;
  const clearNextTurnGuard = (): void => {
    if (nextTurnGuard) clearTimeout(nextTurnGuard);
    nextTurnGuard = undefined;
  };
  try {
    for await (const line of rl) {
      sawStdout = true;
      clearNextTurnGuard();
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const raw = (parsed && typeof parsed === 'object' ? parsed : {}) as ClaudeResultLine;
      if (raw.type === 'user' && raw.isReplay === true) {
        const preview = input.ack(raw.uuid);
        if (preview !== undefined) yield { type: 'supplement', preview };
        continue;
      }
      if (raw.type === 'result') {
        sawResult = true;
        const failed = raw.is_error === true || (raw.subtype !== undefined && raw.subtype !== 'success');
        if (input.unreadCount > 0 && !failed && !input.isClosed) {
          log.info('agent', 'turn-result-more-input', {
            pid: child.pid ?? null,
            unread: input.unreadCount,
          });
          for (const evt of translateEvent(parsed)) {
            if (evt.type === 'done') heldDone = evt;
            else yield track(evt);
          }
          nextTurnGuard = setTimeout(() => {
            log.warn('agent', 'next-turn-guard-expired', {
              pid: child.pid ?? null,
              unread: input.unreadCount,
              guardMs: NEXT_TURN_GUARD_MS,
            });
            input.close();
          }, NEXT_TURN_GUARD_MS);
          continue;
        }
        // Background tasks still running: they report back as further turns
        // of this process, so keep it taking input (see RunExecutor linger).
        if (background === 0) input.close();
        else log.info('agent', 'turn-result-background', { pid: child.pid ?? null, background });
        finished = true;
      }
      for (const evt of translateEvent(parsed)) yield track(evt);
    }
  } finally {
    clearNextTurnGuard();
    if (silentExitTimer) clearTimeout(silentExitTimer);
    child.removeListener('exit', closeSilentStdout);
    rl.close();
  }

  const earlyRuntimeError = getError();
  if (earlyRuntimeError && child.exitCode === null && child.signalCode === null) {
    yield {
      type: 'error',
      message: `claude runtime error: ${earlyRuntimeError.message}`,
      terminationReason: 'failed',
    };
    return;
  }

  // When the child is killed by a signal, exitCode stays null and signalCode
  // carries the name. Both must be checked or we'll attach an 'exit' listener
  // for an event that already fired and hang forever.
  const exitCode = await new Promise<number | null>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
    } else {
      child.once('exit', (code) => resolve(code));
    }
  });

  if (wasStopped()) {
    // Asked to stop (/stop, the card's stop button, idle timeout, shutdown):
    // whatever the exit code, the run was ended on purpose.
    yield { type: 'done', terminationReason: 'interrupted' };
    return;
  }

  const runtimeError = getError();
  if (exitCode !== 0 && exitCode !== null) {
    const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
    const detail = stderr ? `: ${stderr.slice(0, 500)}` : '';
    yield {
      type: 'error',
      message: `claude exited with code ${exitCode}${detail}`,
      terminationReason: 'failed',
    };
  } else if (runtimeError) {
    yield {
      type: 'error',
      message: `claude runtime error: ${runtimeError.message}`,
      terminationReason: 'failed',
    };
  } else if (sawResult && !finished) {
    // stdin was closed by the next-turn guard and claude exited cleanly
    // without another result: the last completed turn is the answer.
    yield heldDone ?? { type: 'done', terminationReason: 'normal' };
  }
}

/**
 * Persist the appended system prompt to a throwaway temp file so it can be
 * passed via `--append-system-prompt-file` instead of argv. Returns the path
 * plus an idempotent, best-effort cleanup that removes the temp directory.
 */
function writeSystemPromptFile(content: string): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lark-claude-'));
  const path = join(dir, 'append-system-prompt.md');
  writeFileSync(path, content, 'utf8');
  return {
    path,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort: the OS will reclaim the temp dir eventually
      }
    },
  };
}

/** A gated run whose approval hook could not be set up stays read-only (plan mode). */
function gatedPermissionMode(opts: AgentRunOptions): string {
  if (opts.approvals && !opts.approvals.hookCommand) return 'plan';
  return opts.permissionMode ?? CLAUDE_DEFAULT_PERMISSION_MODE;
}

/** Claude Code settings that route every tool call through the approval hook. */
export function approvalHookSettings(command: string, timeoutSec: number): HookSettings {
  return {
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: timeoutSec }] }],
    },
  };
}

/** 话题发送守卫：话题里 `+messages-send --chat-id <当前会话>` 会落到主界面，改走 `+messages-reply --reply-in-thread`。 */
export function topicSendHookSettings(root: string = bridgeRoot(), nodeBinary: string = process.execPath): HookSettings {
  const script = join(root, 'bin', 'topic-send-hook.mjs');
  return {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `"${nodeBinary}" "${script}"`, timeout: 10 }] }],
    },
  };
}

/**
 * 中途知识推送（PostToolUse）：bin/kb-hook.mjs 把工具调用交给 bridge 的知识检索服务
 * （profile 目录下的 kb.sock，与 run-context 目录同级），命中就把条目原文作为附加上下文交回。
 * 服务没起（socket 不在）就不装。
 */
export function knowledgeHookSettings(
  runContextFile: string,
  root: string = bridgeRoot(),
  nodeBinary: string = process.execPath,
): HookSettings | undefined {
  const socket = join(dirname(dirname(runContextFile)), 'kb.sock');
  if (!existsSync(socket)) return undefined;
  const script = join(root, 'bin', 'kb-hook.mjs');
  return {
    hooks: {
      PostToolUse: [
        { matcher: 'Bash|Grep|Read|Skill', hooks: [{ type: 'command', command: `"${nodeBinary}" "${script}" "${socket}"`, timeout: 5 }] },
      ],
    },
  };
}

/** 收尾检查（Stop 钩子）：开关和日志在 profile 目录（reply-check.json / reply-check.jsonl），改开关不用重启。 */
export function replyCheckHookSettings(
  runContextFile: string,
  root: string = bridgeRoot(),
  nodeBinary: string = process.execPath,
): HookSettings {
  const script = join(root, 'bin', 'reply-check-hook.mjs');
  const profileDir = dirname(dirname(runContextFile));
  return { hooks: { Stop: [{ hooks: [{ type: 'command', command: `"${nodeBinary}" "${script}" "${profileDir}"`, timeout: 15 }] }] } };
}

interface HookSettings {
  hooks: { PreToolUse?: unknown[]; PostToolUse?: unknown[]; Stop?: unknown[] };
}

/** Pull an inline `--settings <json>` out of an argv list. */
function splitSettingsArg(argv: string[]): { args: string[]; settings?: HookSettings } {
  const at = argv.indexOf('--settings');
  if (at < 0 || at + 1 >= argv.length) return { args: argv };
  return {
    args: [...argv.slice(0, at), ...argv.slice(at + 2)],
    settings: JSON.parse(argv[at + 1]!) as HookSettings,
  };
}

/** One settings object carrying every hook given. */
export function mergeHookSettings(...parts: (HookSettings | undefined)[]): HookSettings | undefined {
  const present = parts.filter((p): p is HookSettings => Boolean(p));
  if (present.length === 0) return undefined;
  const pre = present.flatMap((p) => p.hooks?.PreToolUse ?? []);
  const post = present.flatMap((p) => p.hooks?.PostToolUse ?? []);
  const stop = present.flatMap((p) => p.hooks?.Stop ?? []);
  return {
    hooks: {
      ...(pre.length > 0 ? { PreToolUse: pre } : {}),
      ...(post.length > 0 ? { PostToolUse: post } : {}),
      ...(stop.length > 0 ? { Stop: stop } : {}),
    },
  };
}

function writeSettingsFile(settings: object): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lark-claude-settings-'));
  const path = join(dir, 'settings.json');
  writeFileSync(path, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 });
  return {
    path,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    },
  };
}

function isWindowsCommandNotFoundLine(line: string): boolean {
  return (
    process.platform === 'win32' &&
    /is not recognized as an internal or external command|operable program or batch file/i.test(line)
  );
}
