import { describe, expect, it } from 'vitest';
import { clearsPendingQueue } from '../../../src/commands/index';

describe('clearsPendingQueue', () => {
  it('is true for the commands that end or restart the conversation', () => {
    for (const text of ['/stop', '/new', '/reset', '/new 换个话题', '  /stop  ']) {
      expect(clearsPendingQueue(text), text).toBe(true);
    }
  });

  it('is false for every other command, so a /status does not drop what others queued', () => {
    for (const text of ['/status', '/help', '/usage week', '/cron list', '/model', '/cd /tmp', '/coffee']) {
      expect(clearsPendingQueue(text), text).toBe(false);
    }
  });

  it('is false for text that is not a command', () => {
    expect(clearsPendingQueue('帮我看一下 /stop 是什么意思')).toBe(false);
    expect(clearsPendingQueue('')).toBe(false);
  });
});
