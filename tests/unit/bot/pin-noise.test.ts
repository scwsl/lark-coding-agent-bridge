import { describe, expect, it } from 'vitest';
import { isPinNoiseMessage } from '../../../src/bot/pin-noise';

type Msg = Parameters<typeof isPinNoiseMessage>[0];

function msg(content: string, extra: Partial<Msg> = {}): Msg {
  return { content, rawContentType: 'text', resources: [], mentions: [], ...extra };
}

describe('isPinNoiseMessage', () => {
  it('matches exactly 1 / 11 / 111', () => {
    for (const c of ['1', '11', '111', ' 11 \n']) expect(isPinNoiseMessage(msg(c))).toBe(true);
  });

  it('ignores anything else', () => {
    for (const c of ['1111', '2', '12', '1 1', '１', '1。', 'ok 1', '']) expect(isPinNoiseMessage(msg(c))).toBe(false);
  });

  it('strips a leading @bot mention', () => {
    const mentions = [{ key: '@_user_1', name: 'Occam', isBot: true }];
    expect(isPinNoiseMessage(msg('@Occam 11', { mentions }))).toBe(true);
    expect(isPinNoiseMessage(msg('@_user_1 111', { mentions }))).toBe(true);
  });

  it('keeps messages with attachments or non-text types', () => {
    expect(isPinNoiseMessage(msg('1', { resources: [{ type: 'image', fileKey: 'k' }] }))).toBe(false);
    expect(isPinNoiseMessage(msg('1', { rawContentType: 'interactive' }))).toBe(false);
  });

  it('keeps quote replies but not plain in-topic messages', () => {
    expect(isPinNoiseMessage(msg('1', { replyToMessageId: 'om_q', rootId: 'om_q' }))).toBe(false);
    expect(isPinNoiseMessage(msg('1', { replyToMessageId: 'om_q', rootId: 'om_root', threadId: 'omt_1' }))).toBe(false);
    expect(isPinNoiseMessage(msg('1', { replyToMessageId: 'om_root', rootId: 'om_root', threadId: 'omt_1' }))).toBe(true);
  });
});
