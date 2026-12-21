import { describe, expect, it } from 'vitest';
import { resumePromptFor, type PendingResume } from '../../../src/bot/auto-resume';
import { interruptedNoticeText } from '../../../src/bot/interrupted-notice';
import type { RunRecord } from '../../../src/runtime/run-registry';

const base: PendingResume = {
  scope: 'oc_x',
  chatId: 'oc_x',
  chatType: 'p2p',
  senderId: 'ou_a',
  originMessageId: 'om_1',
  resumeAt: 0,
  kind: 'interrupted',
  reason: 'shutdown',
  attempt: 1,
  createdAt: 0,
};

describe('resume every interrupted run (2026-12-21)', () => {
  it('uses the ledger prompt when the run kept a ledger', () => {
    expect(resumePromptFor({ ...base, ledger: '/tmp/l.md' })).toContain('/tmp/l.md');
  });

  it('still resumes from context when there is no ledger, warning not to repeat writes', () => {
    const p = resumePromptFor(base);
    expect(p).toContain('[自动续跑]');
    expect(p).toContain('bridge 关闭');
    expect(p).toContain('不要重复');
    expect(p).not.toContain('额度');
  });

  it('notice says it will continue by itself even without a ledger', () => {
    const rec = {
      runId: 'r1', scope: 'oc_x', chatId: 'oc_x', originMessageId: 'om_1', promptPreview: 'x',
      chatType: 'p2p', actorId: 'ou_a', startedAt: 0, ownerPid: 1,
    } as unknown as RunRecord;
    const text = interruptedNoticeText(rec, 'restart', 1000, true);
    expect(text).toContain('自动接着做');
    expect(text).not.toContain('undefined');
  });
});
