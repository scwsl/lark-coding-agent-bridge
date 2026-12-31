import { createHash } from 'node:crypto';
import { log } from '../../core/logger';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../types';
import { WINDOW_LABELS, type ClaudeAccountPool, type PickedAccount } from './accounts';
import type { AccountScheduler } from './accounts-scheduling';
import { SizeTracker, type TaskSize, isBigSize, isSubagentTool, sizeRank } from './task-size';

type RateLimitEvent = Extract<AgentEvent, { type: 'rate_limit' }>;

/** An account to move to, and whether the run only borrows it (账户调度: it does not become the main one). */
interface MoveTarget {
  account: PickedAccount;
  borrow: boolean;
}

export interface AccountFailoverDeps {
  pool: ClaudeAccountPool;
  /** Start one claude process on the given account. */
  spawn(opts: AgentRunOptions, account: PickedAccount): AgentRun;
  /** The account's name for the card (the CLI's own login asks `claude auth status`). */
  labelOf(account: PickedAccount): Promise<string | undefined>;
  /** Accounts the run cannot use where it is now (the other machine of a pair). */
  without?(): ReadonlySet<string>;
  /** Said on the card before anything else. */
  note?: string;
  /** The conversation of a process that has started. */
  onSession?(sessionId: string): void;
  /** How long a refused attempt may take to exit before it is stopped. */
  exitWaitMs?: number;
}

/** A cache entry lives an hour from its last use; stop counting on it a little earlier. */
const WARM_MS = 55 * 60_000;
/** Shared prompt opening (hashed) → the account it was last sent on. Caches are per account. */
const warmOpenings = new Map<string, { account: string; at: number }>();

function openingKey(opts: AgentRunOptions): string | undefined {
  if (!opts.promptCacheChars) return undefined;
  return createHash('sha1').update(opts.prompt.slice(0, opts.promptCacheChars)).digest('hex');
}

/** The account last used for the same opening, while it is still below its lines. */
function warmAccount(
  opts: AgentRunOptions,
  deps: AccountFailoverDeps,
  without: ReadonlySet<string>,
  cap: NonNullable<AgentRunOptions['accountLineCap']>,
): PickedAccount | undefined {
  const key = openingKey(opts);
  const warm = key ? warmOpenings.get(key) : undefined;
  if (!warm || Date.now() - warm.at > WARM_MS || without.has(warm.account)) return undefined;
  const others = deps.pool.accounts().map((account) => account.id).filter((id) => id !== warm.account);
  return deps.pool.pickReady(new Set([...without, ...others]), cap);
}

function rememberWarm(opts: AgentRunOptions, account: string): void {
  const key = openingKey(opts);
  if (!key) return;
  const now = Date.now();
  for (const [other, warm] of warmOpenings) if (now - warm.at > WARM_MS) warmOpenings.delete(other);
  warmOpenings.set(key, { account, at: now });
}

/**
 * Run on the account the pool picks, and move the same conversation to
 * another account when this one cannot go on.
 *
 * Every quota report goes to the pool. Ways off an account:
 *
 * - **Refused** (`rate_limit` blocked): the refusal is held back together with
 *   the turn's terminal event. If the attempt ends there and another account
 *   has room, the refused process is let go and a new one resumes the session
 *   on that account, with a note to pick up where the last one stopped.
 *   Otherwise the held events go out unchanged and the run ends `paused`.
 *   A process kept on for background tasks never ends there: the move (or
 *   the pause) is decided at the refused turn's end, and the tasks — on the
 *   spent account too — are brought back on the new one.
 * - **Past its line**: Claude reports the quota once per message, after the
 *   first request. When that report puts the account at or past a switch
 *   line and another account is still below its lines, the run moves — to
 *   the one with the best switch score — at the next point where no tool
 *   call, subagent or background task is in flight; stopping there loses
 *   nothing. With every account past a line it stays put: accounts are then
 *   used up one after another, and only a refusal moves it.
 * - **Refused in the process's own turn** (after the user's turn ended, a
 *   background task reported back and the account refused the follow-up, or
 *   a subagent was cut off by the quota): the background tasks on this
 *   account are lost anyway. With another account runnable, the process is
 *   stopped, a short turn of its own says so in the chat (a card, not a
 *   silent switch), and a new process resumes the session there, asked to
 *   bring the interrupted subagents back (SendMessage) and finish the task —
 *   never re-sending the user's message, which would run the task twice.
 * - **The next user message** ({@link AgentRun.send}) for a process kept for
 *   its background tasks, when its account is refused, is no longer the main
 *   one (`/accounts switch`, or another run promoted its account), or is past
 *   its line with nothing running — and another account can take over:
 *   instead of handing the message to that process, it is stopped and the
 *   message goes to a new one resuming the session on that account, asked
 *   to bring the interrupted subagents back first. Past its line with
 *   background work still running (and still the main account), the process
 *   keeps the message: tasks doing fine are not killed for a line.
 *
 * Moving a session with subagents works because accounts differ only in
 * `CLAUDE_CODE_OAUTH_TOKEN`: every process shares the CLI's config directory,
 * so the session transcript and each subagent's transcript are visible on
 * any account, and the resumed process can continue a subagent by its
 * agentId with SendMessage (checked on 2.1.309, 2026-10-24).
 *
 * The account a run ends up on becomes the main one (see the pool's rounds).
 *
 * A run with `accountLineCap` (课堂精练) sees every line lowered to the cap:
 * it starts on, and moves only to, an account below it; with none left it
 * stays where it is until its turn ends and lets its caller stop there. It
 * never changes which account is the main one.
 *
 * A refusal the agent works past (extra usage, a fallback model) is passed
 * through as soon as work resumes. Nothing moves once the run was stopped.
 *
 * 账户调度 ({@link AccountScheduler}, `scheduling.mode`): the run starts on a
 * size (the chat's estimate, raised by the job's or the conversation's last
 * runs), holds that size's reserve on its account while it lasts, and grows
 * with its work (subagents, tool calls, background tasks, a task ledger, its
 * cost). With `on`, a big run takes the account with the most room to its
 * lines and only borrows it (the main one stays); every move goes by size and
 * takes the reservation along at once, so runs leaving one account together
 * spread out; and a run leaves early, at a quiet point, when the account's
 * runs are about to bring it to a line or a big run's reserve no longer fits
 * there. `shadow` logs all of that and changes nothing.
 */
export function runWithAccountFailover(opts: AgentRunOptions, deps: AccountFailoverDeps): AgentRun {
  const cap = opts.accountLineCap;
  const runId = opts.runId;
  const scheduler = deps.pool.scheduler;
  const start = startingSize(opts, scheduler);
  const without = (): ReadonlySet<string> => deps.without?.() ?? new Set();
  const tracker = new SizeTracker(start.size, (size) => scheduler.reserveOf(size));
  let account: PickedAccount | undefined;
  // The run took its account by size, or kept its conversation's: the main one stays.
  let borrowed = false;
  // Away from the main account only because it cannot be used where the run is: it stays the main one.
  const besideMain = (): boolean => without().has(deps.pool.accounts()[0]?.id ?? '');
  if (cap) {
    // 课堂精练 runs are long: accounts that only take small runs come last —
    // but an account still under the cap beats one past it (pickReady, as in
    // `target`): `pick` would fall back to a past-the-line account first.
    // The account that already holds this opening in its cache comes first.
    account =
      warmAccount(opts, deps, without(), cap) ??
      deps.pool.pickReady(new Set([...without(), ...deps.pool.tooBigFor('XL')]), cap) ??
      deps.pool.pick(without(), cap);
    if (account) rememberWarm(opts, account.id);
  } else {
    const picked = deps.pool.pickFor(tracker.current, { reserveUsd: tracker.reserveUsd(), exclude: without(), runId, ...(opts.sessionId ? { sessionId: opts.sessionId } : {}) });
    account = picked.account;
    borrowed = picked.borrow || besideMain();
  }
  if (!account) throw new Error('no Claude account to run on');
  // A capped run (课堂精练) borrows an account; chats keep their main one.
  const promote = (id: string): void => {
    if (!cap && !borrowed) deps.pool.promote(id);
  };
  promote(account.id);
  scheduler.reserve(runId, account.id, tracker.current, tracker.reserveUsd());
  if (start.why.length > 0 || isBigSize(start.size)) {
    log.info('claude-accounts', 'run-start-size', { runId, account: account.id, size: start.size, why: start.why, borrowed });
  }
  // A rating that came in after the start: book its size when it lands.
  void opts.lateSizeHint?.then(
    (hint) => {
      const grown = hint ? tracker.raiseTo(hint.size) : undefined;
      if (!grown || !scheduler.reservationOf(runId)) return;
      scheduler.update(runId, { size: grown, reserveUsd: tracker.reserveUsd() });
      log.info('claude-accounts', 'size-upgrade', { runId, size: grown, late: true, why: hint!.why });
    },
    () => {},
  );
  let current = deps.spawn(opts, account);
  let sessionId = opts.sessionId;
  let stopped = false;
  let tried = new Set<string>();
  // The latest user message: what a refused user turn is retried with.
  let lastPrompt = opts.prompt;
  // Once the user's turn has ended, later turns are the process's own
  // (background tasks reporting back) — until `send` hands it the next one.
  let turnEnded = false;
  // Background tasks the current process last reported.
  let background = 0;
  // A subagent was cut off by the quota: the next account is asked to bring it back.
  let subagentsCut = false;
  // The events loop is still reading the current process.
  let reading = false;
  // The next user message is going to a new process on another account.
  let handover: { prompt: string; to: MoveTarget; reason: string } | undefined;
  // Subagents in flight in the current process (it cannot move while they run).
  const subagentsInFlight = new Set<string>();
  let unmovable = false;
  let finished = false;

  /**
   * An account to move to, not in `from`. Chats go by size (账户调度;
   * `round` is the pool's own fallback), a capped run only to an account
   * below its cap.
   */
  const target = (from: ReadonlySet<string>, round: 'ready' | 'runnable'): MoveTarget | undefined => {
    const exclude = new Set([...from, ...without()]);
    if (cap) {
      const to = deps.pool.pickReady(new Set([...exclude, ...deps.pool.tooBigFor('XL')]), cap) ?? deps.pool.pickReady(exclude, cap);
      return to ? { account: to, borrow: false } : undefined;
    }
    const reserveUsd = Math.max(scheduler.remainingUsd(runId), scheduler.reserveOf('S'));
    const picked = deps.pool.pickFor(tracker.current, { reserveUsd, exclude, runId, round });
    return picked.account ? { account: picked.account, borrow: picked.borrow } : undefined;
  };

  /** Another account to move to, never `from`. */
  const elsewhere = (from: string): MoveTarget | undefined => target(new Set([from]), 'runnable');

  /** Where a refused user turn is retried. */
  const refusalTarget = (): MoveTarget | undefined => target(tried, 'runnable');

  /** The run is going to `to`: its reservation goes along now, before the next run picks. */
  const decided = (to: MoveTarget): MoveTarget => {
    scheduler.move(runId, to.account.id);
    return to;
  };

  /** The run is now on `to`. */
  const moveTo = (to: MoveTarget): void => {
    account = to.account;
    borrowed = to.borrow || besideMain();
    scheduler.move(runId, to.account.id);
    promote(to.account.id);
  };

  /** Background tasks or subagents in flight pin the run to its account. */
  const settleMovable = (): void => {
    const now = background > 0 || subagentsInFlight.size > 0;
    if (now === unmovable) return;
    unmovable = now;
    scheduler.update(runId, { unmovable: now });
  };

  /** The run's work so far, as its size: the reservation follows. */
  const track = (evt: AgentEvent, on: string): TaskSize | undefined => {
    let grown: TaskSize | undefined;
    if (evt.type === 'tool_use') {
      grown = tracker.onToolUse(evt.name);
      if (isSubagentTool(evt.name)) subagentsInFlight.add(evt.id);
    } else if (evt.type === 'tool_result') {
      subagentsInFlight.delete(evt.id);
    } else if (evt.type === 'background') {
      grown = tracker.onBackground(evt.count);
    } else if (evt.type === 'text') {
      grown = tracker.onText(evt.delta);
    } else if (evt.type === 'final_text') {
      grown = tracker.onText(evt.content);
    } else if (evt.type === 'usage' && evt.costUsd !== undefined && evt.costUsd > 0) {
      scheduler.noteCost(on, evt.costUsd);
      grown = tracker.onCost(evt.costUsd);
      if (!grown) scheduler.update(runId, { reserveUsd: tracker.reserveUsd() });
    }
    if (grown) {
      scheduler.update(runId, { size: grown, reserveUsd: tracker.reserveUsd() });
      log.info('claude-accounts', 'size-upgrade', { runId, account: on, size: grown, spentUsd: round2(tracker.spent), ...tracker.done });
    }
    return grown;
  };

  /**
   * 账户调度: why the run should leave `on` before its line, if it should —
   * the account's runs are about to bring it to a line, or a big run's
   * reserve no longer fits there (asked once a run). `shadow` only logs it.
   */
  let misfitAsked = false;
  const earlyReason = (on: string, logged: Set<string>): string | undefined => {
    if (cap || scheduler.mode === 'off' || !deps.pool.multi) return undefined;
    let why: string | undefined;
    if (scheduler.nearLine(on, runId)) why = 'near-line';
    else if (!misfitAsked && isBigSize(tracker.current) && scheduler.misfit(runId)) {
      misfitAsked = true;
      why = 'misfit';
    }
    if (!why) return undefined;
    if (scheduler.mode === 'on') return why;
    if (!logged.has(why)) {
      logged.add(why);
      log.info('claude-accounts', 'shadow-move', { runId, account: on, why, size: tracker.current });
    }
    return undefined;
  };

  /** Where the next user message should go instead of the current process, if anywhere. */
  const handoverTarget = (): { to: MoveTarget; reason: string } | undefined => {
    const on = account!;
    if (deps.pool.isRefused(on.id)) {
      const to = elsewhere(on.id);
      return to ? { to, reason: '额度用尽' } : undefined;
    }
    // The owner paused the account while the process was kept.
    if (deps.pool.isPaused(on.id)) {
      const to = elsewhere(on.id);
      return to ? { to, reason: '账户已暂停' } : undefined;
    }
    // The main account changed while the process was kept (`/accounts
    // switch`, or another run moved on and promoted its account): follow it.
    // A capped run (课堂精练) and a run that took its account by size
    // borrow it and do not follow.
    if (!cap && !borrowed) {
      const main = deps.pool.accounts().find((a) => !without().has(a.id));
      if (main && main.id !== on.id) {
        const to = deps.pool.pickRunnable(without());
        // Not onto an account that only takes smaller runs (maxTaskSize).
        if (to && to.id !== on.id && deps.pool.takesSize(to.id, tracker.current)) {
          return { to: { account: to, borrow: false }, reason: '已不是主账户' };
        }
      }
    }
    // Past a line only: background tasks that are running fine stay put.
    if (background > 0 || deps.pool.hasRoom(on.id, cap)) return undefined;
    const to = target(new Set([on.id]), 'ready');
    return to ? { to, reason: lineReason(deps.pool.pastLine(on.id, undefined, cap)) } : undefined;
  };

  /** The run is over: what the next runs of its conversation and job start from. */
  const finish = (): void => {
    if (finished) return;
    finished = true;
    const on = account!.id;
    try {
      if (sessionId) scheduler.rememberSession(sessionId, on, tracker.current);
      if (opts.sizeKey && tracker.spent > 0) scheduler.recordJobCost(opts.sizeKey, tracker.spent);
    } finally {
      scheduler.release(runId);
    }
    log.info('claude-accounts', 'run-size', {
      runId,
      account: on,
      start: start.size,
      size: tracker.current,
      spentUsd: round2(tracker.spent),
      ...tracker.done,
    });
  };

  async function* events(): AsyncGenerator<AgentEvent> {
    reading = true;
    try {
      yield* attempts();
    } finally {
      reading = false;
      finish();
    }
  }

  async function* attempts(): AsyncGenerator<AgentEvent> {
    let switchedFrom: string | undefined;
    let reason: string | undefined;
    let note = deps.note;
    // The account event already went out (with the turn that announced the move).
    let announced = false;
    // The attempt starts with a turn of the process's own (a background failover).
    let ownTurn = false;
    for (;;) {
      const attempt = current;
      const on = account!;
      tried.add(on.id);
      // With a single account the card's own Sponsor lookup is enough; don't
      // hold the first event up asking the CLI who is logged in.
      const named = deps.pool.multi || switchedFrom !== undefined || note !== undefined;
      const label = named ? ((await deps.labelOf(on).catch(() => undefined)) ?? on.label ?? on.id) : on.id;
      if (note !== undefined || (named && !announced)) {
        yield {
          type: 'account',
          label,
          ...(switchedFrom ? { switchedFrom } : {}),
          ...(switchedFrom && reason ? { reason } : {}),
          ...(note !== undefined ? { note } : {}),
        };
      }
      note = undefined;
      announced = false;

      let refusal: RateLimitEvent | undefined;
      const held: AgentEvent[] = [];
      // Where a refused turn kept on for background tasks goes (found at the turn's end).
      let refusalNext: MoveTarget | undefined;
      // A refusal in a turn of the process's own, and that turn's end.
      let ownRefusal: RateLimitEvent | undefined;
      const ownHeld: AgentEvent[] = [];
      let moveOwn: MoveTarget | undefined;
      turnEnded = ownTurn;
      // The resumed process may never report its background tasks; the
      // count the bridge assumed for it is taken back with its first turn.
      let assumedBackground = ownTurn;
      ownTurn = false;
      background = 0;
      subagentsInFlight.clear();
      settleMovable();
      // Past the switch line: leave at the next quiet point.
      let pastLine = false;
      // 账户调度: leaving before the line, and why; tried once per attempt.
      let early: string | undefined;
      let earlyTried = false;
      const shadowLogged = new Set<string>();
      const inFlight = new Set<string>();
      let leave: MoveTarget | undefined;

      for await (const evt of attempt.events) {
        const grown = track(evt, on.id);
        settleMovable();
        // The run outgrew what this account takes: leave at the next quiet point.
        if (grown && !cap && !pastLine && !turnEnded && !stopped && !deps.pool.takesSize(on.id, grown)) {
          pastLine = true;
          early = 'oversize';
          log.info('claude-accounts', 'oversize', { runId, account: on.id, size: grown });
        }
        if (handover) {
          // The process is being stopped for the next user message; what it
          // still prints belongs to no turn the bridge is showing.
          if (evt.type === 'rate_limit') deps.pool.observe(on.id, evt, runId);
          if (evt.type === 'system' && evt.sessionId) sessionId = evt.sessionId;
          if (evt.type === 'done' && evt.sessionId) sessionId = evt.sessionId;
          continue;
        }
        if (evt.type === 'rate_limit') {
          deps.pool.observe(on.id, evt, runId);
          if (evt.blocked && !turnEnded) {
            refusal = mergeRefusal(refusal, evt);
            continue;
          }
          if (evt.blocked && !stopped) {
            ownRefusal = mergeRefusal(ownRefusal, evt);
            continue;
          }
          if (!evt.blocked && !turnEnded && !stopped) {
            if (!deps.pool.hasRoom(on.id, cap)) {
              pastLine = true;
              early = undefined;
            } else if (!pastLine && !earlyTried) {
              early = earlyReason(on.id, shadowLogged);
              pastLine = early !== undefined;
            }
          }
        }
        if (evt.type === 'subagent_rate_limited') {
          subagentsCut = true;
          // The subagent ran on this account: it is refused, whatever the
          // main agent last heard.
          deps.pool.observe(on.id, { type: 'rate_limit', blocked: true, at: evt.at }, runId);
          log.info('agent', 'subagent-rate-limited', { runId: opts.runId, account: on.id, taskId: evt.taskId ?? null });
        }
        if (evt.type === 'system' && evt.sessionId) {
          sessionId = evt.sessionId;
          deps.onSession?.(evt.sessionId);
        }
        if (evt.type === 'background') {
          background = evt.count;
          assumedBackground = false;
          settleMovable();
        }
        if (evt.type === 'tool_use') inFlight.add(evt.id);
        const terminal = evt.type === 'done' || evt.type === 'error';
        if (terminal && evt.type === 'done' && evt.sessionId) sessionId = evt.sessionId;
        if (refusal && terminal) {
          held.push(evt);
          // Kept on for its background tasks, the process does not exit after
          // the refused turn: decide now instead of when it ends. Waiting held
          // the turn back until the idle timeout killed it (2026-10-29: four
          // subagents cut off with the main turn on a spent account).
          if (background > 0 && !stopped && !wasInterrupted(held)) {
            refusalNext = refusalTarget();
            if (refusalNext) break;
            // Nowhere to go: the turn ends paused; its tasks report back as before.
            yield soonestReset(refusal, deps.pool);
            refusal = undefined;
            turnEnded = true;
            yield* held.splice(0);
          }
          continue;
        }
        if (refusal && isProgress(evt)) {
          // Working again after all: the refusal did not stop the run.
          yield refusal;
          refusal = undefined;
          yield* held.splice(0);
        }
        if (ownRefusal && isProgress(evt)) {
          yield ownRefusal;
          ownRefusal = undefined;
          yield* ownHeld.splice(0);
        }
        if (ownRefusal && terminal) {
          ownHeld.push(evt);
          moveOwn = stopped || wasInterrupted(ownHeld) ? undefined : elsewhere(on.id);
          if (moveOwn) break;
          // Nowhere to go: the turn ends paused, as before.
          yield soonestReset(ownRefusal, deps.pool);
          ownRefusal = undefined;
          if (assumedBackground) {
            yield { type: 'background', count: 0 };
            assumedBackground = false;
          }
          yield* ownHeld.splice(0);
          continue;
        }
        if (terminal) {
          // A subagent was cut off by the quota and the turn is over: move
          // before the next turn lands on the refused account too. Only with
          // the process kept on (its own turn, or background work left), so
          // the bridge does not let it go at this turn's end.
          const kept = turnEnded || background > 0;
          if (kept && subagentsCut && !stopped && evt.terminationReason !== 'interrupted' && deps.pool.isRefused(on.id)) {
            moveOwn = elsewhere(on.id);
          }
          if (moveOwn) decided(moveOwn);
          if (moveOwn || assumedBackground) {
            yield { type: 'background', count: moveOwn ? Math.max(background, 1) : 0 };
            assumedBackground = false;
          }
          turnEnded = true;
          yield evt;
          if (moveOwn) break;
          continue;
        }
        yield evt;
        if (evt.type === 'tool_result') {
          inFlight.delete(evt.id);
          if (pastLine && !refusal && !stopped && !turnEnded && inFlight.size === 0 && background === 0) {
            leave = target(new Set([...tried, on.id]), 'ready');
            // Leaving before the line only pays where there is more room.
            if (leave && early && early !== 'oversize' && !scheduler.moreRoom(leave.account.id, on.id, runId)) leave = undefined;
            if (leave && early === 'oversize' && !deps.pool.takesSize(leave.account.id, tracker.current)) leave = undefined;
            if (leave) {
              decided(leave);
              break;
            }
            // Every other account is past a line too: use this one up.
            pastLine = false;
            if (early) earlyTried = true;
            early = undefined;
          }
        }
      }

      if (handover) {
        const next = handover;
        handover = undefined;
        await attempt.stop().catch(() => {});
        if (stopped) {
          yield { type: 'done', ...(sessionId ? { sessionId } : {}), terminationReason: 'interrupted' };
          return;
        }
        log.info('agent', 'account-handover', { runId: opts.runId, from: on.id, to: next.to.account.id, background });
        if (background > 0) yield { type: 'background', count: 0 };
        switchedFrom = label;
        reason = next.reason;
        moveTo(next.to);
        tried = new Set();
        current = deps.spawn({ ...opts, ...(sessionId ? { sessionId } : {}), prompt: next.prompt }, next.to.account);
        continue;
      }

      if (moveOwn) {
        const next = decided(moveOwn);
        log.info('agent', 'account-background-failover', {
          runId: opts.runId,
          from: on.id,
          to: next.account.id,
          background,
          subagentsCut,
        });
        await attempt.stop();
        if (stopped) {
          if (ownRefusal) yield ownRefusal;
          yield* ownHeld;
          return;
        }
        // A turn of its own that tells the chat, before the resumed work runs:
        // the process keeps counting as busy until that work reports back.
        const nextLabel = (await deps.labelOf(next.account).catch(() => undefined)) ?? next.account.label ?? next.account.id;
        yield { type: 'account', label: nextLabel, switchedFrom: label, reason: '额度用尽，后台任务被中断' };
        yield { type: 'background', count: Math.max(background, 1) };
        yield { type: 'done', ...(sessionId ? { sessionId } : {}), terminationReason: 'normal' };
        subagentsCut = false;
        switchedFrom = label;
        reason = undefined;
        announced = true;
        ownTurn = true;
        moveTo(next);
        tried = new Set();
        current = deps.spawn({ ...opts, ...(sessionId ? { sessionId } : {}), prompt: BACKGROUND_FAILOVER_PROMPT }, next.account);
        continue;
      }

      if (leave) {
        const line = deps.pool.pastLine(on.id, undefined, cap);
        log.info('agent', 'account-leave', {
          runId: opts.runId,
          from: on.id,
          to: leave.account.id,
          window: line?.kind ?? null,
          ...(early ? { early, size: tracker.current } : {}),
        });
        await attempt.stop();
        if (stopped) {
          yield { type: 'done', ...(sessionId ? { sessionId } : {}), terminationReason: 'interrupted' };
          return;
        }
        switchedFrom = label;
        reason = early && !line ? EARLY_REASONS[early] ?? lineReason(line) : lineReason(line);
        moveTo(leave);
        current = deps.spawn({ ...opts, ...(sessionId ? { sessionId } : {}), prompt: SWITCH_LINE_PROMPT }, leave.account);
        continue;
      }

      if (!refusal) {
        yield* held;
        return;
      }
      const next = stopped || wasInterrupted(held) ? undefined : (refusalNext ?? refusalTarget());
      if (!next) {
        yield soonestReset(refusal, deps.pool);
        yield* held;
        return;
      }
      decided(next);
      log.info('agent', 'account-failover', {
        runId: opts.runId,
        from: on.id,
        to: next.account.id,
        hasSession: Boolean(sessionId),
        background,
        subagentsCut,
      });
      // With background tasks left the process stays up for them: no use waiting.
      if (background > 0 || !(await attempt.waitForExit(deps.exitWaitMs ?? 10_000))) await attempt.stop();
      if (stopped) {
        yield refusal;
        yield* held;
        return;
      }
      // Background tasks die with the refused process; the next one is told.
      const cut = subagentsCut || background > 0;
      if (background > 0) yield { type: 'background', count: 0 };
      subagentsCut = false;
      switchedFrom = label;
      reason = undefined;
      moveTo(next);
      current = deps.spawn(
        { ...opts, ...(sessionId ? { sessionId } : {}), prompt: failoverPrompt(lastPrompt, { subagents: cut }) },
        next.account,
      );
    }
  }

  return {
    runId: opts.runId,
    get pid() {
      return current.pid;
    },
    there: () => current.there?.() ?? false,
    events: events(),
    stop: async () => {
      stopped = true;
      await current.stop();
    },
    waitForExit: (timeoutMs) => current.waitForExit(timeoutMs),
    inject: (prompt, preview) => current.inject?.(prompt, preview) ?? false,
    // The next user turn for a process kept for its background tasks — or,
    // when its account can no longer answer, for a new process on another.
    send: (prompt) => {
      if (!current.send) return false;
      const target = reading && !stopped && !handover ? handoverTarget() : undefined;
      if (target) {
        const cut = subagentsCut || background > 0;
        subagentsCut = false;
        handover = { prompt: handoverPrompt(prompt, { subagents: cut }), to: decided(target.to), reason: target.reason };
        lastPrompt = prompt;
        turnEnded = false;
        void current.stop().catch(() => {});
        return true;
      }
      const sent = current.send(prompt);
      if (sent) {
        lastPrompt = prompt;
        turnEnded = false;
      }
      return sent;
    },
  };
}

function lineReason(line: { kind: keyof typeof WINDOW_LABELS; line: number } | undefined): string {
  return line ? `${WINDOW_LABELS[line.kind]}用量到了 ${line.line}% 的切换线` : '到了切换线';
}

/** The card's reason for a move before the line (账户调度). */
const EARLY_REASONS: Record<string, string> = {
  'near-line': '快到切换线，提前换到余量更多的账户',
  misfit: '余量不够这个任务，换到余量更多的账户',
  oversize: '任务变大了，这个账户只接小任务，换到其他账户',
};

/**
 * The size a run starts on: the chat's estimate, raised by the last runs of
 * its scheduled job and, for a short follow-up, by its conversation's last run.
 */
function startingSize(opts: AgentRunOptions, scheduler: AccountScheduler): { size: TaskSize; why: string[] } {
  let size: TaskSize = opts.sizeHint?.size ?? 'S';
  const why = [...(opts.sizeHint?.why ?? [])];
  const raise = (to: TaskSize | undefined, label: string): void => {
    if (!to || sizeRank(to) <= sizeRank(size)) return;
    size = to;
    why.push(`${label}:${to}`);
  };
  raise(scheduler.jobSize(opts.sizeKey), 'job');
  if (opts.sizeHint?.continuation) raise(scheduler.sessionSize(opts.sessionId), 'session');
  return { size, why };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

const SUBAGENT_RECOVERY =
  '请先检查被中断的后台子任务，用 SendMessage 按原 agentId 恢复它们继续（不要重新派发新的子任务、不要重做已完成部分）';

/**
 * What the next account is asked after a refusal: the conversation it resumes
 * already holds whatever the last one got done, so continue from there. The
 * original message rides along in case the refusal came before it reached the
 * transcript. `subagents`: background subagents were cut off with it.
 */
export function failoverPrompt(original: string, opts: { subagents?: boolean } = {}): string {
  const ask = 'bridge 已切换到另一个账户。请从中断的地方接着完成，不要重复已经做完的步骤，也不要提起这次切换。';
  return [
    '[bridge] 上一次处理这条消息时 Claude 账户额度用尽，回答在中途停止了（已经完成的部分在上面的对话里）。',
    ...(opts.subagents
      ? [ask, `后台子任务也因为原账户额度用尽而中断：${SUBAGENT_RECOVERY}，然后再接着完成。用户的原消息如下：`]
      : [`${ask}用户的原消息如下：`]),
    '',
    original,
  ].join('\n');
}

/**
 * The next user message, for a new process that took the session over from
 * one whose account could no longer answer.
 */
export function handoverPrompt(original: string, opts: { subagents?: boolean } = {}): string {
  return [
    '[bridge] 这个会话原来所在的 Claude 账户已经不能继续使用（额度用尽或到了切换线），bridge 已把会话切换到另一个账户（之前的进展都在上面的对话里）。',
    opts.subagents
      ? `后台子任务所在账户额度用尽中断。${SUBAGENT_RECOVERY}，然后处理用户的新消息。`
      : '请处理用户的新消息。',
    '不要提起这次切换。用户的新消息如下：',
    '',
    original,
  ].join('\n');
}

/**
 * What a process resuming the session is told after its account refused a
 * turn of the process's own (a background task reporting back).
 */
export const BACKGROUND_FAILOVER_PROMPT = [
  '[bridge] 后台子任务所在账户额度用尽中断，bridge 已切换账户（之前的进展都在上面的对话里）。',
  `${SUBAGENT_RECOVERY}，然后接着完成原任务；不要提起这次切换。`,
].join('\n');

/** The move happened between steps: everything so far, the message included, is in the transcript. */
export const SWITCH_LINE_PROMPT = [
  '[bridge] 原账户用到了切换线，bridge 在两个步骤之间把这次任务换到了另一个账户（已经完成的步骤都在上面的对话里）。',
  '请接着完成用户最后一条消息的请求，不要重复已经做完的步骤，也不要提起这次切换。',
].join('\n');

function mergeRefusal(prev: RateLimitEvent | undefined, next: RateLimitEvent): RateLimitEvent {
  if (!prev) return next;
  return {
    ...prev,
    ...next,
    ...(next.limitType ?? prev.limitType ? { limitType: next.limitType ?? prev.limitType } : {}),
    ...(next.resetsAt ?? prev.resetsAt ? { resetsAt: next.resetsAt ?? prev.resetsAt } : {}),
    ...(next.message ?? prev.message ? { message: next.message ?? prev.message } : {}),
    ...(next.windows ?? prev.windows ? { windows: next.windows ?? prev.windows } : {}),
  };
}

/**
 * Every account is spent: the task waits for whichever frees up first, which
 * need not be the one that refused last (auto-resume reads `resetsAt`).
 */
function soonestReset(refusal: RateLimitEvent, pool: ClaudeAccountPool): RateLimitEvent {
  if (!pool.multi) return refusal;
  const freeAt = pool.nextRunnableAt();
  if (freeAt === undefined) return refusal;
  if (refusal.resetsAt !== undefined && refusal.resetsAt <= freeAt) return refusal;
  return { ...refusal, resetsAt: freeAt };
}

function isProgress(evt: AgentEvent): boolean {
  return evt.type === 'text' || evt.type === 'tool_use' || evt.type === 'thinking' || evt.type === 'final_text';
}

function wasInterrupted(held: AgentEvent[]): boolean {
  return held.some((evt) => (evt.type === 'done' || evt.type === 'error') && evt.terminationReason === 'interrupted');
}
