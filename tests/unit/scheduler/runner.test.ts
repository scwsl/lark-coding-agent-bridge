import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ startRunFlow: vi.fn(), recordRunSessionEvent: vi.fn() }));

vi.mock('../../../src/bot/run-flow', () => ({
  startRunFlow: mocks.startRunFlow,
  recordRunSessionEvent: mocks.recordRunSessionEvent,
}));

const { runScheduledJob, jobEffort, jobScopeId } = await import('../../../src/scheduler/runner');
const { createDefaultProfileConfig } = await import('../../../src/config/profile-schema');
import type { AgentEvent } from '../../../src/agent/types';
import type { ScheduledJob } from '../../../src/scheduler/types';

const OWNER = 'ou_owner';

const sent: Array<{ chatId: string; payload: Record<string, unknown>; opts?: unknown }> = [];

const profileConfig = createDefaultProfileConfig({
  agentKind: 'claude',
  accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
});

function makeDeps(
  overrides: { clear?: () => void; setCwd?: () => void; preferences?: Record<string, unknown> } = {},
) {
  return {
    channel: {
      send: vi.fn(async (chatId: string, payload: Record<string, unknown>, opts?: unknown) => {
        sent.push({ chatId, payload, ...(opts ? { opts } : {}) });
        return { messageId: 'om_out' };
      }),
      updateCard: vi.fn(async () => {}),
      botIdentity: { openId: 'ou_bot', name: 'bot' },
    },
    executor: {},
    sessions: { clear: overrides.clear ?? vi.fn(), getRaw: vi.fn(), resumeFor: vi.fn() },
    workspaces: { setCwd: overrides.setCwd ?? vi.fn(), cwdFor: vi.fn() },
    controls: {
      profile: 'claude',
      profileConfig,
      cfg: { accounts: profileConfig.accounts, preferences: overrides.preferences ?? {} },
      botOwnerId: OWNER,
      ownerRefreshState: 'ok',
    },
  } as never;
}

function job(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  return {
    id: 'abc123',
    prompt: '看一下昨天的日志',
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    chatId: 'oc_chat',
    chatType: 'group',
    creatorId: OWNER,
    session: 'fresh',
    enabled: true,
    createdAt: 0,
    ...overrides,
  };
}

/** A flow whose run emits `events` then completes. */
function flowEmitting(events: AgentEvent[]) {
  return {
    ok: true as const,
    execution: {
      runId: 'run_1',
      handle: { interrupted: false, run: { stop: vi.fn() } },
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (const event of events) yield event;
        },
      }),
    },
    policy: { policyFingerprint: 'fp' },
    cwdRealpath: '/repo',
  };
}

const answer: AgentEvent[] = [
  { type: 'text', delta: '昨天有两次构建失败' },
  { type: 'done', terminationReason: 'normal' },
];

beforeEach(() => {
  sent.length = 0;
  mocks.startRunFlow.mockReset();
  mocks.recordRunSessionEvent.mockReset();
});

/** A flow whose agent says something, then keeps working until stopped. */
function flowThatNeverEnds() {
  let wake!: () => void;
  const stopped = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const stop = vi.fn(async () => wake());
  return {
    stop,
    flow: {
      ok: true as const,
      execution: {
        runId: 'run_1',
        handle: { interrupted: false, run: { stop } },
        subscribe: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'text', delta: '巡检做到一半' } as AgentEvent;
            await stopped;
          },
        }),
      },
      policy: { policyFingerprint: 'fp' },
      cwdRealpath: '/repo',
    },
  };
}

describe('scheduled job runs', () => {
  it('stops a run that outlasts cronRunMaxMinutes and records it as failed', async () => {
    vi.useFakeTimers();
    try {
      const { stop, flow } = flowThatNeverEnds();
      mocks.startRunFlow.mockResolvedValue(flow);

      const pending = runScheduledJob(makeDeps({ preferences: { cronRunMaxMinutes: 1 } }), job());
      await vi.advanceTimersByTimeAsync(59_000);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      const record = await pending;

      expect(stop).toHaveBeenCalled();
      expect(record.ok).toBe(false);
      expect(record.terminal).toBe('max_duration');
      expect(record.error).toContain('1 分钟上限');
      // What it had done so far still reaches the chat.
      expect(JSON.stringify(sent[0]?.payload)).toContain('巡检做到一半');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a run that finishes inside the cap alone', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const record = await runScheduledJob(makeDeps({ preferences: { cronRunMaxMinutes: 30 } }), job());
    expect(record.ok).toBe(true);
    expect(record.terminal).toBe('done');
  });

  it('runs the job and delivers the answer to its chat', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const deps = makeDeps();

    const record = await runScheduledJob(deps, job());

    expect(record.ok).toBe(true);
    expect(record.terminal).toBe('done');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatId).toBe('oc_chat');
    expect(JSON.stringify(sent[0]?.payload)).toContain('昨天有两次构建失败');
    expect(JSON.stringify(sent[0]?.payload)).toContain('abc123');
  });

  it('says so when it runs late: an earlier attempt may have got halfway', async () => {
    mocks.startRunFlow.mockImplementation(async () => flowEmitting(answer));
    const promptOf = (n: number) => mocks.startRunFlow.mock.calls[n]?.[0]?.prompt as string;
    await runScheduledJob(makeDeps(), { ...job(), nextRunAt: Date.now() - 20_000 });
    await runScheduledJob(makeDeps(), { ...job(), nextRunAt: Date.now() - 600_000 });
    expect(promptOf(0)).not.toContain('比计划时间晚');
    expect(promptOf(1)).toContain('比计划时间晚');
  });

  it('says so when this very slot was cut short, even if a restart took only seconds', async () => {
    mocks.startRunFlow.mockImplementation(async () => flowEmitting(answer));
    const promptOf = (n: number) => mocks.startRunFlow.mock.calls[n]?.[0]?.prompt as string;
    const slot = Date.now() - 20_000;
    const cut = (startedAt: number) => ({ startedAt, finishedAt: startedAt + 5_000, ok: false, terminal: 'interrupted' });
    await runScheduledJob(makeDeps(), { ...job(), nextRunAt: slot, lastRun: cut(slot + 1_000) });
    // Cut short a day ago, this slot is on time.
    await runScheduledJob(makeDeps(), { ...job(), nextRunAt: slot, lastRun: cut(slot - 86_400_000) });
    expect(promptOf(0)).toContain('可能已经跑过一部分');
    expect(promptOf(1)).not.toContain('可能已经跑过一部分');
  });

  it('runs under its own scope and remembers the job’s working directory', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const setCwd = vi.fn();
    const deps = makeDeps({ setCwd });

    await runScheduledJob(deps, job({ cwd: '/repo/service' }));

    expect(setCwd).toHaveBeenCalledWith(jobScopeId('abc123'), '/repo/service');
    expect(mocks.startRunFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeId: 'cron:abc123',
        scope: expect.objectContaining({ source: 'cron', actorId: OWNER, chatId: 'oc_chat' }),
      }),
    );
  });

  it('runs at the job’s own effort, else at the chat’s', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job({ effort: 'high' }));
    const input = mocks.startRunFlow.mock.calls[0]![0] as { pickLevel: () => Promise<unknown> };
    await expect(input.pickLevel()).resolves.toEqual({ effort: 'high' });

    const prefs = { effort: 'medium' as const, chatEffort: { oc_chat: 'xhigh' as const } };
    expect(jobEffort(job({ effort: 'high' }), prefs)).toBe('high');
    expect(jobEffort(job(), prefs)).toBe('xhigh');
    expect(jobEffort(job({ chatId: 'oc_other' }), prefs)).toBe('medium');
    // A mistyped level in jobs.json is as good as none.
    expect(jobEffort(job({ effort: 'hihg' as never }), prefs)).toBe('xhigh');
  });

  it('starts a fresh session by default and keeps one when asked to continue', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const clear = vi.fn();

    await runScheduledJob(makeDeps({ clear }), job());
    expect(clear).toHaveBeenCalledWith('cron:abc123');

    clear.mockClear();
    await runScheduledJob(makeDeps({ clear }), job({ session: 'continue' }));
    expect(clear).not.toHaveBeenCalled();
  });

  it('tells a slot nothing ran in from one that failed', async () => {
    const reject = (code: string) => ({ ok: false, rejectReason: { code, userVisible: '稍后再试' } });
    mocks.startRunFlow.mockResolvedValueOnce(reject('reconnect-in-progress')).mockResolvedValueOnce(reject('pool-full'));
    expect(await runScheduledJob(makeDeps(), job())).toMatchObject({ ok: false, terminal: 'not_started' });
    expect((await runScheduledJob(makeDeps(), job())).terminal).toBeUndefined();
  });

  it('refuses to run when the creator lost access, without starting the agent', async () => {
    const deps = makeDeps();
    // Not the owner, not on any allowlist.
    const record = await runScheduledJob(deps, job({ creatorId: 'ou_stranger' }));

    expect(record.ok).toBe(false);
    expect(record.error).toContain('创建者已无权限');
    expect(mocks.startRunFlow).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('reports a rejected run instead of delivering an empty answer', async () => {
    mocks.startRunFlow.mockResolvedValue({
      ok: false,
      rejectReason: { code: 'run-already-active', userVisible: '当前会话已有运行在执行' },
    });

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(false);
    expect(record.error).toContain('当前会话已有运行在执行');
    expect(sent).toHaveLength(0);
  });

  it('marks a failed agent run as failed', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'error', message: 'claude exited 1', terminationReason: 'failed' }]),
    );

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(false);
    expect(record.terminal).toBe('error');
  });

  it('delivers into the topic it was created in, falling back to chat level', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const deps = makeDeps();
    const topicJob = job({ threadId: 'omt_1', anchorMessageId: 'om_anchor', chatType: 'topic' });

    await runScheduledJob(deps, topicJob);
    expect(sent[0]?.opts).toEqual({ replyTo: 'om_anchor', replyInThread: true });

    // Anchor gone (recalled message): the result still has to arrive.
    sent.length = 0;
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const failingDeps = makeDeps();
    (failingDeps as { channel: { send: ReturnType<typeof vi.fn> } }).channel.send = vi
      .fn()
      .mockRejectedValueOnce(new Error('message not found'))
      .mockImplementationOnce(async (chatId: string, payload: Record<string, unknown>) => {
        sent.push({ chatId, payload });
        return { messageId: 'om_out' };
      });

    await runScheduledJob(failingDeps, topicJob);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toBeUndefined();
  });

  it('skips delivery when the agent produced nothing', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'done', terminationReason: 'normal' }]),
    );

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['nothing at all', []],
    ['only the error message', [{ type: 'text', delta: 'API Error: 403 no access' }]],
  ] as Array<[string, AgentEvent[]]>)('is a failure when the turn ended in an error with %s', async (_name, events) => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([...events, { type: 'done', terminationReason: 'normal', failure: 'API Error: 403 no access' }]),
    );
    const record = await runScheduledJob(makeDeps(), job());
    expect(record).toMatchObject({ ok: false, terminal: 'empty_error', error: 'API Error: 403 no access' });
    // The scheduler's failure notice says it; the error is not sent as the result.
    expect(sent).toHaveLength(0);
  });

  it('still delivers an answer from a turn that was flagged as failed', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'text', delta: '昨天有两次构建失败。' }, { type: 'done', terminationReason: 'normal', failure: 'error_max_turns' }]),
    );
    const record = await runScheduledJob(makeDeps(), job());
    expect(record.ok).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

const narrated: AgentEvent[] = [
  { type: 'text', delta: '我先看一下日志。' },
  { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'tail app.log' } },
  { type: 'tool_result', id: 't1', output: 'ok', isError: false },
  { type: 'text', delta: '昨天有两次构建失败。' },
  { type: 'done', terminationReason: 'normal' },
];

function postBodies(): string[] {
  return sent.flatMap((s) => {
    const post = (s.payload as { post?: { zh_cn: { content: Array<Array<{ text: string }>> } } }).post;
    return post ? [post.zh_cn.content[0]![0]!.text] : [];
  });
}

describe('scheduled job replies follow messageReply', () => {
  it('final-card: one clean card with the answer and the job banner, no process text', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(narrated));
    await runScheduledJob(makeDeps({ preferences: { messageReply: 'final-card' } }), job());
    expect(sent).toHaveLength(1);
    const json = JSON.stringify(sent[0]?.payload);
    expect(Object.keys(sent[0]!.payload)).toEqual(['card']);
    expect(json).toContain('昨天有两次构建失败');
    expect(json).toContain('定时任务');
    expect(json).toContain('abc123');
    expect(json).not.toContain('我先看一下');
    expect(json).not.toContain('tail app.log');
  });

  it('text: only the answer the run ends on, as a post (textReplyFinalOnly)', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(narrated));
    await runScheduledJob(makeDeps({ preferences: { messageReply: 'text', messageReplyMigrated: true } }), job());
    const bodies = postBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('昨天有两次构建失败');
    expect(bodies[0]).toContain('abc123');
    expect(bodies[0]).not.toContain('我先看一下');
  });

  it('text with textReplyFinalOnly off keeps the whole record', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(narrated));
    await runScheduledJob(
      makeDeps({ preferences: { messageReply: 'text', messageReplyMigrated: true, textReplyFinalOnly: false } }),
      job(),
    );
    expect(postBodies().join('\n')).toContain('我先看一下');
  });

  it('markdown: a post, code kept byte for byte', async () => {
    const code = "```sql\nSELECT '$$ $&';\n\n\nSELECT 2;\n```";
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'text', delta: `结果：\n\n${code}` }, { type: 'done', terminationReason: 'normal' }]),
    );
    await runScheduledJob(makeDeps(), job());
    expect(postBodies()[0]).toContain(code);
  });
});

describe('scheduled job run context', () => {
  const contextOf = (): Record<string, unknown> => {
    const file = mocks.startRunFlow.mock.calls[0]![0].runContextFile as string;
    expect(file).toBeTypeOf('string');
    return JSON.parse(readFileSync(file, 'utf8'));
  };

  it('names the job’s creator as the sender, so the device-command ledger has an initiator', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job());
    expect(contextOf()).toMatchObject({
      scope: 'cron:abc123',
      chatId: 'oc_chat',
      mode: 'group',
      ownerRun: true,
      publicDm: false,
      source: 'cron',
      jobId: 'abc123',
      senders: [{ openId: OWNER }],
    });
  });

  it('keeps a topic job’s thread', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job({ id: 'def456', chatType: 'topic', threadId: 'omt_1' }));
    expect(contextOf()).toMatchObject({ mode: 'topic', threadId: 'omt_1', scope: 'cron:def456' });
  });

  // W49 D3（主人 12-07 定：话题里拦）：话题任务把建任务那条消息记作锚点，话题发送守卫才能拦住发到群主界面的 send。
  it('gives a topic job its anchor message, so the topic-send guard can point sends back into the topic', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job({ id: 'def456', chatType: 'topic', threadId: 'omt_1', anchorMessageId: 'om_anchor' }));
    const ctx = contextOf();
    expect(ctx).toMatchObject({ mode: 'topic', messageIds: ['om_anchor'] });
    // 话题属于群还是私聊未知：不写 chatType，守卫对 --user-id 按私信放行。
    expect(ctx.chatType).toBeUndefined();
  });

  it('a chat-level job has no anchor and records its chat type', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job({ anchorMessageId: 'om_anchor' }));
    expect(contextOf()).toMatchObject({ mode: 'group', chatType: 'group', messageIds: [] });
  });
});

describe('scheduled runs and knowledge', () => {
  it('carries the originating chat’s memory and the skill index into the prompt', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { KnowledgeStore } = await import('../../../src/knowledge/store');

    const dir = await mkdtemp(join(tmpdir(), 'lcb-cron-knowledge-'));
    const store = new KnowledgeStore(join(dir, 'knowledge'));
    await store.ensure();
    await store.addMemory({ kind: 'chat', scopeId: 'oc_chat' }, '这个群关注 eur 区域');
    await mkdir(join(store.skillsDir, 'sweep'), { recursive: true });
    await writeFile(join(store.skillsDir, 'sweep', 'SKILL.md'), '---\nname: sweep\ndescription: 巡检\n---\n');

    const deps = makeDeps();
    (deps as { controls: { knowledge?: unknown } }).controls.knowledge = store;

    await runScheduledJob(deps, job());

    const prompt = mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('<bridge_knowledge>');
    expect(prompt).toContain('这个群关注 eur 区域');
    expect(prompt).toContain('sweep');
    expect(prompt).toContain('看一下昨天的日志');
  });

  it('runs without a knowledge store at all', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job());
    const prompt = mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).not.toContain('bridge_knowledge');
  });
});

describe('scheduled runs: owner notice and [[AT…]]', () => {
  // W49 周自查：定时任务的主人提醒搭车 [[AT…]] 时，和聊天路径一样不 @ bot 自己和配置里已知的 bot。
  it('@s the people an answer names, never the bot itself or a known bot', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([
        { type: 'text', delta: '报告出来了\n\n[[AT: ou_person, ou_bot, ou_otherbot | 请看]]\n[[BRIEF: 巡检完成]]' },
        { type: 'done', terminationReason: 'normal' },
      ]),
    );
    const deps = makeDeps({ preferences: { ownerNotifyChats: ['oc_chat'], botOverload: { chats: ['*'], exceptBots: ['ou_otherbot'] } } });
    await runScheduledJob(deps, job());
    const notice = sent.find((s) => typeof s.payload.text === 'string' && String(s.payload.text).includes('巡检完成'));
    expect(notice).toBeDefined();
    const ids = ((notice!.opts as { mentions?: Array<{ openId: string }> })?.mentions ?? []).map((m) => m.openId);
    expect(ids).toContain(OWNER);
    expect(ids).toContain('ou_person');
    expect(ids).not.toContain('ou_bot');
    expect(ids).not.toContain('ou_otherbot');
  });

  // W49 D5（主人 12-07 定）：不在主人提醒群时，定时任务的 [[AT…]] 也要真的 @ 人，和聊天路径一致。
  it('outside an owner-notify chat, still sends the hand-off that really @s the named people', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([
        { type: 'text', delta: '报告出来了\n\n[[AT: ou_person, ou_bot | 请旭哥看一下]]' },
        { type: 'done', terminationReason: 'normal' },
      ]),
    );
    await runScheduledJob(makeDeps(), job());
    const notice = sent.find((s) => s.payload.text === '请旭哥看一下');
    expect(notice).toBeDefined();
    const ids = ((notice!.opts as { mentions?: Array<{ openId: string }> })?.mentions ?? []).map((m) => m.openId);
    expect(ids).toEqual(['ou_person']);
    // 标记本身不出现在结果里
    expect(JSON.stringify(sent[0]?.payload)).not.toContain('[[AT');
  });

  it('a private-chat job sends no hand-off, and a group job’s prompt tells the agent how to @', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'text', delta: '好了\n[[AT: ou_person]]' }, { type: 'done', terminationReason: 'normal' }]),
    );
    await runScheduledJob(makeDeps(), job({ chatType: 'p2p' }));
    expect(sent.some((s) => typeof s.payload.text === 'string')).toBe(false);
    expect(mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string).not.toContain('[[AT:');

    mocks.startRunFlow.mockClear();
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job());
    expect(mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string).toContain('[[AT:');
  });
});

// W49 D5：结果卡片里的代码不能一键复制，和聊天路径一样在卡片后补发 post，卡片里换成指针行。
describe('scheduled job cards: code follows as a post', () => {
  const code = '```bash\nkubectl get pods -n antelope | grep -v Running\nkubectl logs deploy/asset-management --tail 200\n```';
  const withCode: AgentEvent[] = [
    { type: 'text', delta: `巡检结果：\n\n${code}` },
    { type: 'done', terminationReason: 'normal' },
  ];

  it('final-card: the code follows as a post and the card points down at it', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(withCode));
    const deps = makeDeps({ preferences: { messageReply: 'final-card' } });
    await runScheduledJob(deps, job({ threadId: 'omt_1', anchorMessageId: 'om_anchor', chatType: 'topic' }));
    expect(Object.keys(sent[0]!.payload)).toEqual(['card']);
    const post = sent.find((s) => 'post' in s.payload);
    expect(JSON.stringify(post?.payload)).toContain('kubectl logs deploy/asset-management');
    expect(post?.opts).toMatchObject({ replyTo: 'om_anchor', replyInThread: true });
    const updateCard = (deps as { channel: { updateCard: ReturnType<typeof vi.fn> } }).channel.updateCard;
    expect(updateCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(updateCard.mock.calls[0]![1])).not.toContain('kubectl logs deploy/asset-management');
  });

  it('card at chat level: the post goes straight into the chat (no reply anchor)', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(withCode));
    const deps = makeDeps({ preferences: { messageReply: 'card' } });
    await runScheduledJob(deps, job());
    expect(Object.keys(sent[0]!.payload)).toEqual(['card']);
    const post = sent.find((s) => 'post' in s.payload);
    expect(JSON.stringify(post?.payload)).toContain('kubectl logs deploy/asset-management');
    expect(post?.opts).toEqual({});
    expect((deps as { channel: { updateCard: ReturnType<typeof vi.fn> } }).channel.updateCard).toHaveBeenCalledTimes(1);
  });

  it('a card without code is sent alone', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps({ preferences: { messageReply: 'card' } }), job());
    expect(sent).toHaveLength(1);
  });
});
