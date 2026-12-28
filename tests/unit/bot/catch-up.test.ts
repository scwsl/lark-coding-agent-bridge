import type { LarkChannel, RawMessageEvent } from '@larksuite/channel';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CatchUp, judge, recentConversations, toEvent, type Conversation, type ListedMessage } from '../../../src/bot/catch-up';
import { isPinNoiseMessage } from '../../../src/bot/pin-noise';
import { IntakeLog } from '../../../src/bot/intake-log';
import type { SessionStore } from '../../../src/session/store';

const APP = 'cli_self';
const BOT = 'ou_bot';
const MIN = 60_000;
const T0 = 1_800_000_000_000;

/** A Feishu that remembers what was written while the bot was away. */
class FakeFeishu {
  messages: ListedMessage[] = [];
  reactions: Record<string, string[]> = {};
  sent: { to: string; text: string; replyTo?: string; replyInThread?: boolean }[] = [];
  delivered: RawMessageEvent[] = [];
  /** Conversation id → error thrown when it is read. */
  broken: Record<string, unknown> = {};
  reads = 0;
  onDelivered: (raw: RawMessageEvent) => void = () => {};
  rawHandler: ((raw: unknown) => Promise<void>) | undefined;

  say(id: string, atMs: number, more: Partial<ListedMessage> & { text?: string; at?: string[]; bot?: boolean } = {}): void {
    const { text = '你好', at = [], bot, ...rest } = more;
    this.messages.push({
      message_id: id,
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      msg_type: 'text',
      create_time: String(atMs),
      body: { content: JSON.stringify({ text }) },
      mentions: at.map((openId, i) => ({ key: `@_user_${i + 1}`, id: openId, name: openId, tenant_key: 't' })),
      sender: bot ? { id: APP, id_type: 'app_id', sender_type: 'app' } : { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
      ...rest,
    });
  }

  channel(): LarkChannel {
    const page = 50;
    return {
      botIdentity: { openId: BOT, name: 'Occam' },
      builtinHandlers: {
        'im.message.receive_v1': async (raw: RawMessageEvent) => {
          this.delivered.push(raw);
          this.onDelivered(raw);
        },
      },
      onRawEvent: (_: string, handler: (raw: unknown) => Promise<void>) => {
        this.rawHandler = handler;
      },
      send: async (to: string, content: { text: string }, opts: { replyTo?: string; replyInThread?: boolean }) => {
        this.sent.push({ to, text: content.text, ...opts });
      },
      rawClient: {
        im: {
          v1: {
            message: {
              list: async ({ params }: { params: Record<string, string | undefined> }) => {
                this.reads++;
                const id = params.container_id ?? '';
                if (this.broken[id]) throw this.broken[id];
                const all = this.messages
                  .filter((m) => (params.container_id_type === 'thread' ? m.thread_id === id : m.chat_id === id && !m.root_id))
                  .filter((m) => Number(m.create_time) >= Number(params.start_time ?? 0) * 1000)
                  .sort((a, b) => Number(b.create_time) - Number(a.create_time));
                const start = Number(params.page_token ?? 0);
                return { data: { items: all.slice(start, start + page), has_more: all.length > start + page, page_token: String(start + page) } };
              },
            },
            messageReaction: {
              list: async ({ path }: { path: { message_id: string } }) => ({
                data: {
                  items: [
                    ...(this.reactions[path.message_id] ?? []).map((type) => ({ reaction_type: { emoji_type: type }, operator: { operator_id: APP } })),
                    { reaction_type: { emoji_type: 'DONE' }, operator: { operator_id: 'ou_user' } },
                  ],
                },
              }),
            },
          },
        },
      },
    } as unknown as LarkChannel;
  }
}

describe('judge', () => {
  const ours = (reactions: string[], repliedAfter = false) => ({ reactions: new Set(reactions), repliedAfter });
  it('goes by what the bot left on the message', () => {
    expect(judge(ours(['DONE']))).toBe('done');
    expect(judge(ours(['Typing', 'DONE']))).toBe('done');
    expect(judge(ours(['Get']))).toBe('done');
    expect(judge(ours(['Typing'], true))).toBe('interrupted');
    expect(judge(ours(['OneSecond'], true))).toBe('new');
    expect(judge(ours([], true))).toBe('done');
    expect(judge(ours([]))).toBe('new');
  });
});

describe('CatchUp', () => {
  let feishu: FakeFeishu;
  let intake: IntakeLog;
  let now: number;
  let conversations: Conversation[];
  let asked: number[];

  beforeEach(async () => {
    feishu = new FakeFeishu();
    intake = new IntakeLog(undefined);
    await intake.load(T0);
    now = T0;
    conversations = [{ type: 'chat', id: 'oc_dm' }];
    asked = [];
    feishu.onDelivered = (raw) => void intake.take(raw.message.message_id, now);
  });

  const create = (more: Partial<ConstructorParameters<typeof CatchUp>[0]> = {}): CatchUp =>
    new CatchUp({
      channel: feishu.channel(),
      appId: APP,
      intake,
      now: () => now,
      wanted: ({ isDm, mentionsBot }) => isDm || mentionsBot,
      conversations: async (from) => {
        asked.push(from);
        return conversations;
      },
      ...more,
    });

  /** Connected at T0, then away until `backAt`. */
  const away = (backAt: number): void => {
    intake.connected(T0);
    now = backAt;
    intake.connected(now);
  };

  it('does nothing while nothing can have been missed', async () => {
    const catchUp = create();
    catchUp.connected();
    now += 15_000;
    catchUp.connected();
    await vi.waitFor(() => expect(asked).toEqual([]));
    expect(feishu.reads).toBe(0);
  });

  it('puts what was missed through the normal intake, oldest first, once', async () => {
    feishu.say('om_2', T0 + 6 * MIN, { text: '第二条' });
    feishu.say('om_1', T0 + 5 * MIN, { text: '第一条' });
    feishu.say('om_before', T0 - 10 * MIN);
    away(T0 + 10 * MIN);
    const catchUp = create();
    await catchUp.pass();
    expect(asked).toEqual([T0 - 3 * MIN]);
    expect(feishu.delivered.map((raw) => raw.message.message_id)).toEqual(['om_1', 'om_2']);
    expect(intake.openGaps()).toEqual([]);
    expect(feishu.sent).toEqual([]);
    away(T0 + 20 * MIN);
    await catchUp.pass();
    expect(feishu.delivered).toHaveLength(2);
  });

  it('leaves alone what was dealt with, taken back, or not for the bot', async () => {
    feishu.say('om_seen', T0 + MIN);
    intake.settle('om_seen', T0 + MIN);
    feishu.say('om_done', T0 + MIN);
    feishu.reactions.om_done = ['DONE'];
    feishu.say('om_recalled', T0 + MIN, { deleted: true });
    feishu.say('om_system', T0 + MIN, { msg_type: 'system' });
    feishu.say('om_self', T0 + MIN, { bot: true });
    feishu.say('om_chatter', T0 + MIN, { chat_id: 'oc_group', chat_type: 'group' });
    feishu.say('om_asked', T0 + MIN, { chat_id: 'oc_group', chat_type: 'group', at: [BOT] });
    feishu.say('om_other', T0 + MIN, { chat_id: 'oc_group', chat_type: 'group', at: ['ou_someone'] });
    conversations.push({ type: 'chat', id: 'oc_group' });
    away(T0 + 5 * MIN);
    await create().pass();
    expect(feishu.delivered.map((raw) => raw.message.message_id)).toEqual(['om_asked']);
    expect(intake.has('om_done')).toBe(true);
  });

  it('takes an answer in the topic, or to the message, for having dealt with it', async () => {
    feishu.say('om_t', T0 + MIN, { thread_id: 'omt_1', root_id: 'om_root' });
    feishu.say('om_t_answer', T0 + 2 * MIN, { thread_id: 'omt_1', root_id: 'om_root', bot: true });
    feishu.say('om_t_next', T0 + 3 * MIN, { thread_id: 'omt_1', root_id: 'om_root' });
    feishu.say('om_m', T0 + MIN);
    feishu.say('om_m_answer', T0 + 2 * MIN, { parent_id: 'om_m', bot: true });
    feishu.say('om_m_next', T0 + 90_000);
    conversations.push({ type: 'thread', id: 'omt_1' });
    away(T0 + 5 * MIN);
    await create().pass();
    expect(feishu.delivered.map((raw) => raw.message.message_id)).toEqual(['om_m_next', 'om_t_next']);
  });

  it('looks into the topic a message opened before calling it unanswered', async () => {
    feishu.say('om_root', T0 + MIN, { thread_id: 'omt_new' });
    feishu.say('om_answer', T0 + 2 * MIN, { thread_id: 'omt_new', root_id: 'om_root', bot: true });
    away(T0 + 5 * MIN);
    await create().pass();
    expect(feishu.delivered).toEqual([]);
  });

  it('says so when an earlier process may have done part of it', async () => {
    feishu.say('om_half', T0 + MIN);
    feishu.reactions.om_half = ['Typing'];
    feishu.say('om_fresh', T0 + 2 * MIN);
    feishu.reactions.om_fresh = ['OneSecond'];
    away(T0 + 5 * MIN);
    const catchUp = create();
    await catchUp.pass();
    expect(feishu.delivered).toHaveLength(2);
    expect(catchUp.annotate('om_half', '/jira-dev ANTELOPE-1')).toMatch(/^\/jira-dev ANTELOPE-1\n\n\[中断后补处理\]/);
    expect(catchUp.annotate('om_fresh', '你好')).toBe('你好');
    expect(catchUp.annotate('om_other', 'x')).toBe('x');
  });

  it('only tells the sender when it was too long ago, once per conversation', async () => {
    feishu.say('om_a', T0 + 5 * MIN, { thread_id: 'omt_1', root_id: 'om_root', text: '查一下' });
    feishu.say('om_b', T0 + 6 * MIN, { thread_id: 'omt_1', root_id: 'om_root', text: '还有这个' });
    feishu.say('om_en', T0 + 7 * MIN, { text: 'please check the device status' });
    feishu.say('om_recent', T0 + 100 * MIN);
    conversations.push({ type: 'thread', id: 'omt_1' });
    away(T0 + 120 * MIN);
    await create().pass();
    expect(feishu.delivered.map((raw) => raw.message.message_id)).toEqual(['om_recent']);
    expect(feishu.sent).toHaveLength(2);
    expect(feishu.sent[0]).toMatchObject({ to: 'oc_dm', replyTo: 'om_b', replyInThread: true });
    expect(feishu.sent[0]?.text).toContain('2 条消息');
    expect(feishu.sent[1]).toMatchObject({ to: 'oc_dm', replyTo: 'om_en' });
    expect(feishu.sent[1]?.text).toContain('I was offline');
    expect(intake.has('om_a') && intake.has('om_b') && intake.has('om_en')).toBe(true);
  });

  it('does not tell those it does not answer, nor about a message that asks nothing', async () => {
    feishu.say('om_stranger', T0 + 5 * MIN, { thread_id: 'omt_1', root_id: 'om_root', text: '你好' });
    feishu.say('om_bump', T0 + 6 * MIN, { text: '1' });
    feishu.say('om_real', T0 + 7 * MIN, { thread_id: 'omt_2', root_id: 'om_root2', text: '查一下' });
    conversations.push({ type: 'thread', id: 'omt_1' }, { type: 'thread', id: 'omt_2' });
    away(T0 + 120 * MIN);
    const senders: string[] = [];
    await create({
      owed: ({ senderId, message }) => {
        senders.push(senderId);
        return !isPinNoiseMessage(message) && message.content !== '你好';
      },
    }).pass();
    expect(senders).toEqual(['ou_user', 'ou_user', 'ou_user']);
    expect(feishu.sent).toHaveLength(1);
    expect(feishu.sent[0]).toMatchObject({ replyTo: 'om_real' });
    expect(intake.has('om_stranger') && intake.has('om_bump')).toBe(true);
  });

  it('never looks back further than a day', async () => {
    away(T0 + 3 * 24 * 60 * MIN);
    await create().pass();
    expect(asked).toEqual([now - 24 * 60 * MIN]);
  });

  it('reads on over pages, but stops at the start of the gap', async () => {
    for (let i = 0; i < 120; i++) feishu.say(`om_${i}`, T0 + i * 1000, { thread_id: 'omt_1', root_id: 'om_root' });
    for (let i = 0; i < 500; i++) feishu.say(`om_old_${i}`, T0 - 60 * MIN - i * 1000, { thread_id: 'omt_1', root_id: 'om_root' });
    conversations = [{ type: 'thread', id: 'omt_1' }];
    away(T0 + 5 * MIN);
    await create().pass();
    expect(feishu.delivered).toHaveLength(120);
    expect(feishu.reads).toBe(3);
  });

  it('goes back to a conversation that could not be read, and gives up in the end', async () => {
    conversations.push({ type: 'chat', id: 'oc_down' }, { type: 'chat', id: 'oc_left' });
    feishu.broken = { oc_down: new Error('ECONNRESET'), oc_left: { response: { status: 400, data: { code: 230002 } } } };
    feishu.say('om_1', T0 + MIN);
    away(T0 + 5 * MIN);
    const catchUp = create();
    await catchUp.pass();
    expect(feishu.delivered).toHaveLength(1);
    expect(intake.openGaps()).toHaveLength(1);
    expect(feishu.reads).toBe(3);
    // Only the one that may work later.
    for (let pass = 2; pass <= 5; pass++) await catchUp.pass();
    expect(feishu.reads).toBe(7);
    expect(intake.openGaps()).toEqual([]);
    expect(feishu.delivered).toHaveLength(1);
  });

  it('keeps a gap that opened while an earlier one was read back', async () => {
    away(T0 + 5 * MIN);
    const catchUp = create({
      conversations: async () => {
        now += 10 * MIN;
        intake.connected(now);
        return [];
      },
    });
    await catchUp.pass();
    expect(intake.openGaps()).toEqual([T0 + 5 * MIN]);
  });

  it('stays out of it on the machine that is not on duty', () => {
    away(T0 + 5 * MIN);
    create({ active: () => false }).connected();
    expect(asked).toEqual([]);
  });

  it('does not deliver what came in by itself meanwhile', async () => {
    feishu.say('om_1', T0 + MIN);
    away(T0 + 5 * MIN);
    const catchUp = create();
    const pass = catchUp.pass();
    intake.take('om_1', now);
    await pass;
    expect(feishu.delivered).toEqual([]);
  });

  it('answers a message Feishu delivered again after the SDK had stopped taking it', async () => {
    feishu.say('om_late', T0, { thread_id: 'omt_unknown', at: [BOT], chat_id: 'oc_group', chat_type: 'group' });
    const raw = toEvent(feishu.messages[0] as ListedMessage);
    now = T0 + 60 * MIN;
    create().attach();
    await feishu.rawHandler?.(raw);
    await feishu.rawHandler?.(raw);
    expect(feishu.sent).toEqual([expect.objectContaining({ to: 'oc_group', replyTo: 'om_late', replyInThread: true })]);
    now = T0 + 5 * MIN;
    feishu.say('om_normal', T0 + 4 * MIN);
    await feishu.rawHandler?.(toEvent(feishu.messages[1] as ListedMessage));
    expect(feishu.sent).toHaveLength(1);
  });
});

describe('toEvent', () => {
  it('looks like what Feishu pushes', () => {
    expect(
      toEvent({
        message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', thread_id: 'omt_1', root_id: 'om_0', parent_id: 'om_0',
        msg_type: 'text', create_time: '123', body: { content: '{"text":"@_user_1 hi"}' },
        mentions: [{ key: '@_user_1', id: 'ou_bot', name: 'Occam', tenant_key: 't' }],
        sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
      }),
    ).toEqual({
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: {
        message_id: 'om_1', root_id: 'om_0', parent_id: 'om_0', create_time: '123', chat_id: 'oc_1', thread_id: 'omt_1',
        chat_type: 'p2p', message_type: 'text', content: '{"text":"@_user_1 hi"}',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Occam', tenant_key: 't' }],
      },
    });
  });
});

describe('recentConversations', () => {
  it('covers every group, and the private chats and topics with recent sessions', async () => {
    const day = 24 * 60 * MIN;
    const scopes: Record<string, number> = {
      'oc_dm:omt_1': T0 - day,
      'oc_dm2': T0 - 20 * day,
      'oc_gone': T0 - 40 * day,
      'oc_group:omt_old': T0 - 10 * day,
      'cron:abc': T0,
    };
    const sessions = {
      scopesSince: (since: number) => Object.keys(scopes).filter((scope) => (scopes[scope] ?? 0) >= since),
    } as SessionStore;
    const found = await recentConversations({ groups: async () => ['oc_group'], sessions }, T0);
    expect(found).toEqual([
      { type: 'chat', id: 'oc_group' },
      { type: 'chat', id: 'oc_dm' },
      { type: 'chat', id: 'oc_dm2' },
      { type: 'thread', id: 'omt_1' },
    ]);
  });
});
