import type { LarkChannel } from '@larksuite/channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUSY_NOTICE_MS, startBusyNotice } from '../../../src/bot/busy-notice';

const target = { chatId: 'oc_1', scope: 'oc_1:omt_1', sendOpts: { replyTo: 'om_1', replyInThread: true } };

describe('startBusyNotice', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('tells the sender once when the run has not started in time, under their message', () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'om_2' });
    startBusyNotice({ send } as unknown as LarkChannel, target);
    vi.advanceTimersByTime(BUSY_NOTICE_MS - 1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(BUSY_NOTICE_MS * 5);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('oc_1', { markdown: expect.stringContaining('主机响应较慢') }, target.sendOpts);
  });

  it('names what the message is waiting for at that moment', () => {
    const send = vi.fn().mockResolvedValue({});
    const notice = startBusyNotice({ send } as unknown as LarkChannel, target);
    notice.at('files');
    vi.advanceTimersByTime(BUSY_NOTICE_MS - 1);
    notice.at('to-standby');
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledWith('oc_1', { markdown: '⏳ 正在把会话同步到从机，好了就开始处理，不用重发。' }, target.sendOpts);
  });

  it('says nothing once cancelled', () => {
    const send = vi.fn().mockResolvedValue({});
    startBusyNotice({ send } as unknown as LarkChannel, target).cancel();
    vi.advanceTimersByTime(BUSY_NOTICE_MS * 2);
    expect(send).not.toHaveBeenCalled();
  });

  it('survives a failed send', async () => {
    const send = vi.fn().mockRejectedValue(new Error('限流'));
    startBusyNotice({ send } as unknown as LarkChannel, target);
    await vi.advanceTimersByTimeAsync(BUSY_NOTICE_MS);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
