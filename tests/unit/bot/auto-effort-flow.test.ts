import { beforeEach, describe, expect, it, vi } from 'vitest';

const classifyMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/agent/auto-effort', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/agent/auto-effort')>();
  return { ...actual, classify: classifyMock };
});

import { AutoEffortStore, resolveAutoEffort } from '../../../src/agent/auto-effort';
import { autoEffortByline, RATING_WAIT_MS, startAutoEffort, unratedSizeHint, type StartAutoEffortInput } from '../../../src/bot/auto-effort-flow';

const settings = resolveAutoEffort({ enabled: true })!;

function plan(store: AutoEffortStore, over: Partial<StartAutoEffortInput> = {}) {
  return startAutoEffort({
    settings,
    store,
    scope: 'p2p:ou_owner',
    texts: ['帮我查一下 staging-sea 这台设备为什么没有 0x10 数据'],
    attachments: 0,
    chatType: 'p2p',
    owner: true,
    cap: 'high',
    classify: { cwd: '/tmp/auto-effort-test', env: () => ({}) },
    now: () => 1_000,
    ...over,
  });
}

describe('startAutoEffort', () => {
  beforeEach(() => {
    classifyMock.mockReset();
  });

  it('starts a new conversation on the rated rung, then climbs to the next rating', async () => {
    const store = new AutoEffortStore();
    classifyMock.mockResolvedValue({ rung: 2, reason: '多系统排障' });
    const first = plan(store);
    const a = await first.pick(undefined, false);
    expect(a).toMatchObject({ label: 'xhigh', model: 'opus', effort: 'xhigh', via: 'fresh', reason: '多系统排障' });
    first.finish({ handle: 'sess-1', terminal: 'done', durationMs: 60_000 });

    classifyMock.mockResolvedValue({ rung: 3 });
    const second = plan(store, { texts: ['还是不对，换个思路彻底查一下根因'] });
    const b = await second.pick('sess-1', false);
    expect(b).toMatchObject({ label: 'max', model: 'opus', effort: 'max', via: 'up', from: 'xhigh' });
    expect(autoEffortByline(b!)).toBe('max（自动↑）');
    second.finish({ handle: 'sess-1', terminal: 'done', durationMs: 60_000 });

    // max is the top of the automatic ladder: Fable needs `/fable`.
    classifyMock.mockResolvedValue({ rung: 4 });
    const third = plan(store, { texts: ['还是不行，再深入一层把整个链路查透'] });
    expect(await third.pick('sess-1', false)).toMatchObject({ label: 'max', via: 'stay' });
    // The rating saw where the conversation stood.
    expect(classifyMock.mock.calls[1]![1]).toMatchObject({ current: 'xhigh', last: { terminal: 'done' } });
  });

  it('keeps the rung on a short follow-up without rating it', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 2, downVotes: 0, handle: 'sess-1' });
    const p = plan(store, { texts: ['继续'] });
    expect(await p.pick('sess-1', false)).toMatchObject({ label: 'xhigh', via: 'stay' });
    expect(classifyMock).not.toHaveBeenCalled();
  });

  it('keeps the rung for a task the bridge resumes, a manual one and an unrecorded conversation included', async () => {
    const texts = ['[自动续跑] 上一轮任务意外中断（bridge 重启），会话上下文还在。请先核对实际进度，从中断的地方继续完成原任务。'];
    const resume = (rung: number, handle?: string) => {
      const store = new AutoEffortStore();
      store.set('p2p:ou_owner', { rung, downVotes: 0, ...(handle ? { handle } : {}) });
      return plan(store, { texts, resumed: true }).pick('sess-1', false);
    };
    expect(await resume(3, 'sess-1')).toMatchObject({ label: 'max', via: 'stay' });
    expect(await resume(4, 'sess-1')).toMatchObject({ label: 'fable', via: 'stay' });
    // Killed on its first message: the conversation was never written down.
    expect(await resume(3)).toMatchObject({ label: 'max', via: 'stay' });
    expect(classifyMock).not.toHaveBeenCalled();
  });

  it('starts a short opener at the bottom', async () => {
    const p = plan(new AutoEffortStore(), { texts: ['你好'] });
    expect(await p.pick(undefined, false)).toMatchObject({ label: 'medium', via: 'fresh' });
    expect(classifyMock).not.toHaveBeenCalled();
  });

  it('starts over when the conversation changed', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 3, downVotes: 0, handle: 'sess-old' });
    classifyMock.mockResolvedValue({ rung: 1 });
    expect(await plan(store).pick(undefined, false)).toMatchObject({ label: 'high', via: 'fresh' });
  });

  it('caps runs the owner did not start at the chat effort', async () => {
    const store = new AutoEffortStore();
    store.set('group:oc_x', { rung: 1, downVotes: 0, handle: 'sess-1' });
    classifyMock.mockResolvedValue({ rung: 3 });
    const p = plan(store, { scope: 'group:oc_x', owner: false, chatType: 'group' });
    expect(await p.pick('sess-1', false)).toMatchObject({ label: 'high', via: 'stay' });
  });

  it('pins a /<rung> prefix and flags it for the agent', async () => {
    const store = new AutoEffortStore();
    const p = plan(store, { texts: ['/fable 设计一下新的账户调度'] });
    expect(p.forcedLabel).toBe('fable');
    expect(await p.pick(undefined, false)).toMatchObject({ label: 'fable', via: 'forced' });
    expect(classifyMock).not.toHaveBeenCalled();
    const m = plan(new AutoEffortStore(), { texts: ['/max 设计一下新的账户调度'] });
    expect(await m.pick(undefined, false)).toMatchObject({ label: 'max', model: 'opus', effort: 'max', via: 'forced' });
  });

  it('reads the prefix behind an image posted ahead of the text', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 4, downVotes: 0, handle: 'sess-1' });
    const p = plan(store, { texts: ['![image](img_v3_x)\n/high 怎么现在是 Fable 模型的'], attachments: 1 });
    expect(p.forcedLabel).toBe('high');
    expect(await p.pick('sess-1', false)).toMatchObject({ label: 'high', model: 'opus', via: 'forced' });
  });

  it('keeps Fable for a short follow-up of a /fable run, and leaves it for anything else', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 4, downVotes: 0, handle: 'sess-1' });
    expect(await plan(store, { texts: ['继续'] }).pick('sess-1', false)).toMatchObject({ label: 'fable', via: 'stay' });
    classifyMock.mockResolvedValue({ rung: 3 });
    expect(await plan(store).pick('sess-1', false)).toMatchObject({ label: 'max', model: 'opus' });
  });

  it('skips Fable for a while after a run on it failed or paused', async () => {
    for (const terminal of ['error', 'paused']) {
      const store = new AutoEffortStore();
      const failed = plan(store, { texts: ['/fable 设计一下新的账户调度'] });
      expect((await failed.pick(undefined, false))?.label).toBe('fable');
      failed.finish({ handle: 'sess-1', terminal, durationMs: 5_000 });
      // Even `/fable` lands on max while Fable is blocked.
      expect((await plan(store, { texts: ['/fable 再来'] }).pick('sess-1', false))?.label).toBe('max');
    }
  });

  it('leaves the rung alone when the message joins a live process', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 0, downVotes: 0, handle: 'sess-1' });
    classifyMock.mockResolvedValue({ rung: 3 });
    expect(await plan(store).pick('sess-1', true)).toMatchObject({ label: 'medium', via: 'stay' });
  });

  it('jumps more than one rung when the rating says so', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 0, downVotes: 0, handle: 'sess-1' });
    classifyMock.mockResolvedValue({ rung: 3, reason: '架构级改动' });
    expect(await plan(store).pick('sess-1', false)).toMatchObject({ label: 'max', via: 'up', from: 'medium' });
  });

  it('starts a new conversation on high when the rating fails, within the cap', async () => {
    classifyMock.mockResolvedValue(undefined);
    expect(await plan(new AutoEffortStore()).pick(undefined, false)).toMatchObject({ label: 'high', via: 'fresh' });
    expect(await plan(new AutoEffortStore(), { owner: false, cap: 'medium' }).pick(undefined, false)).toMatchObject({
      label: 'medium',
      via: 'fresh',
    });
  });

  it('keeps the current rung when the rating fails', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 1, downVotes: 0, handle: 'sess-1' });
    classifyMock.mockResolvedValue(undefined);
    expect(await plan(store).pick('sess-1', false)).toMatchObject({ label: 'high', via: 'stay' });
  });
});

describe('startAutoEffort command start', () => {
  beforeEach(() => {
    classifyMock.mockReset();
  });
  const CONFIRM = '[card-click] {"skill":"antelope:jira-dev","action":"confirm","key":"ANTELOPE-1","form_value":{"supplement_text":""}}';
  const OPENING = '【任务开发群 · 开工】/jira-dev https://alphaess.atlassian.net/browse/ANTELOPE-1\n\n主人在私聊里要求开工。';

  it('starts /release-flow and /jira-dev on xhigh however low they are rated', async () => {
    classifyMock.mockResolvedValue({ rung: 0, reason: '按技能跑固定流程' });
    for (const text of ['/release-flow v1.13.2', '/antelope:jira-dev ANTELOPE-1', '@Occam /jira-dev ANTELOPE-1', OPENING, CONFIRM]) {
      expect(await plan(new AutoEffortStore(), { texts: [text] }).pick(undefined, false), text).toMatchObject({ label: 'xhigh', via: 'fresh' });
    }
  });

  it('still lets the rating go higher, and a typed prefix win', async () => {
    classifyMock.mockResolvedValue({ rung: 3 });
    expect(await plan(new AutoEffortStore(), { texts: ['/jira-dev ANTELOPE-1'] }).pick(undefined, false)).toMatchObject({ label: 'max' });
    expect(await plan(new AutoEffortStore(), { texts: ['/medium /jira-dev ANTELOPE-1'] }).pick(undefined, false)).toMatchObject({
      label: 'medium',
      via: 'forced',
    });
  });

  it('lifts a running conversation too, rated or not, and leaves what follows to the rating', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 0, downVotes: 0, handle: 'sess-1' });
    classifyMock.mockResolvedValue(undefined);
    const click = plan(store, { texts: [CONFIRM] });
    expect(await click.pick('sess-1', false)).toMatchObject({ label: 'xhigh', via: 'up', from: 'medium' });
    click.finish({ handle: 'sess-1', terminal: 'done', durationMs: 60_000 });
    classifyMock.mockResolvedValue({ rung: 0 });
    expect(await plan(store).pick('sess-1', false)).toMatchObject({ label: 'medium', via: 'down' });
  });

  it('applies to everyone: the chat ceiling gives way for that message only', async () => {
    const store = new AutoEffortStore();
    const guest = { scope: 'group:oc_x', owner: false, chatType: 'group' as const, cap: 'high' as const };
    classifyMock.mockResolvedValue({ rung: 3 });
    const opener = plan(store, { ...guest, texts: ['/release-flow v1.13.2'] });
    expect(await opener.pick(undefined, false)).toMatchObject({ label: 'xhigh' });
    opener.finish({ handle: 'sess-1', terminal: 'interrupted', durationMs: 60_000 });
    // Picked up again after a restart: still the same work.
    expect(await plan(store, { ...guest, texts: ['[自动续跑] …'], resumed: true }).pick('sess-1', false)).toMatchObject({ label: 'xhigh' });
    expect(await plan(store, guest).pick('sess-1', false)).toMatchObject({ label: 'high' });
  });

  it('keeps a late rating from undoing the start', async () => {
    let settle!: (value: unknown) => void;
    classifyMock.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    const store = new AutoEffortStore();
    const p = plan(store, { texts: ['/release-flow v1.13.2'], ratingWaitMs: { followUp: 0, fresh: 0 } });
    expect(await p.pick(undefined, false)).toMatchObject({ label: 'xhigh' });
    settle({ rung: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.get('p2p:ou_owner')?.rung).toBe(2);
  });

  it('does not take other commands, other buttons or a mention of the skill for its start', async () => {
    classifyMock.mockResolvedValue({ rung: 0 });
    for (const text of [
      '/release-flow-nantong v1.13.2',
      '这个 /jira-dev 你觉得好用吗',
      '【jira-dev · PR 看护】https://alphaess.atlassian.net/browse/ANTELOPE-1',
      '[card-click] {"skill":"antelope:release-flow","action":"smoke"}',
      '[card-click] {"skill":"antelope:deploy","action":"confirm"}',
      '[card-click] {broken',
      '/constructor 看一下这个词',
    ]) {
      expect(await plan(new AutoEffortStore(), { texts: [text] }).pick(undefined, false), text).toMatchObject({ label: 'medium' });
    }
  });
});

describe('startAutoEffort rating wait', () => {
  const noWait = { followUp: 0, fresh: 0 };

  beforeEach(() => {
    classifyMock.mockReset();
  });

  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it('waits for the rating on a follow-up, so the message itself runs on its rung', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 3, downVotes: 0, handle: 'sess-1' });
    classifyMock.mockReturnValue(new Promise((r) => setTimeout(() => r({ rung: 1 }), 5)));
    const a = await plan(store).pick('sess-1', false);
    expect(a).toMatchObject({ label: 'high', via: 'down', from: 'max' });
    expect(a?.lateSize).toBeUndefined();
  });

  it('counts a follow-up\'s wait from the start of the rating', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 0, downVotes: 0, handle: 'sess-1' });
    classifyMock.mockReturnValue(new Promise(() => undefined));
    // Preparing the run already took longer than the wait: start at once.
    let clock = 1_000;
    const p = plan(store, { now: () => clock });
    clock += RATING_WAIT_MS.followUp;
    expect(await p.pick('sess-1', false)).toMatchObject({ label: 'medium', via: 'stay' });
  });

  it('starts a follow-up on its rung when the wait runs out, and the late rating moves the next message', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 0, downVotes: 0, handle: 'sess-1' });
    const slow = deferred<{ rung: number; reason?: string }>();
    classifyMock.mockReturnValue(slow.promise);
    const p = plan(store, { texts: ['帮我把账户调度的评估脚本再补一个维度'], ratingWaitMs: noWait });
    const a = await p.pick('sess-1', false);
    expect(a).toMatchObject({ label: 'medium', via: 'stay' });
    expect(a?.size?.continuation).toBe(true);
    slow.resolve({ rung: 2, reason: '多文件改动' });
    await new Promise((r) => setTimeout(r, 0));
    p.finish({ handle: 'sess-1', terminal: 'done', durationMs: 30_000 });
    // The next message starts where the late rating put the conversation.
    expect(await plan(store, { texts: ['继续'] }).pick('sess-1', false)).toMatchObject({ label: 'xhigh', via: 'stay' });
  });

  it('hands a late rating\'s size on, for the run that started without it', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 0, downVotes: 0, handle: 'sess-1' });
    const slow = deferred<{ rung: number; scale?: { subagents: number } }>();
    classifyMock.mockReturnValue(slow.promise);
    const p = plan(store, { texts: ['把三个区的账户调度评估全部并行重跑一遍'], ratingWaitMs: noWait });
    const a = await p.pick('sess-1', false);
    expect(a?.size?.size).toBe('S');
    expect(a?.lateSize).toBeDefined();
    slow.resolve({ rung: 1, scale: { subagents: 6 } });
    await expect(a!.lateSize).resolves.toMatchObject({ size: 'XL' });
  });

  it('has no late size when the rating was waited for or never arrives', async () => {
    const store = new AutoEffortStore();
    classifyMock.mockResolvedValue({ rung: 1, scale: { subagents: 6 } });
    const p = plan(store);
    const a = await p.pick(undefined, false);
    expect(a?.size?.size).toBe('XL');
    expect(a?.lateSize).toBeUndefined();

    const store2 = new AutoEffortStore();
    store2.set('p2p:ou_owner', { rung: 0, downVotes: 0, handle: 'sess-1' });
    const failing = deferred<undefined>();
    classifyMock.mockReturnValue(failing.promise);
    const b = await plan(store2, { ratingWaitMs: noWait }).pick('sess-1', false);
    failing.resolve(undefined);
    await expect(b!.lateSize).resolves.toBeUndefined();
  });

  it('keeps the outcome when the late rating lands after the run ended', async () => {
    const store = new AutoEffortStore();
    store.set('p2p:ou_owner', { rung: 0, downVotes: 0, handle: 'sess-1' });
    const slow = deferred<{ rung: number }>();
    classifyMock.mockReturnValue(slow.promise);
    const p = plan(store, { ratingWaitMs: noWait });
    expect(await p.pick('sess-1', false)).toMatchObject({ label: 'medium' });
    p.finish({ handle: 'sess-1', terminal: 'done', durationMs: 30_000 });
    slow.resolve({ rung: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(store.forConversation('p2p:ou_owner', 'sess-1')).toMatchObject({ rung: 1, last: { terminal: 'done' } });
  });

  it('caps the wait on a new conversation, then lets the rating set the next message', async () => {
    const store = new AutoEffortStore();
    const slow = deferred<{ rung: number }>();
    classifyMock.mockReturnValue(slow.promise);
    const p = plan(store, { ratingWaitMs: { followUp: 0, fresh: 5 } });
    // No rating to go by: high, not the bottom.
    expect(await p.pick(undefined, false)).toMatchObject({ label: 'high', via: 'fresh' });
    p.finish({ handle: 'sess-1', terminal: 'done', durationMs: 10_000 });
    slow.resolve({ rung: 2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(store.forConversation('p2p:ou_owner', 'sess-1')).toMatchObject({ rung: 2 });
  });

  it('waits for a quick rating on a new conversation', async () => {
    const store = new AutoEffortStore();
    classifyMock.mockReturnValue(new Promise((r) => setTimeout(() => r({ rung: 2 }), 5)));
    expect(await plan(store, { ratingWaitMs: { followUp: 0, fresh: 1_000 } }).pick(undefined, false)).toMatchObject({
      label: 'xhigh',
      via: 'fresh',
    });
  });
});

describe('startAutoEffort Fable quota', () => {
  beforeEach(() => {
    classifyMock.mockReset();
  });

  it('skips Fable while its own weekly window is past the line on the run account', async () => {
    const store = new AutoEffortStore();
    const texts = ['/fable 设计一下新的账户调度'];
    const full = plan(store, { texts, windowUsed: (kind) => (kind === 'seven_day_fable' ? 92 : undefined) });
    expect((await full.pick(undefined, false))?.label).toBe('max');
    const room = plan(store, { texts, windowUsed: () => 40 });
    expect((await room.pick(undefined, false))?.label).toBe('fable');
    const unknown = plan(store, { texts, windowUsed: () => undefined });
    expect((await unknown.pick(undefined, false))?.label).toBe('fable');
  });
});

describe('unratedSizeHint (no rating: 自动分级 off, or the model is pinned)', () => {
  it('sizes a known big command', () => {
    expect(unratedSizeHint({ texts: ['/jira-dev ANTELOPE-1'], attachments: 0, liveProcess: false })).toMatchObject({ size: 'L' });
  });

  it('marks a short follow-up, or a message for the live process, as a continuation', () => {
    expect(unratedSizeHint({ texts: ['继续'], attachments: 0, liveProcess: false }).continuation).toBe(true);
    expect(unratedSizeHint({ texts: ['把这个脚本整个重构一下，再补测试和文档说明'], attachments: 0, liveProcess: true }).continuation).toBe(true);
    expect(unratedSizeHint({ texts: ['把这个脚本整个重构一下，再补测试和文档说明'], attachments: 0, liveProcess: false }).continuation).toBeUndefined();
  });

  it('takes the extra big commands', () => {
    expect(
      unratedSizeHint({ texts: ['/my-job x'], attachments: 0, liveProcess: false, bigCommands: () => ({ '/my-job': 'XL' }) }).size,
    ).toBe('XL');
  });
});
