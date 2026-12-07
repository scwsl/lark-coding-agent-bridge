import type { LarkChannel } from '@larksuite/channel';
import { answerPosts, codeBlocksAllShort, codeOnlyPosts, hasCodeBlock, hasMarkdownTable, replaceCodeBlocks } from './answer-post';
import { runStrings, type Locale } from './i18n';
import type { Block, RunState } from './run-state';
import { log } from '../core/logger';
import { larkErrorCode } from '../core/lark-error';

/*
 * Rich-text (post) delivery of a finished answer and its code: a card's code
 * blocks have no copy icon, a post's do. Shared by chat replies (bot/) and
 * scheduled jobs (scheduler/), so it lives below both.
 */

/**
 * Posts in order, each a reply to the one before it (the way the SDK threads
 * the chunks of a long markdown message). Returns their message ids.
 */
export async function sendPosts(
  channel: LarkChannel,
  chatId: string,
  posts: object[],
  sendOpts: { replyTo?: string; replyInThread?: boolean },
): Promise<string[]> {
  const ids: string[] = [];
  for (const post of posts) {
    // Without an anchor (a scheduled job at chat level) each post goes to the
    // chat on its own; with one, they chain so they stay together.
    const replyTo = sendOpts.replyTo === undefined ? undefined : (ids.at(-1) ?? sendOpts.replyTo);
    const result = await channel.send(chatId, { post }, replyTo === undefined ? {} : { ...sendOpts, replyTo });
    requireMessageReceipt(result, 'post');
    ids.push(result.messageId);
  }
  return ids;
}

/**
 * A finished reply, in one go, as posts (split to fit): the SDK's own
 * `{ markdown }` send puts code blocks back with `String.replace` (`$$`, `$&`,
 * `$'` in code get rewritten) and squeezes blank lines inside them.
 * Returns the ids of the messages sent.
 */
export async function sendMarkdownAsPosts(
  channel: LarkChannel,
  chatId: string,
  markdown: string,
  sendOpts: { replyTo: string; replyInThread?: boolean },
): Promise<string[]> {
  return sendPosts(channel, chatId, answerPosts(markdown), sendOpts);
}

/** Index of the run's answer in `blocks`: the text blocks after the last tool call. */
export function answerStart(blocks: Block[]): number {
  let i = blocks.length;
  while (i > 0 && blocks[i - 1]!.kind === 'text') i--;
  return i;
}

export function answerFrom(blocks: Block[], start: number): string {
  return blocks
    .slice(start)
    .map((b) => (b.kind === 'text' ? b.content.trim() : ''))
    .filter(Boolean)
    .join('\n\n');
}

/** The finished card with its answer replaced by a line pointing down at the message holding it. */
export function answerMovedState(state: RunState, locale: Locale): RunState {
  const start = answerStart(state.blocks);
  return {
    ...state,
    blocks: [
      ...state.blocks.slice(0, start),
      { kind: 'text', content: runStrings(locale).answerBelow, streaming: false },
    ],
  };
}

/** The finished card with each code block of its answer replaced by a line pointing down at the post holding it. */
export function codeMovedState(state: RunState, locale: Locale): RunState {
  const start = answerStart(state.blocks);
  const placeholder = runStrings(locale).codeBelow;
  return {
    ...state,
    blocks: state.blocks.map((b, i) =>
      i >= start && b.kind === 'text' ? { ...b, content: replaceCodeBlocks(b.content, placeholder) } : b,
    ),
  };
}

/**
 * Make the code in a finished answer copyable. A code block on a card has no
 * copy icon (and a card can't write the clipboard); one in a rich-text (post)
 * message does, and copies the block whole. So an answer holding code goes
 * out as posts of its own, and the card keeps the process with a line
 * pointing down at them. A post can't draw tables, so an answer with one
 * stays on the card and only its code blocks follow as a post (the card's
 * copies then turn into a line pointing down at it, so the code isn't shown
 * twice); so does every answer when there is no card to point from
 * (`updateCard` absent). Code that would only follow as a post is not sent
 * when every block is one short line ({@link codeBlocksAllShort}): selecting
 * it on the card is as easy as a copy icon.
 *
 * `state` is the finished run as the user sees it (`filterForPrefs`-projected).
 * Nothing is sent for an answer without code, or a run that didn't finish
 * cleanly. When sending fails the card keeps the answer.
 */
export async function deliverCodeNatively(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  /** `replyTo` absent: a scheduled job's chat-level result, posted straight into the chat. */
  sendOpts: { replyTo?: string; replyInThread?: boolean };
  state: RunState;
  locale: Locale;
  updateCard?: (state: RunState) => Promise<void>;
  /** Post only the code blocks even when the answer has no table (the `final-card` mode keeps the answer on its card). */
  codeOnly?: boolean;
}): Promise<'answer' | 'code' | 'none'> {
  const { state, scope } = input;
  if (state.terminal !== 'done') return 'none';
  const answer = answerFrom(state.blocks, answerStart(state.blocks));
  if (!hasCodeBlock(answer)) return 'none';
  const as = input.updateCard && !input.codeOnly && !hasMarkdownTable(answer) ? 'answer' : 'code';
  if (as === 'code' && codeBlocksAllShort(answer)) {
    log.info('outbound', 'code-post-skipped', { scope, reason: 'short' });
    return 'none';
  }
  try {
    const ids = await sendPosts(
      input.channel,
      input.chatId,
      as === 'answer' ? answerPosts(answer) : codeOnlyPosts(answer),
      input.sendOpts,
    );
    log.info('outbound', 'answer-post', { scope, as, posts: ids.length, chars: answer.length, messageId: ids[0] });
  } catch (err) {
    log.fail('stream', err, { step: 'answer-post', as });
    return 'none';
  }
  if (input.updateCard) {
    try {
      await input.updateCard(as === 'answer' ? answerMovedState(state, input.locale) : codeMovedState(state, input.locale));
    } catch (err) {
      log.warn('stream', 'answer-pointer-failed', { scope, as, code: larkErrorCode(err) ?? null });
    }
  }
  return as;
}

export function requireMessageReceipt(result: { messageId?: string }, type: string): void {
  if (!result.messageId?.trim()) {
    throw new Error(`final ${type} reply missing message receipt`);
  }
}
