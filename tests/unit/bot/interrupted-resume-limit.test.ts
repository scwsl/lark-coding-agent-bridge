import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoResumer, type PendingResume } from '../../../src/bot/auto-resume';
import { autoResumeMessage, interruptedResumeFor } from '../../../src/bot/channel';
import { humanRequesters, senderTypeOf } from '../../../src/bot/prompt-build';
import { MAX_INTERRUPT_RESUMES } from '../../../src/bot/task-ledger';
import type { RunRecord } from '../../../src/runtime/run-registry';

const SCOPE = 'oc_x';

function record(over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: 'r1',
    scope: SCOPE,
    chatId: 'oc_x',
    originMessageId: 'om_1',
    promptPreview: '查一下',
    startedAt: 0,
    ownerPid: 1,
    resumeAs: { senderId: 'ou_a', senderType: 'user', chatType: 'group' },
    ...over,
  };
}

/** What a run started by a fired resume records, as channel.ts does. */
async function rerun(resume: PendingResume): Promise<RunRecord> {
  const resumer = new AutoResumer({ fire: async () => {}, now: () => resume.resumeAt });
  await resumer.schedule(resume);
  await resumer.tick();
  const crashes = resumer.crashesOf(SCOPE, true);
  return record(crashes ? { crashes } : {});
}

afterEach(() => vi.restoreAllMocks());

describe('a task the bridge keeps dying under', () => {
  it('is resumed MAX_INTERRUPT_RESUMES times, then left to its starter', async () => {
    let rec = record();
    for (let i = 1; i <= MAX_INTERRUPT_RESUMES; i++) {
      const resume = interruptedResumeFor(rec, 'restart');
      expect(resume?.crashes).toBe(i);
      rec = await rerun(resume!);
    }
    expect(interruptedResumeFor(rec, 'restart')).toBeUndefined();
  });

  it('orderly restarts and hand-overs never use the count up', async () => {
    let rec = record();
    for (let i = 0; i < MAX_INTERRUPT_RESUMES * 2; i++) {
      const resume = interruptedResumeFor(rec, i % 2 ? 'moved' : 'shutdown');
      expect(resume).toBeDefined();
      rec = await rerun(resume!);
    }
    expect(rec.crashes).toBeUndefined();
  });

  it('keeps the count across an orderly restart in between', async () => {
    const rec = await rerun(interruptedResumeFor(record({ crashes: MAX_INTERRUPT_RESUMES }), 'shutdown')!);
    expect(interruptedResumeFor(rec, 'restart')).toBeUndefined();
  });

  it('a run someone asked for starts from zero', async () => {
    const resumer = new AutoResumer({ fire: async () => {}, now: () => 1 });
    await resumer.schedule({ ...interruptedResumeFor(record({ crashes: 2 }), 'restart')!, resumeAt: 0 });
    await resumer.tick();
    expect(resumer.crashesOf(SCOPE, true)).toBe(3);
    expect(resumer.crashesOf(SCOPE, false)).toBe(0);
  });
});

describe('a resumed run still knows who started it', () => {
  it('a person is @-ed when it ends', () => {
    const msg = autoResumeMessage(interruptedResumeFor(record(), 'restart')!);
    expect(humanRequesters([msg])).toEqual([{ openId: 'ou_a' }]);
  });

  it('a bot stays a bot, for the bot limits', () => {
    const rec = record({ resumeAs: { senderId: 'ou_b', senderType: 'bot', chatType: 'group' } });
    const msg = autoResumeMessage(interruptedResumeFor(rec, 'shutdown')!);
    expect(senderTypeOf(msg)).toBe('bot');
    expect(humanRequesters([msg])).toEqual([]);
  });

  it('records from before the type was kept resume as before', () => {
    const rec = record({ resumeAs: { senderId: 'ou_a', chatType: 'group' } });
    expect(senderTypeOf(autoResumeMessage(interruptedResumeFor(rec, 'restart')!))).toBeUndefined();
  });
});
