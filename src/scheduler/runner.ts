import type { LarkChannel, MentionInfo } from '@larksuite/channel';
import { agentAccountName } from '../agent/account';
import { agentCapability } from '../agent/capability';
import { agentDescriptor } from '../agent/registry';
import { modelLabel, resolveEffortArg } from '../agent/models';
import { processAgentStream } from '../bot/agent-stream';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import { writeRunContext, type RunContext } from '../core/run-context';
import { answerPosts } from '../card/answer-post';
import { CARD_BYTE_BUDGET, cardBytes } from '../card/card-budget';
import { renderFinalCard } from '../card/final-card';
import { renderCard, type RunCardRenderOptions } from '../card/run-renderer';
import type { RunState } from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { answerOnlyReply, answerTextOf, finalAnswerState, stripControlMarkers } from '../card/run-state';
import { AT_INSTRUCTION, OWNER_BRIEF_INSTRUCTION, planAtNotice, planOwnerNotice } from '../card/owner-notify';
import { deliverCodeNatively } from '../card/code-delivery';
import { promptSection, relevantNotesSection } from '../agent/prompt';
import { buildKnowledgeContext, nativeSkillOption } from '../knowledge/inject';
import { isCreator } from '../policy/access';
import { findRelevantNotes } from '../knowledge/relevance';
import type { Controls } from '../commands/types';
import {
  ALL_EFFORT_LEVELS,
  effortPrefForChat,
  getCronRunMaxMs,
  getFinalCardPreference,
  getMessageReplyMode,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  isOwnerNotifyChat,
  resolveBotOverload,
  type EffortLevel,
} from '../config/schema';
import { log } from '../core/logger';
import { canUseDm, canUseGroup } from '../policy/access';
import type { RunExecutor } from '../runtime/run-executor';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { describeCron } from './cron';
import { jobTitleMd, type JobRunRecord, type ScheduledJob } from './types';
import { formatDateTime } from '../core/time-format';
import { scopeKey } from '../core/scope-key';
import { paths } from '../config/paths';

export interface JobRunnerDeps {
  channel: LarkChannel;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  controls: Controls;
}

/** Session scope for a job — one conversation per job, never shared with a chat. */
export function jobScopeId(jobId: string): string {
  return `cron:${jobId}`;
}

/** The effort a job runs at: its own, else its chat's. Pass it through `resolveEffortArg` for the per-agent gating. */
export function jobEffort(
  job: Pick<ScheduledJob, 'effort' | 'chatId'>,
  prefs: Parameters<typeof effortPrefForChat>[0],
): EffortLevel | undefined {
  return job.effort && ALL_EFFORT_LEVELS.includes(job.effort) ? job.effort : effortPrefForChat(prefs, job.chatId);
}

/**
 * Run one scheduled job end to end: re-check the creator's access, submit the
 * run, drain it, and deliver the result into the job's chat.
 *
 * Never throws — a scheduler tick must survive one bad job, so every failure
 * comes back as a {@link JobRunRecord} with `ok: false` instead.
 */
export async function runScheduledJob(
  deps: JobRunnerDeps,
  job: ScheduledJob,
): Promise<JobRunRecord> {
  const startedAt = Date.now();
  const fail = (error: string): JobRunRecord => ({
    startedAt,
    finishedAt: Date.now(),
    ok: false,
    error,
  });

  // The creator's access is authority, re-evaluated on every fire: a job must
  // not outlive the permission that created it (`/remove user @them` has to
  // disarm whatever they scheduled, without anyone hunting for job ids).
  const access =
    job.chatType === 'p2p'
      ? canUseDm(deps.controls.profileConfig, deps.controls, job.creatorId)
      : canUseGroup(deps.controls.profileConfig, deps.controls, job.chatId, job.creatorId);
  if (!access.ok) {
    log.warn('scheduler', 'job-access-denied', { jobId: job.id, reason: access.reason });
    return fail(`创建者已无权限（${access.reason}）`);
  }

  const scopeId = jobScopeId(job.id);
  // The job remembers where it was created; without this the run would land in
  // whatever directory the scope happens to hold (or the profile default).
  if (job.cwd) deps.workspaces.setCwd(scopeId, job.cwd);
  // `fresh` is the default for a reason: a daily job that resumed forever would
  // drag a year of unrelated transcript into every run.
  if (job.session === 'fresh') deps.sessions.clear(scopeId);

  const capability = agentCapability(deps.controls.profileConfig);

  // Who the run is for, for scripts it runs (the device-command ledger): the
  // job's creator, whose access this fire was authorized under.
  const ownerRun = isCreator(deps.controls, job.creatorId);
  const runContext: RunContext = {
    scope: scopeId,
    chatId: job.chatId,
    mode: job.chatType,
    // A topic job's own topic is unknown to be a group's or a private chat's.
    ...(job.chatType !== 'topic' ? { chatType: job.chatType } : {}),
    ...(job.threadId ? { threadId: job.threadId } : {}),
    senders: [{ openId: job.creatorId, type: 'user' }],
    ownerRun,
    publicDm: job.chatType === 'p2p' && !ownerRun && Boolean(deps.controls.profileConfig.access.publicDm?.enabled),
    // The topic-send guard needs an anchor to point a topic job's sends back
    // into its topic: the message that created the job (主人 2026-12-07 定：话题里拦).
    messageIds: job.chatType === 'topic' && job.threadId && job.anchorMessageId ? [job.anchorMessageId] : [],
    updatedAt: new Date(startedAt).toISOString(),
    source: 'cron',
    jobId: job.id,
  };
  const runContextFile = writeRunContext(paths.profileDir, runContext);

  const flow = await startRunFlow({
    scopeId,
    scope: {
      source: 'cron',
      actorId: job.creatorId,
      chatId: job.chatId,
      ...(job.threadId ? { threadId: job.threadId } : {}),
    },
    prompt: await buildJobPrompt(deps, job, startedAt),
    attachments: [],
    access,
    capability,
    profileConfig: deps.controls.profileConfig,
    sessions: deps.sessions,
    ...(deps.sessionCatalog ? { sessionCatalog: deps.sessionCatalog } : {}),
    workspaces: deps.workspaces,
    executor: deps.executor,
    now: Date.now(),
    ...(runContextFile ? { runContextFile } : {}),
    // 任务体量: the job's past runs size the next one.
    sizeKey: `job:${job.id}`,
    // Jobs are not rated: their own effort, else the chat's.
    pickLevel: async () => ({ effort: jobEffort(job, deps.controls.profileConfig.preferences) }),
    observability: {
      profile: deps.controls.profile,
      agent: capability.agentId,
      source: 'cron',
      stage: 'submit',
    },
  });
  if (!flow.ok) {
    log.info('scheduler', 'job-rejected', { jobId: job.id, code: flow.rejectReason.code });
    return {
      ...fail(flow.rejectReason.userVisible),
      ...(flow.rejectReason.code === 'reconnect-in-progress' ? { terminal: NOT_STARTED } : {}),
    };
  }

  log.info('scheduler', 'job-started', {
    jobId: job.id,
    runId: flow.execution.runId,
    cwd: flow.cwdRealpath,
    resumed: Boolean(flow.resumeFrom),
  });

  // The idle watchdog only catches a silent agent; one that keeps working
  // past `cronRunMaxMinutes` is stopped the same way, so it cannot hold a
  // slot (and with it every job queued behind) for hours.
  const maxMs = getCronRunMaxMs(deps.controls.cfg);
  let overran = false;
  const cap = maxMs
    ? setTimeout(() => {
        overran = true;
        const { handle } = flow.execution;
        handle.interrupted = true;
        log.warn('scheduler', 'job-overran', { jobId: job.id, maxMinutes: maxMs / 60_000 });
        void handle.run.stop().catch(() => {
          /* stop errors are non-fatal */
        });
      }, maxMs)
    : undefined;

  let state: RunState;
  try {
    state = await processAgentStream(
      flow.execution.handle,
      flow.execution.subscribe(),
      scopeId,
      getRunIdleTimeoutMs(deps.controls.cfg),
      (event) =>
        recordRunSessionEvent({
          scopeId,
          sessions: deps.sessions,
          ...(deps.sessionCatalog ? { sessionCatalog: deps.sessionCatalog } : {}),
          capability,
          policy: flow.policy,
          event,
        }),
      async () => {},
    );
  } catch (err) {
    log.fail('scheduler', err, { jobId: job.id, step: 'stream' });
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    if (cap) clearTimeout(cap);
  }

  const emptyError = emptyErrorOf(state);
  if (emptyError !== undefined) {
    // Nothing to deliver but the failure, and the scheduler's notice says that.
    const record: JobRunRecord = {
      startedAt,
      finishedAt: Date.now(),
      ok: false,
      terminal: EMPTY_ERROR,
      error: emptyError,
    };
    log.warn('scheduler', 'job-empty-error', { jobId: job.id, durationMs: record.finishedAt - startedAt, error: emptyError });
    const owner = ownerNotifyTarget(deps, job);
    const notice =
      owner && !repeatsEmptyError(job, record)
        ? planOwnerNotice({ ownerId: owner, terminal: 'error', answerText: undefined, error: emptyError, excludeAt: atExclusions(deps) })
        : undefined;
    if (notice) {
      await sendToJobChat(deps, job, { text: notice.text }, notice.mentions).catch((err: unknown) => {
        log.warn('scheduler', 'owner-notice-failed', { jobId: job.id, err: String(err) });
      });
    }
    return record;
  }

  // The same cut a chat reply gets: final-card and text (textReplyFinalOnly)
  // carry only the answer the run ends on. Cut before the markers are
  // stripped (a [[NO_REPLY]] answer must still be the answer).
  const replyMode = getMessageReplyMode(deps.controls.cfg);
  const cut = answerOnlyReply(replyMode, deps.controls.cfg) ? finalAnswerState(state) : state;
  const shown = stripControlMarkers(cut);
  const visible = getShowToolCalls(deps.controls.cfg)
    ? shown
    : { ...shown, blocks: shown.blocks.filter((b) => b.kind !== 'tool'), reasoning: { content: '', active: false } };

  await deliver(deps, job, visible, replyMode).catch((err: unknown) => {
    log.fail('scheduler', err, { jobId: job.id, step: 'deliver' });
  });

  // 结果提醒主人: in the chats the owner reads results in, @ them with a line.
  const ownerId = ownerNotifyTarget(deps, job);
  if (ownerId) {
    const notice = planOwnerNotice({
      ownerId,
      terminal: overran ? 'error' : state.terminal,
      answerText: answerTextOf(state),
      ...(overran ? { error: `运行超过 ${maxMs! / 60_000} 分钟上限，已停止` } : state.errorMsg ? { error: state.errorMsg } : {}),
      excludeAt: atExclusions(deps),
    });
    if (notice) {
      await sendToJobChat(deps, job, { text: notice.text }, notice.mentions).catch((err: unknown) => {
        log.warn('scheduler', 'owner-notice-failed', { jobId: job.id, err: String(err) });
      });
    }
  } else if (job.chatType !== 'p2p' && !overran) {
    // [[AT…]] outside an owner-notify chat: the same hand-off a chat run sends —
    // one message that really @s the people the answer names.
    const notice = planAtNotice({ terminal: state.terminal, answerText: answerTextOf(state), excludeAt: atExclusions(deps) });
    if (notice) {
      await sendToJobChat(deps, job, { text: notice.text }, notice.mentions).catch((err: unknown) => {
        log.warn('scheduler', 'at-notice-failed', { jobId: job.id, err: String(err) });
      });
    }
  }

  const ok = state.terminal === 'done';
  // Stopped by the cap, not by a person or a shutdown: its own terminal, so
  // the scheduler counts it as a failure rather than a restart to replay.
  const terminal = !ok && overran ? 'max_duration' : state.terminal;
  log.info('scheduler', 'job-finished', {
    jobId: job.id,
    terminal,
    durationMs: Date.now() - startedAt,
  });
  return {
    startedAt,
    finishedAt: Date.now(),
    ok,
    terminal,
    ...(ok
      ? {}
      : {
          error:
            terminal === 'max_duration'
              ? `运行超过 ${maxMs! / 60_000} 分钟上限，已停止`
              : (state.errorMsg ?? `运行结束状态：${state.terminal}`),
        }),
  };
}

/** The bridge was reconnecting, restarting or handing over: the slot is still to be run. */
export const NOT_STARTED = 'not_started';
/** The run ended in an error without an answer: reported, but the job itself is not at fault. */
export const EMPTY_ERROR = 'empty_error';
/** The same account trouble hits every run until it is fixed: one notice per job in this time. */
const EMPTY_ERROR_REPEAT_MS = 6 * 60 * 60_000;

/**
 * What went wrong when the agent flagged its turn as failed and had no answer
 * of its own — nothing at all, or only the error message. Undefined otherwise:
 * a job may well end without output, and an answer is delivered as it is.
 */
function emptyErrorOf(state: RunState): string | undefined {
  if (state.terminal !== 'done' || state.failure === undefined) return undefined;
  const answer = answerTextOf(state)?.trim() ?? '';
  // `failure` is capped in length, so the message may run on past it.
  return !answer || answer.startsWith(state.failure) ? state.failure : undefined;
}

/** Whether this job already told its chat about the same trouble a short while ago. */
export function repeatsEmptyError(job: ScheduledJob, record: JobRunRecord): boolean {
  const last = job.lastRun;
  return (
    record.terminal === EMPTY_ERROR &&
    last?.terminal === EMPTY_ERROR &&
    record.startedAt - (last.notifiedAt ?? last.startedAt) < EMPTY_ERROR_REPEAT_MS
  );
}

/**
 * Deliver the finished run into the job's chat.
 *
 * A scheduled run has no message to stream a reply onto and nobody is
 * necessarily watching when it starts, so the result goes out as one finished
 * message rather than a live card. In a topic group it replies to the message
 * that created the job, which is the only way to land inside that topic.
 */
async function deliver(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  state: RunState,
  replyMode: ReturnType<typeof getMessageReplyMode>,
): Promise<void> {
  const body = renderText(state);
  if (!body.trim()) {
    log.info('scheduler', 'deliver-skip-empty', { jobId: job.id });
    return;
  }
  const header = `⏰ 定时任务 ${jobTitleMd(job)} · ${scheduleLabel(job)}`;
  if (replyMode === 'card') {
    const options = await cardOptions(deps, job);
    const cardOf = (s: RunState): object => renderCard(headedState(s, header), options);
    const sent = await sendToJobChat(deps, job, { card: cardOf(state) });
    await followWithCode(deps, job, state, sent, cardOf, false);
    return;
  }
  if (replyMode === 'final-card') {
    const pref = getFinalCardPreference(deps.controls.cfg);
    const cardOf = (s: RunState): object | undefined =>
      renderFinalCard(s, {
        botName: deps.channel.botIdentity?.name ?? deps.controls.profile,
        headerTemplate: pref.headerTemplate,
        ...(pref.headerIcon ? { headerIcon: pref.headerIcon } : {}),
        banner: header,
      });
    const card = cardOf(state);
    if (card && cardBytes(card) <= CARD_BYTE_BUDGET) {
      try {
        const sent = await sendToJobChat(deps, job, { card });
        await followWithCode(deps, job, state, sent, cardOf, true);
        return;
      } catch (err) {
        // Feishu refused the card (e.g. too many tables): the answer still lands, as posts.
        log.warn('scheduler', 'final-card-failed', { jobId: job.id, err: String(err) });
      }
    }
  }
  // text / markdown (and a final card that did not go): posts, so code blocks
  // copy whole and keep their `$$`; the banner opens the first one.
  for (const post of answerPosts(`${header}\n\n${body}`)) await sendToJobChat(deps, job, { post });
}

/**
 * A card's code blocks have no copy icon: as a chat reply does, the code (in
 * `final-card`, or the whole answer in `card` mode) follows the card as rich
 * text, and the card points down at it. Failures leave the card as it was.
 */
async function followWithCode(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  state: RunState,
  sent: { messageId?: string; threaded: boolean } | undefined,
  cardOf: (state: RunState) => object | undefined,
  codeOnly: boolean,
): Promise<void> {
  const messageId = sent?.messageId;
  if (!messageId) return;
  await deliverCodeNatively({
    channel: deps.channel,
    chatId: job.chatId,
    scope: `cron:${job.id}`,
    sendOpts: sent.threaded && job.anchorMessageId ? { replyTo: job.anchorMessageId, replyInThread: true } : {},
    state,
    locale: 'zh',
    codeOnly,
    updateCard: async (moved) => {
      const card = cardOf(moved);
      if (card) await deps.channel.updateCard(messageId, card);
    },
  });
}

/** Post a plain notice (failure, auto-disable) into the job's chat. */
export async function notifyJobChat(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  markdown: string,
): Promise<void> {
  await sendToJobChat(deps, job, { markdown }).catch((err: unknown) => {
    log.warn('scheduler', 'notify-failed', { jobId: job.id, err: String(err) });
  });
}

/**
 * open_ids an `[[AT…]]` in a job's answer never @-mentions: the bot itself and
 * the bots the config knows — the same list a chat run uses, minus the batch
 * (a job has no incoming messages). A real @ wakes a bot; two bots @-ing each
 * other loop.
 */
function atExclusions(deps: JobRunnerDeps): Set<string> {
  const out = new Set<string>();
  const self = deps.channel.botIdentity?.openId;
  if (self) out.add(self);
  const overload = resolveBotOverload(deps.controls.cfg);
  for (const id of overload?.exceptBots ?? []) out.add(id);
  for (const entry of overload?.botOwners ?? []) for (const id of entry.ids) out.add(id);
  return out;
}

/** The owner to @ after this job's runs, when its chat is an owner-notify chat. */
function ownerNotifyTarget(deps: JobRunnerDeps, job: ScheduledJob): string | undefined {
  const ownerId = deps.controls.botOwnerId;
  return ownerId && isOwnerNotifyChat(deps.controls.cfg, job.chatId) ? ownerId : undefined;
}

async function sendToJobChat(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  payload: { markdown: string } | { card: object } | { text: string } | { post: object },
  mentions?: MentionInfo[],
): Promise<{ messageId?: string; threaded: boolean }> {
  const withMentions = mentions && mentions.length > 0 ? { mentions } : {};
  const threaded =
    job.threadId && job.anchorMessageId
      ? { replyTo: job.anchorMessageId, replyInThread: true, ...withMentions }
      : undefined;
  if (threaded) {
    try {
      const result = await deps.channel.send(job.chatId, payload, threaded);
      return { ...(result?.messageId ? { messageId: result.messageId } : {}), threaded: true };
    } catch (err) {
      // The anchor can be recalled or expire; a job whose topic anchor is gone
      // should still deliver, just at chat level.
      log.warn('scheduler', 'thread-send-failed', { jobId: job.id, err: String(err) });
    }
  }
  const result = await deps.channel.send(job.chatId, payload, withMentions);
  return { ...(result?.messageId ? { messageId: result.messageId } : {}), threaded: false };
}

async function cardOptions(deps: JobRunnerDeps, job: ScheduledJob): Promise<RunCardRenderOptions> {
  const { profileConfig } = deps.controls;
  return {
    meta: {
      title: deps.channel.botIdentity?.name ?? deps.controls.profile,
      agent: profileConfig.agentKind,
      model: modelLabel(profileConfig.agentKind, profileConfig.preferences.model),
      effort: resolveEffortArg(profileConfig.agentKind, jobEffort(job, profileConfig.preferences)),
      provider: agentDescriptor(profileConfig.agentKind).provider,
      sponsor: await agentAccountName(profileConfig),
    },
  };
}

/** Put the job banner in front of the rendered answer so the card self-identifies. */
function headedState(state: RunState, header: string): RunState {
  return {
    ...state,
    blocks: [{ kind: 'text', content: `${header}\n\n`, streaming: false }, ...state.blocks],
  };
}

export function scheduleLabel(job: ScheduledJob): string {
  if (job.schedule.kind === 'cron') return describeCron(job.schedule.expr);
  return `单次 ${formatDateTime(job.schedule.at)}`;
}


/**
 * A slot fired well after its time was missed or cut short — by a restart, or
 * by the other machine of a pair going down halfway through it. A restart takes
 * seconds, so a run of this very slot that was cut short counts however soon.
 */
const REPLAY_AFTER_MS = 2 * 60_000;
const REPLAY_INSTRUCTION =
  '这一次比计划时间晚：之前可能已经跑过一部分（进程重启、或当时值班的另一台机器中断）。' +
  '先核对已有的产出（台账、已发的消息、已建的单子），已经做完的不要重复做，尤其不要重复发消息、建单、下发指令。';

function isReplay(job: ScheduledJob, firedAt: number): boolean {
  if (job.nextRunAt === undefined) return false;
  if (job.lastRun?.terminal === 'interrupted' && job.lastRun.startedAt >= job.nextRunAt) return true;
  return firedAt - job.nextRunAt > REPLAY_AFTER_MS;
}

/**
 * Frame the ask so the agent knows it is running unattended: nobody is waiting
 * to answer a clarifying question, and the reply lands in a chat as-is.
 *
 * The job's own chat memory and the profile's skill index come along too: a
 * scheduled run has no conversation to pick context up from, so without this it
 * would be the one place the bot forgets everything it was taught.
 */
async function buildJobPrompt(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  firedAt: number,
): Promise<string> {
  const store = deps.controls.knowledge;
  // Chat memory is keyed by the *originating* chat's scope, not the job's own
  // `cron:<id>` scope — the job should inherit what that conversation taught
  // the bot, which is where it was created.
  const originScope = scopeKey(job.chatId, job.threadId);
  // A job the owner set up in their own private chat sees what that chat sees.
  const ownerPrivate = job.chatType === 'p2p' && isCreator(deps.controls, job.creatorId);
  const knowledge = store
    ? await buildKnowledgeContext({
        store,
        scopeId: originScope,
        ownerPrivate,
        ...nativeSkillOption(deps.controls.profileConfig.agentKind),
      }).catch(() => undefined)
    : undefined;
  const relevant = store
    ? await findRelevantNotes({ store, scopeId: originScope, ownerPrivate, query: job.prompt }).catch(() => undefined)
    : undefined;
  const relevantSection = relevant ? relevantNotesSection(relevant) : undefined;
  return [
    ...(knowledge ? [promptSection('bridge_knowledge', knowledge), ''] : []),
    ...(relevantSection ? [relevantSection, ''] : []),
    `[定时任务 ${job.id}]`,
    `本次运行由 bridge 调度器在 ${formatDateTime(firedAt)} 触发（${scheduleLabel(job)}），没有人在旁边等着回答追问。`,
    '请直接完成任务并给出可以直接发到群里的结论；需要澄清的地方按最合理的假设推进，并在结论里说明假设。',
    ...(isReplay(job, firedAt) ? [REPLAY_INSTRUCTION] : []),
    ...(ownerNotifyTarget(deps, job) ? [OWNER_BRIEF_INSTRUCTION] : []),
    ...(job.chatType !== 'p2p' ? [AT_INSTRUCTION] : []),
    '',
    '任务内容：',
    job.prompt,
  ].join('\n');
}
