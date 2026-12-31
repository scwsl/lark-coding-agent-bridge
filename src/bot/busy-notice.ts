import type { LarkChannel, SendOptions } from '@larksuite/channel';
import { log } from '../core/logger';

/** A message taken this long ago and still without a run gets a word about it. */
export const BUSY_NOTICE_MS = 20_000;

/** What a message that has no run yet is waiting for. */
export type BusyStage = 'files' | 'preparing' | 'to-standby' | 'from-standby';

const DOING: Record<BusyStage, string> = {
  files: '正在下载附件',
  preparing: '主机响应较慢，正在做开工前的准备',
  'to-standby': '正在把会话同步到从机',
  'from-standby': '正在从从机取回会话',
};

export interface BusyNotice {
  /** What it waits for from now on; the notice names the stage it is sent in. */
  at(stage: BusyStage): void;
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
  let stage: BusyStage = 'preparing';
  const timer = setTimeout(() => {
    log.warn('run', 'slow-start', { scope: target.scope, delayMs, stage });
    const markdown = `⏳ ${DOING[stage]}，好了就开始处理，不用重发。`;
    channel.send(target.chatId, { markdown }, target.sendOpts).catch((err: unknown) => log.fail('run', err, { step: 'busy-notice' }));
  }, delayMs);
  timer.unref?.();
  return { at: (now) => void (stage = now), cancel: () => clearTimeout(timer) };
}
