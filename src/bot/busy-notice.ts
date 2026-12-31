import type { LarkChannel, SendOptions } from '@larksuite/channel';
import { log } from '../core/logger';

/** A message taken this long ago and still without a run gets a word about it. */
export const BUSY_NOTICE_MS = 10_000;

const TEXT = '⏳ 主机繁忙或附件较大，这条消息还在准备，好了就开始处理，不用重发。';

export interface BusyNotice {
  /** The run started, or something else already told the sender it waits. */
  cancel(): void;
}

/**
 * Preparing a run normally takes a second or two. On a loaded host it can take
 * far longer, and until the reply card is up the sender only sees a reaction:
 * say once that the message was not lost.
 */
export function startBusyNotice(
  channel: LarkChannel,
  target: { chatId: string; scope: string; sendOpts: SendOptions },
  delayMs: number = BUSY_NOTICE_MS,
): BusyNotice {
  const timer = setTimeout(() => {
    log.warn('run', 'slow-start', { scope: target.scope, delayMs });
    channel.send(target.chatId, { markdown: TEXT }, target.sendOpts).catch((err: unknown) => log.fail('run', err, { step: 'busy-notice' }));
  }, delayMs);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}
