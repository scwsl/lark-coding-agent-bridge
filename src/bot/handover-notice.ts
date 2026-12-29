import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { detectLocale } from '../card/i18n';
import { log } from '../core/logger';
import { standingIn } from '../runtime/duty';
import { senderTypeOf } from './prompt-build';
import { releaseTopicOpener } from './topic-opener';

/**
 * 换班提示: while duty moves to the other machine, messages are taken in but
 * not started. Say so, instead of staying silent or leaving the topic's
 * opener card at 「正在思考」: the machine that takes over does not know that
 * card and answers with one of its own.
 */
export function handoverText(messages: readonly Pick<NormalizedMessage, 'content'>[]): string {
  const back = standingIn();
  if (detectLocale(messages.map((m) => m.content ?? '')) === 'en') {
    return `🔄 Switching ${back ? 'back to the primary' : 'to the standby'} machine. This will be handled automatically in a few minutes; no need to resend.`;
  }
  return `🔄 正在${back ? '换回主机' : '换到从机'}，几分钟后自动处理，不用重发。`;
}

export async function tellHandover(
  channel: Pick<LarkChannel, 'reply' | 'updateCard'>,
  scope: string,
  messages: readonly NormalizedMessage[],
): Promise<void> {
  const text = handoverText(messages);
  if (await releaseTopicOpener(channel, scope, text)) return;
  const msg = messages.filter((m) => senderTypeOf(m) !== 'bot').at(-1);
  if (!msg) return;
  try {
    await channel.reply(msg, { markdown: text });
    log.info('queue', 'handover-told', { scope, msgId: msg.messageId });
  } catch (err) {
    log.warn('queue', 'handover-tell-failed', { scope, msgId: msg.messageId, err: String(err) });
  }
}
