import type { NormalizedMessage } from '@larksuite/channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoverText, tellHandover } from '../../../src/bot/handover-notice';
import { PendingQueue } from '../../../src/bot/pending-queue';
import { holdTopicOpener, takeTopicOpener } from '../../../src/bot/topic-opener';
import { type DutyState, holdNewWork, installDuty } from '../../../src/runtime/duty';

const msg = (id: string, content = '查一下', senderType: 'user' | 'bot' = 'user') =>
  ({ messageId: id, chatId: 'oc_1', content, senderType, raw: { sender: { sender_type: senderType } } }) as unknown as NormalizedMessage;
let state: DutyState;
const as = (standIn: boolean) => installDuty({ state: () => state, machine: standIn ? 'm4' : 'main', standIn });
const feishu = () => ({ reply: vi.fn(async () => ({})), updateCard: vi.fn(async () => {}) });
type Channel = Parameters<typeof tellHandover>[0];

beforeEach(() => {
  state = 'on';
});
afterEach(() => {
  installDuty(undefined);
  vi.useRealTimers();
});

describe('换班提示', () => {
  it('names the machine duty goes to, in the language of the message', () => {
    as(true);
    expect(handoverText([msg('a')])).toContain('正在换回主机');
    expect(handoverText([msg('a', 'please check the export limit')])).toContain('back to the primary');
    as(false);
    expect(handoverText([msg('a')])).toContain('正在换到从机');
  });

  it('turns the opener card into the notice instead of leaving it at 正在思考', async () => {
    as(true);
    holdTopicOpener('s1', { messageId: 'om_card', title: 'Occam', fallbackText: '已开话题' });
    const channel = feishu();
    await tellHandover(channel as unknown as Channel, 's1', [msg('a')]);
    expect(JSON.stringify(channel.updateCard.mock.calls)).toContain('正在换回主机');
    expect(channel.reply).not.toHaveBeenCalled();
    expect(takeTopicOpener('s1')).toBeUndefined();
  });

  it('answers the message when there is no card, or the card cannot be changed', async () => {
    as(true);
    const channel = feishu();
    await tellHandover(channel as unknown as Channel, 's2', [msg('a'), msg('b')]);
    expect(channel.reply).toHaveBeenCalledTimes(1);
    expect(channel.reply.mock.calls[0]).toMatchObject([{ messageId: 'b' }, { markdown: expect.stringContaining('正在换回主机') }]);
    holdTopicOpener('s3', { messageId: 'om_card', title: 'Occam', fallbackText: '已开话题' });
    channel.updateCard.mockRejectedValueOnce(new Error('gone'));
    await tellHandover(channel as unknown as Channel, 's3', [msg('c')]);
    expect(channel.reply).toHaveBeenCalledTimes(2);
  });

  it('says nothing to other bots', async () => {
    as(true);
    const channel = feishu();
    await tellHandover(channel as unknown as Channel, 's4', [msg('a', '告警', 'bot')]);
    expect(channel.reply).not.toHaveBeenCalled();
  });
});

describe('PendingQueue while the machines change over', () => {
  it('reports a held batch once, and runs it when the change-over is called off', () => {
    vi.useFakeTimers();
    as(true);
    const flushed: string[][] = [];
    const held: string[] = [];
    const queue = new PendingQueue(100, (_scope, batch) => flushed.push(batch.map((m) => m.messageId)), undefined, (scope) => held.push(scope));
    const release = holdNewWork();
    queue.push('s', msg('a'));
    vi.advanceTimersByTime(5_000);
    queue.push('s', msg('b'));
    vi.advanceTimersByTime(5_000);
    expect(held).toEqual(['s']);
    expect(flushed).toEqual([]);
    release();
    vi.advanceTimersByTime(1_500);
    expect(flushed).toEqual([['a', 'b']]);
  });

  it('stays silent when it is merely unclear who is on duty', () => {
    vi.useFakeTimers();
    as(true);
    state = 'suspended';
    const held: string[] = [];
    const queue = new PendingQueue(100, () => {}, undefined, (scope) => held.push(scope));
    queue.push('s', msg('a'));
    vi.advanceTimersByTime(5_000);
    expect(held).toEqual([]);
    queue.stop();
  });
});
