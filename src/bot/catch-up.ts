import type { ApiMessageItem, LarkChannel, NormalizedMessage, RawMessageEvent } from '@larksuite/channel';
import { detectLocale, formatMoment } from '../card/i18n';
import { larkErrorCode } from '../core/lark-error';
import { log } from '../core/logger';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import { INTAKE_KEEP_MS, type IntakeLog } from './intake-log';
import { isPinNoiseMessage } from './pin-noise';
import { preExpandInteractive } from './quote';

/**
 * 断线补读. Feishu pushes an event to whoever is connected and tries again
 * after 15 s, 5 min, 1 h and 6 h; the SDK drops whatever is older than half an
 * hour. What people wrote while the bot was cut off for longer than a few
 * minutes — no network, lid closed, crashed, the other machine of a pair gone
 * — therefore never arrived. So after every gap the conversations are read
 * back from where it began, and what was missed goes through the normal
 * intake, or, when it is too old to act on unasked, its sender is told.
 */

/** Read a little further back than the gap: a connection is dead for a while before anyone notices. */
const MARGIN_MS = 3 * 60_000;
/** Older messages are not acted on unasked. Just inside the SDK's own limit of 30 min. */
export const ACT_WITHIN_MS = 28 * 60_000;
const AT_ONCE = 5;
/** Feishu's "request too frequent", sent with a 400. */
const RATE_LIMITED = 99_991_400;
const PAGE_SIZE = 50;
const MAX_PAGES = 4;
/** Tries, one per keepalive tick, before giving up on what cannot be read. */
const MAX_PASSES = 5;
const DAY_MS = 24 * 60 * 60_000;
/** Private chats are only known from their sessions. */
const PRIVATE_CHATS_SINCE_MS = 30 * DAY_MS;
/** Topics must be read one by one: only those with activity this recently before the gap. */
const TOPICS_SINCE_MS = 3 * DAY_MS;

const MESSAGE_EVENT = 'im.message.receive_v1';

/** What `im.v1.message.list` returns beyond the SDK's own type. */
export interface ListedMessage extends Omit<ApiMessageItem, 'mentions'> {
  chat_id?: string;
  chat_type?: string;
  thread_id?: string;
  root_id?: string;
  parent_id?: string;
  deleted?: boolean;
  mentions?: { key?: string; id?: string | { open_id?: string }; name?: string; tenant_key?: string }[];
}

export type Conversation = { type: 'chat' | 'thread'; id: string };

export interface CatchUpDeps {
  channel: LarkChannel;
  /** This bot's messages and reactions carry it as their author. */
  appId: string;
  intake: IntakeLog;
  /** Everywhere someone may have written to the bot since `from`. */
  conversations(from: number): Promise<Conversation[]>;
  /** Whether such a message is answered at all: in most groups only when it @s the bot. */
  wanted(msg: { chatId: string; isDm: boolean; mentionsBot: boolean }): boolean;
  /** Whether its sender is told that it came too late: not someone the bot does not answer, nor about a message that asks nothing. */
  owed?(msg: { chatId: string; isDm: boolean; senderId: string; message: Parameters<typeof isPinNoiseMessage>[0] }): boolean;
  /** Dual host: only the machine on duty reads back. */
  active?: () => boolean;
  now?: () => number;
}

/** What this bot's own reactions and replies say about a message found in a gap. */
export function judge(ours: { reactions: ReadonlySet<string>; repliedAfter: boolean }): 'done' | 'interrupted' | 'new' {
  if (['DONE', 'Get', 'HUSKY'].some((type) => ours.reactions.has(type))) return 'done';
  if (ours.reactions.has('Typing')) return 'interrupted';
  if (ours.reactions.has('OneSecond')) return 'new';
  return ours.repliedAfter ? 'done' : 'new';
}

export class CatchUp {
  private running = false;
  /** Conversations the last pass could not read; undefined: start with all of them. */
  private left: Conversation[] | undefined;
  private passes = 0;
  /** Messages an earlier process had begun to work on. */
  private readonly begun = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: CatchUpDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Hears of redelivered messages after the SDK's own handler, which drops what is older than half an hour. */
  attach(): void {
    this.deps.channel.onRawEvent?.(MESSAGE_EVENT, (raw) => this.redelivered(raw));
  }

  /** To be called at start-up and regularly while the event connection is up. */
  connected(): void {
    if (this.deps.active && !this.deps.active()) return;
    const { intake } = this.deps;
    intake.connected(this.now());
    if (intake.openGaps().length === 0 || this.running) return;
    this.running = true;
    void this.pass()
      .catch((err: unknown) => log.warn('catch-up', 'failed', { err: String(err) }))
      .finally(() => {
        this.running = false;
      });
  }

  /** One pass over everything the open gaps call for. Exposed for tests. */
  async pass(): Promise<void> {
    const { intake } = this.deps;
    const gaps = [...intake.openGaps()];
    if (gaps.length === 0) return;
    const from = Math.max(Math.min(...gaps) - MARGIN_MS, this.now() - INTAKE_KEEP_MS);
    const last = ++this.passes >= MAX_PASSES;
    let done = last;
    try {
      const conversations = this.left ?? (await this.deps.conversations(from));
      const failed: Conversation[] = [];
      const found = new Map<string, ListedMessage>();
      await eachOf(conversations, async (conversation) => {
        try {
          for (const item of await this.list(conversation, from)) if (item.message_id) found.set(item.message_id, item);
        } catch (err) {
          const again = mayWorkLater(err);
          if (again) failed.push(conversation);
          log[again ? 'warn' : 'info']('catch-up', 'read-failed', { ...conversation, again, code: larkErrorCode(err) ?? null, err: String(err) });
        }
      });
      const missed = [...found.values()].filter((item) => this.missed(item, from)).sort((a, b) => created(a) - created(b));
      const counts = await this.handle(missed, [...found.values()]);
      log.info('catch-up', 'pass', {
        from: new Date(from).toISOString(), conversations: conversations.length, messages: found.size, failed: failed.length, ...counts,
      });
      this.left = failed;
      done ||= failed.length === 0;
    } finally {
      if (done) {
        this.left = undefined;
        this.passes = 0;
        intake.caughtUp(gaps.length, this.now());
      }
    }
  }

  /**
   * Feishu delivered a message again after the SDK's limit: the SDK dropped
   * it, and it was in none of the conversations read back.
   */
  async redelivered(raw: unknown): Promise<void> {
    if (this.deps.active && !this.deps.active()) return;
    const message = (raw as { message?: Partial<RawMessageEvent['message']> } | undefined)?.message;
    const sender = (raw as Partial<RawMessageEvent> | undefined)?.sender;
    if (!message?.message_id || !message.chat_id || sender?.sender_type !== 'user') return;
    const { message_id, chat_id, chat_type, create_time, thread_id, content, message_type, mentions } = message;
    const item: ListedMessage = {
      message_id, chat_id, create_time, msg_type: message_type, body: { content },
      ...(chat_type ? { chat_type } : {}),
      ...(thread_id ? { thread_id } : {}),
      ...(mentions ? { mentions } : {}),
      sender: { id: sender.sender_id?.open_id, id_type: 'open_id', sender_type: 'user' },
    };
    if (this.now() - created(item) <= ACT_WITHIN_MS || !this.missed(item, 0)) return;
    await this.tell([item]);
  }

  /** The text to run instead of `content`: says so when an earlier process may have done part of it. */
  annotate(messageId: string, content: string): string {
    if (!this.begun.delete(messageId)) return content;
    return detectLocale([content]) === 'en'
      ? `${content}\n\n[after an interruption] Work on this message may already have begun before the bridge was cut off. First check what was really done (messages sent, commands run, files changed); do not repeat writes, device commands or messages.`
      : `${content}\n\n[中断后补处理] 这条消息在 bridge 中断前可能已经处理过一部分。请先核对实际进度（已发出的消息、已执行的命令、已改的文件），已经做过的写操作、设备指令和发出的消息不要重复。`;
  }

  private missed(item: ListedMessage, from: number): boolean {
    if (!item.message_id || !item.chat_id || item.deleted || item.msg_type === 'system') return false;
    // Bots appear here by app id only, which no access rule knows; what they said is not worth the guess.
    if (item.sender?.sender_type !== 'user' || created(item) < from) return false;
    if (this.deps.intake.has(item.message_id)) return false;
    const botId = this.deps.channel.botIdentity?.openId;
    return this.deps.wanted({
      chatId: item.chat_id,
      isDm: item.chat_type === 'p2p',
      mentionsBot: botId !== undefined && (item.mentions ?? []).some((m) => mentionId(m) === botId),
    });
  }

  private async handle(missed: ListedMessage[], all: ListedMessage[]): Promise<Record<string, number>> {
    const counts = { done: 0, acted: 0, told: 0 };
    const late = new Map<string, ListedMessage[]>();
    for (const item of missed) {
      const id = item.message_id ?? '';
      const verdict = judge(await this.ours(item, all));
      // It may have come in by itself while we were asking.
      if (this.deps.intake.has(id)) continue;
      if (verdict === 'done') {
        this.deps.intake.settle(id, this.now());
        counts.done++;
      } else if (this.now() - created(item) <= ACT_WITHIN_MS) {
        if (verdict === 'interrupted') this.begun.add(id);
        log.info('catch-up', 'act', { msgId: id, chatId: item.chat_id, threadId: item.thread_id, verdict, ageMs: this.now() - created(item) });
        await this.deliver(item);
        counts.acted++;
      } else {
        const key = item.thread_id ?? item.chat_id ?? '';
        late.set(key, [...(late.get(key) ?? []), item]);
      }
    }
    for (const items of late.values()) {
      await this.tell(items);
      counts.told += items.length;
    }
    return counts;
  }

  /** Our reactions on the message, and whether we wrote in its conversation after it. */
  private async ours(item: ListedMessage, all: ListedMessage[]): Promise<Parameters<typeof judge>[0]> {
    const reactions = new Set<string>();
    const res = (await this.deps.channel.rawClient.im.v1.messageReaction.list({
      path: { message_id: item.message_id ?? '' },
      params: { page_size: 50 },
    })) as { data?: { items?: { reaction_type?: { emoji_type?: string }; operator?: { operator_id?: string } }[] } };
    for (const { reaction_type, operator } of res.data?.items ?? []) {
      if (operator?.operator_id === this.deps.appId && reaction_type?.emoji_type) reactions.add(reaction_type.emoji_type);
    }
    let nearby = all;
    if (item.thread_id && reactions.size === 0 && !all.some((m) => m !== item && m.thread_id === item.thread_id)) {
      nearby = await this.list({ type: 'thread', id: item.thread_id }, created(item));
    }
    const repliedAfter = nearby.some(
      (m) =>
        m.sender?.id === this.deps.appId &&
        created(m) >= created(item) &&
        (m.parent_id === item.message_id || (item.thread_id !== undefined && m.thread_id === item.thread_id)),
    );
    return { reactions, repliedAfter };
  }

  /** Through the SDK's own handler, as if Feishu had just pushed it: same dedup, same rules, same intake. */
  private async deliver(item: ListedMessage): Promise<void> {
    const { builtinHandlers } = this.deps.channel as unknown as {
      builtinHandlers?: Record<string, ((raw: RawMessageEvent) => Promise<void>) | undefined>;
    };
    const handler = builtinHandlers?.[MESSAGE_EVENT];
    if (!handler) throw new Error('catch-up: the SDK exposes no message handler');
    await handler.call(builtinHandlers, toEvent(item));
  }

  /** One notice for the messages of a conversation that came too late to act on. */
  private async tell(late: ListedMessage[]): Promise<void> {
    for (const { message_id } of late) if (message_id) this.deps.intake.settle(message_id, this.now());
    const items = late.filter((item) => this.owed(item));
    const last = items.at(-1);
    if (!last?.message_id || !last.chat_id) return;
    const at = formatMoment(created(items[0] ?? last));
    const text =
      detectLocale([last.body?.content ?? '']) === 'en'
        ? `⚠️ I was offline when ${items.length === 1 ? 'this message was' : `these ${items.length} messages were`} sent (${at}) and only see ${items.length === 1 ? 'it' : 'them'} now. As that was a while ago, nothing was done; please send ${items.length === 1 ? 'it' : 'them'} again if still needed.`
        : `⚠️ 我当时离线，${items.length === 1 ? '这条消息' : `这里的 ${items.length} 条消息`}（${at} 发的）现在才看到。时间有点久了，没有自动处理；还需要的话，请重新发一次。`;
    try {
      await this.deps.channel.send(last.chat_id, { text }, { replyTo: last.message_id, ...(last.thread_id ? { replyInThread: true } : {}) });
      log.info('catch-up', 'told', { chatId: last.chat_id, threadId: last.thread_id, count: items.length });
    } catch (err) {
      log.warn('catch-up', 'tell-failed', { chatId: last.chat_id, err: String(err) });
    }
  }

  private owed(item: ListedMessage): boolean {
    if (!this.deps.owed) return true;
    return this.deps.owed({
      chatId: item.chat_id ?? '',
      isDm: item.chat_type === 'p2p',
      senderId: item.sender?.id ?? '',
      message: {
        content: textIn(item),
        rawContentType: item.msg_type ?? '',
        resources: [],
        mentions: (item.mentions ?? []).map((m) => ({ key: m.key ?? '', ...(m.name ? { name: m.name } : {}) })) as NormalizedMessage['mentions'],
        ...(item.parent_id ? { replyToMessageId: item.parent_id } : {}),
        ...(item.root_id ? { rootId: item.root_id } : {}),
        ...(item.thread_id ? { threadId: item.thread_id } : {}),
      },
    });
  }

  /** Messages of one conversation created at or after `from`, newest first. */
  private async list({ type, id }: Conversation, from: number): Promise<ListedMessage[]> {
    const out: ListedMessage[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.deps.channel.rawClient.im.v1.message.list({
        params: {
          container_id_type: type,
          container_id: id,
          sort_type: 'ByCreateTimeDesc',
          page_size: PAGE_SIZE,
          // Without this, CardKit 2.0 cards come back as "please upgrade your client".
          card_msg_content_type: 'user_card_content',
          // Threads cannot be asked for a period.
          ...(type === 'chat' ? { start_time: String(Math.floor(from / 1000)) } : {}),
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      const { items = [], has_more, page_token } = (res as { data?: { items?: ListedMessage[]; has_more?: boolean; page_token?: string } }).data ?? {};
      out.push(...items.filter((item) => created(item) >= from));
      const oldest = items.at(-1);
      if (!has_more || !page_token || !oldest || created(oldest) < from) break;
      pageToken = page_token;
    }
    return out;
  }
}

/** Where someone may have written to the bot since `from`: every group, and the private chats and topics it has sessions in. */
export async function recentConversations(
  { groups, sessions, catalog }: { groups: () => Promise<string[]>; sessions: SessionStore; catalog?: SessionCatalog },
  from: number,
): Promise<Conversation[]> {
  const chats = new Set(await groups());
  const topics = new Set<string>();
  const scopes = (since: number): string[] => [
    ...sessions.scopesSince(since),
    ...(catalog?.entries() ?? []).filter((entry) => entry.updatedAt >= since).map((entry) => entry.scopeId),
  ];
  for (const scope of scopes(from - PRIVATE_CHATS_SINCE_MS)) if (scope.startsWith('oc_')) chats.add(scope.split(':')[0] ?? scope);
  for (const scope of scopes(from - TOPICS_SINCE_MS)) {
    const topic = scope.split(':')[1];
    if (topic?.startsWith('omt_')) topics.add(topic);
  }
  return [...[...chats].map((id) => ({ type: 'chat' as const, id })), ...[...topics].map((id) => ({ type: 'thread' as const, id }))];
}

/** Not a "no" from Feishu (left the group, message gone) but trouble getting an answer. */
function mayWorkLater(err: unknown): boolean {
  const status = (err as { response?: { status?: number } } | undefined)?.response?.status;
  return status === undefined || status === 429 || status >= 500 || larkErrorCode(err) === RATE_LIMITED;
}

/** The event Feishu would have pushed for a message read from its history. */
export function toEvent(item: ListedMessage): RawMessageEvent {
  const { body, msg_type } = preExpandInteractive(item as ApiMessageItem);
  return {
    sender: { sender_id: { open_id: item.sender?.id }, sender_type: item.sender?.sender_type },
    message: {
      message_id: item.message_id ?? '',
      ...(item.root_id ? { root_id: item.root_id } : {}),
      ...(item.parent_id ? { parent_id: item.parent_id } : {}),
      create_time: String(item.create_time ?? ''),
      chat_id: item.chat_id ?? '',
      ...(item.thread_id ? { thread_id: item.thread_id } : {}),
      chat_type: item.chat_type === 'p2p' ? 'p2p' : 'group',
      message_type: msg_type ?? 'text',
      content: body?.content ?? '',
      mentions: (item.mentions ?? []).map((m) => ({
        key: m.key ?? '',
        id: { open_id: mentionId(m) },
        ...(m.name ? { name: m.name } : {}),
        ...(m.tenant_key ? { tenant_key: m.tenant_key } : {}),
      })),
    },
  } as RawMessageEvent;
}

/** The list API gives a plain id where events have an object. */
const mentionId = ({ id }: NonNullable<ListedMessage['mentions']>[number]): string | undefined =>
  typeof id === 'string' ? id : id?.open_id;

/** What a plain text message says; empty for any other kind. */
function textIn(item: ListedMessage): string {
  try {
    const { text } = JSON.parse(item.body?.content ?? '') as { text?: unknown };
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

function created(item: ListedMessage): number {
  const ms = Number.parseInt(String(item.create_time ?? ''), 10);
  return Number.isFinite(ms) ? ms : 0;
}

async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
}
