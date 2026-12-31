import { mkdir } from 'node:fs/promises';
import { log } from '../core/logger';
import { JsonFile } from '../platform/json-file';
import { mergeProcessEnv, spawnProcess } from '../platform/spawn';
import { trackAgentChild } from '../platform/child-ledger';
import type { AgentKind } from '../config/profile-schema';
import { FABLE_WINDOW } from './claude/accounts';
import type { RatingScale } from './claude/task-size';
import { EFFORT_LEVELS, type AutoEffortPreference, type EffortLevel } from '../config/schema';

/**
 * 自动分级: before each chat run, a quick model call rates how hard the
 * message is, and the run's model / effort move on a ladder (opus·medium →
 * opus·high → opus·xhigh → opus·max by default): straight to the rated rung,
 * up or down.
 * Fable sits above it as a manual rung: only a `/fable` prefix reaches it, the
 * rating and climbing never do. Rules come first and skip the call:
 *  - a `/<rung>` prefix (`/high`, `/max`, `/fable`, …) pins that rung;
 *  - a short follow-up ("继续", "好的") keeps the current rung, and on a new
 *    conversation starts at the bottom.
 * A new conversation starts wherever the rating says, but never on a rung
 * with a different model than the first: switching models voids the
 * conversation's prompt cache. For the same reason, leaving such a rung
 * downward takes two ratings below it in a row.
 */

export interface AutoEffortRung {
  /** Shown on the reply card and named by the rating and by `/<label>`. */
  label: string;
  model: string;
  effort: EffortLevel;
  /** Only runs the bot owner alone started may use it. */
  ownerOnly?: boolean;
  /** What belongs on this rung, for the rating prompt. */
  hint?: string;
  /** Reached only by a `/<label>` prefix (and kept by short follow-ups): the rating and climbing never land on it. */
  manual?: boolean;
  /** A new conversation never starts here: it is reached by climbing. */
  climbOnly?: boolean;
  /** The model's own quota window (e.g. Fable's weekly one): past {@link AutoEffortSettings.quotaLine} on the run's account, the rung is skipped. */
  quotaWindow?: string;
}

export interface AutoEffortSettings {
  ladder: AutoEffortRung[];
  classifierModel: string;
  classifierEffort: EffortLevel;
  timeoutMs: number;
  /** Percent of a rung's `quotaWindow` past which it is skipped. */
  quotaLine: number;
  /** Commands whose work starts no lower than this effort (`/name`, lower case). */
  commandStart: Readonly<Record<string, EffortLevel>>;
}

/**
 * Commands the rating keeps placing too low: it sees a short command line and
 * calls it a fixed procedure. In 2026-12 `/release-flow` opened on medium
 * nearly every time and left gaps the owner had to chase message by message;
 * from 12-18 on, 22 of 105 `/jira-dev` openings and confirmations ran on high.
 * Set by the owner on 2026-12-31. `/jira-task` is `/jira-dev`'s old name.
 * `autoEffort.commandStart` adds to or overrides them.
 */
export const DEFAULT_COMMAND_START: Readonly<Record<string, EffortLevel>> = {
  '/release-flow': 'xhigh',
  '/jira-dev': 'xhigh',
  '/jira-task': 'xhigh',
};

export const DEFAULT_AUTO_EFFORT_LADDER: readonly AutoEffortRung[] = [
  {
    label: 'medium',
    model: 'opus',
    effort: 'medium',
    hint: '简单问答、查一个事实、闲聊、短命令、按现成技能跑固定流程',
  },
  {
    label: 'high',
    model: 'opus',
    effort: 'high',
    hint: '常规排障或查询（涉及一两个系统）、小范围改代码、写短文档',
  },
  {
    label: 'xhigh',
    model: 'opus',
    effort: 'xhigh',
    hint: '多系统联合排障、根因分析、跨模块改代码、方案设计、长报告',
  },
  {
    label: 'max',
    model: 'opus',
    effort: 'max',
    hint: '极难：架构级设计、大型改动、上一档反复失败或被用户指出不对仍没解决',
  },
  {
    label: 'fable',
    model: 'fable',
    effort: 'xhigh',
    ownerOnly: true,
    manual: true,
    quotaWindow: FABLE_WINDOW,
    hint: '只能由主人用 /fable 指定，不参与自动分级',
  },
];

const EFFORT_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4, ultra: 5 };

/**
 * Where a new conversation starts when its rating failed or came too late.
 * Of 25 messages whose rating had failed, 22 rated `high` or above when
 * replayed (2026-12-24): the bottom rung is the wrong guess.
 */
const UNRATED_START_EFFORT: EffortLevel = 'high';

/** Up to this many characters (after trimming) a message on a running conversation counts as a follow-up. */
export const SHORT_FOLLOW_UP_CHARS = 6;
/** A rung whose model failed a run is skipped for this long (its quota may be used up). */
export const MODEL_BLOCK_MS = 60 * 60_000;
/** Ratings below a rung with its own model needed in a row before leaving it downward. */
export const MODEL_EXIT_VOTES = 2;

/** One scope's place on the ladder, as written to disk. */
export interface AutoEffortScopeState {
  rung: number;
  /** The conversation the rung belongs to; another one starts over. */
  handle?: string;
  /** Ratings in a row below the current rung (see {@link MODEL_EXIT_VOTES}). */
  downVotes: number;
  /** How the last run on this scope ended, for the next rating. */
  last?: { terminal?: string; durationMs?: number };
  updatedAt: number;
}

export interface RungDecision {
  rung: number;
  downVotes: number;
  /** How the rung was chosen, for the card and the log. */
  via: 'forced' | 'fresh' | 'up' | 'down' | 'stay' | 'held';
}

/**
 * Rungs a run may use: the owner's may climb the whole ladder; anyone else's
 * stay at or under the chat's effort and off owner-only rungs. A manual rung
 * is in only when it is `manual` (the one a prefix named, or the one a short
 * follow-up keeps).
 */
export function allowedRungs(
  ladder: readonly AutoEffortRung[],
  opts: { owner: boolean; cap?: EffortLevel; blockedModels?: ReadonlySet<string>; manual?: number },
): number[] {
  const capRank = opts.cap !== undefined ? EFFORT_RANK[opts.cap] : undefined;
  const out: number[] = [];
  ladder.forEach((rung, i) => {
    if (rung.manual && opts.manual !== i) return;
    if (opts.blockedModels?.has(rung.model)) return;
    if (!opts.owner) {
      if (rung.ownerOnly) return;
      if (capRank !== undefined && (EFFORT_RANK[rung.effort] ?? 0) > capRank) return;
    }
    out.push(i);
  });
  return out;
}

/** The rung for a new conversation without a rating: the highest at or under {@link UNRATED_START_EFFORT}. */
export function unratedStartRung(ladder: readonly AutoEffortRung[]): number {
  let start = 0;
  ladder.forEach((rung, i) => {
    if (rung.manual || rung.climbOnly || rung.model !== ladder[0]?.model) return;
    if ((EFFORT_RANK[rung.effort] ?? 0) <= EFFORT_RANK[UNRATED_START_EFFORT]!) start = i;
  });
  return start;
}

/** The highest allowed rung at or below `rung`, else the lowest allowed one. */
function seat(allowed: readonly number[], rung: number): number {
  let pos = 0;
  allowed.forEach((r, i) => {
    if (r <= rung) pos = i;
  });
  return pos;
}

/**
 * Where this run lands. `target` is the rating (a rung index; undefined when
 * the rating failed or was skipped: a running conversation stays, a new one
 * starts at the bottom — callers pass {@link unratedStartRung} when the rating
 * failed), `current` the scope's state when the run continues its conversation
 * (undefined: a new one). `allowed` must be non-empty and ascending.
 */
export function decideRung(input: {
  ladder: readonly AutoEffortRung[];
  allowed: readonly number[];
  current?: { rung: number; downVotes: number };
  target?: number;
  forced?: number;
}): RungDecision {
  const { ladder, allowed } = input;
  if (input.forced !== undefined) {
    return { rung: allowed[seat(allowed, input.forced)]!, downVotes: 0, via: 'forced' };
  }
  if (!input.current) {
    // Start on the first model only, and not on a climb-only or manual
    // rung: those are reached by climbing or by a prefix.
    const firstModel = ladder[0]?.model;
    let top = 0;
    ladder.forEach((rung, i) => {
      if (rung.model === firstModel && !rung.climbOnly && !rung.manual) top = i;
    });
    const start = Math.min(input.target ?? 0, top);
    return { rung: allowed[seat(allowed, start)]!, downVotes: 0, via: 'fresh' };
  }
  const pos = seat(allowed, input.current.rung);
  const cur = allowed[pos]!;
  const target = input.target;
  if (target === undefined || target === cur) return { rung: cur, downVotes: 0, via: 'stay' };
  if (target > cur) {
    // Climb straight to the rated rung (or the highest allowed under it).
    const next = allowed[seat(allowed, target)]!;
    return next > cur ? { rung: next, downVotes: 0, via: 'up' } : { rung: cur, downVotes: 0, via: 'stay' };
  }
  // Drop straight to the rated rung (or the highest allowed under it): on the
  // same model a change of effort keeps the prompt cache.
  const lower = allowed[seat(allowed, target)]!;
  if (lower >= cur) return { rung: cur, downVotes: 0, via: 'stay' };
  if (ladder[lower]?.model !== ladder[cur]?.model) {
    const votes = input.current.downVotes + 1;
    if (votes < MODEL_EXIT_VOTES) return { rung: cur, downVotes: votes, via: 'held' };
  }
  return { rung: lower, downVotes: 0, via: 'down' };
}

/** Images and files a rich-text message carries ahead of its text (`![image](img_…)`). */
const LEADING_RESOURCES_RE = /^(?:\s*!?\[[^\]\n]*\]\((?:img|image|file|media)_[^)\s]*\))+/i;

/**
 * `/fable 帮我…` → the `fable` rung. Case-insensitive; the prefix must stand
 * alone. Images or files posted ahead of the text don't hide it.
 */
export function forcedRung(ladder: readonly AutoEffortRung[], text: string): number | undefined {
  const m = /^\s*\/([A-Za-z][\w-]*)(?:\s|$)/.exec(text.replace(LEADING_RESOURCES_RE, ''));
  if (!m) return undefined;
  const name = m[1]!.toLowerCase();
  const i = ladder.findIndex((r) => r.label.toLowerCase() === name);
  return i >= 0 ? i : undefined;
}

/** What may stand before a command on its line: the bot's name, a `【…】` label, a machine or rung prefix. */
const BEFORE_COMMAND_RE = /^\s*(?:(?:@\S+|【[^】]{1,40}】|\/(?:从机|主机)(?=\s))\s*)*/;
const CARD_CLICK_RE = /^\s*\[card-click\]\s*(\{.*\})\s*$/s;
/** Card buttons that start a command's real work; its other buttons (pick a tester, ask) are rated like any message. */
const CARD_START_ACTIONS = new Set(['confirm', 'supplement']);

/** `/antelope:jira-dev`, `antelope:jira-dev` and `/jira-dev` are the same command. */
function shortCommand(name: string): string {
  return `/${name.toLowerCase().replace(/^\//, '').split(':').pop()}`;
}

/** The command of `table` a line opens with, or whose card button was clicked to start its work. */
function startCommandOf(text: string, table: Readonly<Record<string, EffortLevel>>): string | undefined {
  const click = CARD_CLICK_RE.exec(text);
  if (click) {
    try {
      const value = JSON.parse(click[1]!) as { skill?: unknown; action?: unknown };
      if (typeof value.skill !== 'string' || !CARD_START_ACTIONS.has(String(value.action))) return undefined;
      const name = shortCommand(value.skill);
      return Object.hasOwn(table, name) ? name : undefined;
    } catch {
      return undefined;
    }
  }
  for (const line of text.replace(LEADING_RESOURCES_RE, '').split('\n')) {
    const head = /^\/[\w:-]+/.exec(line.replace(BEFORE_COMMAND_RE, ''))?.[0];
    if (head && Object.hasOwn(table, shortCommand(head))) return shortCommand(head);
  }
  return undefined;
}

/** The lowest rung a batch may run on because of the command it carries, and which command that is. */
export function commandStartRung(
  settings: Pick<AutoEffortSettings, 'ladder' | 'commandStart'>,
  texts: readonly string[],
): { rung: number; command: string } | undefined {
  let best: { rung: number; command: string } | undefined;
  for (const text of texts) {
    const command = startCommandOf(text, settings.commandStart);
    if (!command) continue;
    const want = EFFORT_RANK[settings.commandStart[command]!] ?? 0;
    let rung = 0;
    settings.ladder.forEach((r, i) => {
      if (r.manual || r.climbOnly || r.ownerOnly || r.model !== settings.ladder[0]?.model) return;
      if ((EFFORT_RANK[r.effort] ?? 0) <= want) rung = i;
    });
    if (!best || rung > best.rung) best = { rung, command };
  }
  return best;
}

/** The higher of two efforts. */
export function maxEffort(a: EffortLevel, b: EffortLevel): EffortLevel {
  return (EFFORT_RANK[a] ?? 0) >= (EFFORT_RANK[b] ?? 0) ? a : b;
}

export function isShortFollowUp(text: string, attachments: number): boolean {
  return attachments === 0 && text.trim().length <= SHORT_FOLLOW_UP_CHARS;
}

/** The rating prompt's system part: what each rung is for and the answer format. */
export function classifierSystemPrompt(ladder: readonly AutoEffortRung[]): string {
  // Manual rungs are not the rating's to pick.
  const rated = ladder.filter((r) => !r.manual);
  const levels = rated.map((r) => `- ${r.label}：${r.hint ?? `${r.model} · ${r.effort}`}`).join('\n');
  return [
    '你是任务难度分级器。根据用户发给编程与运维助手的消息，判断完成它需要的推理档位。',
    '档位从低到高：',
    levels,
    '规则：只看完成任务本身的难度，不看消息长短；对上一轮的简单跟进（继续、好的、照做）沿用当前档位；',
    '上一轮失败、超时，或用户说结果不对、还是不行时，倾向高一档。',
    '另外估一下工作量（和档位无关）：subagents 是需要拆给并行子 agent 的数量（多仓库、多区、多模块并行排查或批量扫描才拆，普通任务填 0）；',
    'background 表示是否要跑构建、全量测试或长时间后台等待；long 表示是否预计超过 30 分钟或需要建任务台账。',
    `只输出一个 JSON，不要其他文字：{"level":"${rated.map((r) => r.label).join('|')}","reason":"不超过 20 字","subagents":0,"background":false,"long":false}`,
  ].join('\n');
}

export interface ClassifierInput {
  text: string;
  quoted?: string;
  chatType: 'p2p' | 'group';
  /** Current rung label; undefined on a new conversation. */
  current?: string;
  last?: AutoEffortScopeState['last'];
}

const TEXT_LIMIT = 3000;
const QUOTE_LIMIT = 600;

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…（已截断）` : text;
}

export function classifierUserPrompt(input: ClassifierInput): string {
  const lines = [`会话：${input.chatType === 'p2p' ? '私聊' : '群聊'}`];
  if (input.current) {
    const last = input.last;
    const outcome = last?.terminal
      ? `；上一轮${last.durationMs !== undefined ? `用时 ${Math.max(1, Math.round(last.durationMs / 60_000))} 分钟，` : ''}结果 ${last.terminal}`
      : '';
    lines.push(`当前档位：${input.current}${outcome}`);
  } else {
    lines.push('当前档位：新会话');
  }
  if (input.quoted) lines.push(`用户引用的消息：\n${clip(input.quoted, QUOTE_LIMIT)}`);
  lines.push(`本轮消息：\n${clip(input.text, TEXT_LIMIT)}`);
  return lines.join('\n\n');
}

/** `{"level":"high",…}` somewhere in the answer → the rung index, reason and the work's scale. */
export function parseClassifierAnswer(
  ladder: readonly AutoEffortRung[],
  answer: string,
): ClassifierAnswer | undefined {
  const m = /\{[^{}]*\}/.exec(answer);
  if (!m) return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(m[0]);
  } catch {
    return undefined;
  }
  const level = (doc as { level?: unknown }).level;
  if (typeof level !== 'string') return undefined;
  const rung = ladder.findIndex((r) => !r.manual && r.label.toLowerCase() === level.trim().toLowerCase());
  if (rung < 0) return undefined;
  const reason = (doc as { reason?: unknown }).reason;
  const scale = parseScale(doc as Record<string, unknown>);
  return {
    rung,
    ...(typeof reason === 'string' && reason ? { reason: reason.slice(0, 60) } : {}),
    ...(scale ? { scale } : {}),
  };
}

/** The rating's answer: the rung, why, and what it said about the work (任务体量). */
export interface ClassifierAnswer {
  rung: number;
  reason?: string;
  scale?: RatingScale;
}

function parseScale(doc: Record<string, unknown>): RatingScale | undefined {
  const scale: RatingScale = {};
  const n = doc.subagents;
  if (typeof n === 'number' && Number.isFinite(n)) scale.subagents = Math.max(0, Math.min(9, Math.round(n)));
  if (typeof doc.background === 'boolean') scale.background = doc.background;
  if (typeof doc.long === 'boolean') scale.long = doc.long;
  return Object.keys(scale).length > 0 ? scale : undefined;
}

export interface ClassifyOptions {
  binary?: string;
  /** An empty directory: the call must not pick up a project's CLAUDE.md. */
  cwd: string;
  /** The account's token (see PickedAccount.env); empty for the CLI's own login. */
  env?: () => Record<string, string>;
  /** For the log. */
  scope?: string;
}

/** Tries per message; all of them share `timeoutMs`. */
const CLASSIFY_ATTEMPTS = 2;
/** A retry is only worth starting with this much of `timeoutMs` left (a rating takes 3–5 s). */
const CLASSIFY_RETRY_MIN_MS = 3_000;

/** Why one rating call gave nothing: it ran out of time, never started, exited non-zero, or answered off-format. */
type ClassifyFailure = { why: 'timeout' | 'spawn' | 'exit' | 'output' | 'answer'; detail?: string };

/**
 * Rate the message: one tool-less, session-less `claude -p` call, tried again
 * once when it fails. Never throws: undefined when both tries fail or the
 * time is up. Failures are logged with their cause, never with the message
 * or the model's answer.
 */
export async function classify(
  settings: AutoEffortSettings,
  input: ClassifierInput,
  opts: ClassifyOptions,
): Promise<ClassifierAnswer | undefined> {
  await mkdir(opts.cwd, { recursive: true }).catch(() => undefined);
  const deadline = Date.now() + settings.timeoutMs;
  for (let attempt = 1; ; attempt++) {
    const startedAt = Date.now();
    const result = await classifyOnce(settings, input, opts, deadline - startedAt);
    if ('rung' in result) return result;
    const retry = attempt < CLASSIFY_ATTEMPTS && deadline - Date.now() >= CLASSIFY_RETRY_MIN_MS;
    log.warn('auto-effort', 'rating-failed', {
      ...(opts.scope ? { scope: opts.scope } : {}),
      attempt,
      why: result.why,
      ...(result.detail ? { detail: result.detail } : {}),
      ms: Date.now() - startedAt,
      retry,
    });
    if (!retry) return undefined;
  }
}

async function classifyOnce(
  settings: AutoEffortSettings,
  input: ClassifierInput,
  opts: ClassifyOptions,
  timeoutMs: number,
): Promise<ClassifierAnswer | ClassifyFailure> {
  const args = [
    '-p',
    '--model',
    settings.classifierModel,
    '--effort',
    settings.classifierEffort,
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--no-session-persistence',
    '--output-format',
    'json',
    '--system-prompt',
    classifierSystemPrompt(settings.ladder),
  ];
  // The message goes through stdin, never argv (see ClaudeAdapter.spawnRun).
  const run = await new Promise<{ code: number | null; out: string; err: string } | ClassifyFailure>((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    const finish = (value: { code: number | null; out: string; err: string } | ClassifyFailure): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const child = spawnProcess(opts.binary ?? 'claude', args, {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Asked for on every try: a used-up account is no longer the one picked.
      env: mergeProcessEnv(process.env, opts.env?.() ?? {}),
    });
    trackAgentChild(child, opts.binary ?? 'claude');
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ why: 'timeout' });
    }, timeoutMs);
    child.stdout?.on('data', (buf: Buffer) => {
      if (out.length < 64_000) out += buf.toString('utf8');
    });
    child.stderr?.on('data', (buf: Buffer) => {
      if (err.length < 1_000) err += buf.toString('utf8');
    });
    child.once('error', (e: NodeJS.ErrnoException) => finish({ why: 'spawn', detail: e.code ?? e.name }));
    child.once('close', (code) => finish({ code, out, err }));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(classifierUserPrompt(input));
  });
  if ('why' in run) return run;
  let doc: { result?: unknown; is_error?: unknown } | undefined;
  try {
    doc = JSON.parse(run.out) as { result?: unknown; is_error?: unknown };
  } catch {
    /* not JSON: told apart below */
  }
  if (run.code !== 0 || doc?.is_error === true) {
    // On an error `result` is the CLI's own words ("You've hit your limit…"), not the model's.
    const said = (doc?.is_error === true && typeof doc.result === 'string' ? doc.result : run.err).trim().slice(0, 160);
    return { why: 'exit', detail: `code ${run.code}${said ? `: ${said}` : ''}` };
  }
  if (typeof doc?.result !== 'string') return { why: 'output', detail: `${run.out.length} chars` };
  return parseClassifierAnswer(settings.ladder, doc.result) ?? { why: 'answer', detail: `${doc.result.length} chars` };
}

type StateMap = Record<string, AutoEffortScopeState>;

/** Scopes untouched for this long are dropped at load. */
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;

function isScopeState(x: unknown): x is AutoEffortScopeState {
  if (!x || typeof x !== 'object') return false;
  const s = x as Partial<AutoEffortScopeState>;
  return typeof s.rung === 'number' && typeof s.downVotes === 'number' && typeof s.updatedAt === 'number';
}

/**
 * Each scope's rung, kept on disk so a restart doesn't drop a long
 * conversation back to the bottom. Also remembers models whose runs just
 * failed (see {@link MODEL_BLOCK_MS}), in memory only.
 */
export class AutoEffortStore {
  private data: StateMap = {};
  private readonly file: JsonFile;
  private readonly blocked = new Map<string, number>();

  constructor(path?: string) {
    this.file = new JsonFile(path, {
      mode: 0o600,
      onLoadError: (err, movedTo) => {
        log.warn('auto-effort', 'load-failed', { err: String(err), ...(movedTo ? { movedTo } : {}) });
        this.data = {};
      },
      onPersistError: (err) => log.warn('auto-effort', 'persist-failed', { err: String(err) }),
    });
  }

  async load(now: number = Date.now()): Promise<void> {
    const raw = await this.file.load();
    if (raw === undefined) return;
    if (!raw || typeof raw !== 'object') {
      log.warn('auto-effort', 'load-failed', { err: 'not an object' });
      this.data = {};
      return;
    }
    this.data = {};
    for (const [scope, entry] of Object.entries(raw)) {
      if (isScopeState(entry) && now - entry.updatedAt < MAX_AGE_MS) this.data[scope] = entry;
    }
  }

  get(scope: string): AutoEffortScopeState | undefined {
    return this.data[scope];
  }

  /** The scope's state when it belongs to the conversation `handle` resumes; undefined otherwise. */
  forConversation(scope: string, handle: string | undefined): AutoEffortScopeState | undefined {
    const state = this.data[scope];
    return state && handle && state.handle === handle ? state : undefined;
  }

  set(scope: string, state: Omit<AutoEffortScopeState, 'updatedAt'>, now: number = Date.now()): void {
    this.data[scope] = { ...state, updatedAt: now };
    this.schedulePersist();
  }

  blockModel(model: string, now: number = Date.now()): void {
    this.blocked.set(model, now + MODEL_BLOCK_MS);
  }

  blockedModels(now: number = Date.now()): Set<string> {
    const out = new Set<string>();
    for (const [model, until] of this.blocked) {
      if (until > now) out.add(model);
      else this.blocked.delete(model);
    }
    return out;
  }

  async flush(): Promise<void> {
    await this.file.flush();
  }

  private schedulePersist(): void {
    this.file.write(JSON.stringify(this.data));
  }
}

/**
 * `preferences.autoEffort` → settings, or undefined when off. Malformed parts
 * fall back to the defaults. Claude only: the ladder names Claude models and
 * the rating call runs `claude`.
 */
export function resolveAutoEffort(
  pref: AutoEffortPreference | undefined,
  agentKind: AgentKind = 'claude',
): AutoEffortSettings | undefined {
  if (pref?.enabled !== true || agentKind !== 'claude') return undefined;
  const validRung = (r: unknown): r is AutoEffortRung => {
    const x = r as Partial<AutoEffortRung> | undefined;
    return (
      typeof x?.label === 'string' &&
      /^[A-Za-z][\w-]*$/.test(x.label) &&
      typeof x.model === 'string' &&
      x.model.length > 0 &&
      EFFORT_LEVELS.includes(x.effort as EffortLevel)
    );
  };
  const ladder =
    Array.isArray(pref.ladder) && pref.ladder.length > 0 && pref.ladder.every(validRung)
      ? pref.ladder.map((r) => ({ ...r }))
      : DEFAULT_AUTO_EFFORT_LADDER.map((r) => ({ ...r }));
  const timeout = pref.timeoutMs;
  return {
    ladder,
    classifierModel: typeof pref.classifierModel === 'string' && pref.classifierModel ? pref.classifierModel : 'opus',
    classifierEffort: EFFORT_LEVELS.includes(pref.classifierEffort as EffortLevel)
      ? (pref.classifierEffort as EffortLevel)
      : 'medium',
    timeoutMs:
      typeof timeout === 'number' && Number.isFinite(timeout) ? Math.min(Math.max(timeout, 3_000), 60_000) : 20_000,
    quotaLine:
      typeof pref.quotaLine === 'number' && pref.quotaLine > 0 && pref.quotaLine <= 100 ? pref.quotaLine : 90,
    commandStart: { ...DEFAULT_COMMAND_START, ...validCommandStart(pref.commandStart) },
  };
}

function validCommandStart(raw: unknown): Record<string, EffortLevel> {
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>)
      .filter(([name, effort]) => name.trim() !== '' && EFFORT_LEVELS.includes(effort as EffortLevel))
      .map(([name, effort]) => [shortCommand(name.trim()), effort as EffortLevel]),
  );
}
