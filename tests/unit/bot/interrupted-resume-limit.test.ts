import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoResumer, type PendingResume } from '../../../src/bot/auto-resume';
import { attemptAfterInterrupt, autoResumeMessage, continuesByHand, interruptedResumeFor } from '../../../src/bot/channel';
import { humanRequesters, senderTypeOf } from '../../../src/bot/prompt-build';
import { MAX_INTERRUPT_RESUMES } from '../../../src/bot/task-ledger';
import type { NormalizedMessage } from '@larksuite/channel';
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

describe('a task whose process keeps getting killed', () => {
  /** The attempt numbers a task goes through, one interruption after another. */
  async function attempts(reasons: Array<'killed' | 'shutdown' | 'moved'>): Promise<Array<number | undefined>> {
    const resumer = new AutoResumer({ fire: async () => {}, now: () => 1 });
    const out: Array<number | undefined> = [];
    for (const reason of reasons) {
      const attempt = attemptAfterInterrupt(resumer.nextAttempt(SCOPE, out.length > 0), reason);
      out.push(attempt);
      if (attempt === undefined) break;
      await resumer.schedule({ ...interruptedResumeFor(record(), 'shutdown')!, attempt, resumeAt: 0 });
      await resumer.tick();
    }
    return out;
  }

  it('is given up after MAX_INTERRUPT_RESUMES', async () => {
    expect(await attempts(['killed', 'killed', 'killed', 'killed'])).toEqual([1, 2, 3, undefined]);
  });

  it('is not given up for restarts and hand-overs, however many', async () => {
    expect(await attempts(['shutdown', 'moved', 'shutdown', 'shutdown', 'shutdown'])).toEqual([0, 0, 0, 0, 0]);
    expect(await attempts(['killed', 'killed', 'shutdown', 'killed', 'shutdown', 'killed'])).toEqual([1, 2, 2, 3, 3, undefined]);
  });
});

describe('going on by hand before the resume comes due', () => {
  const waiting = interruptedResumeFor(record(), 'shutdown', 1_000)!;
  const msg = (over: Partial<NormalizedMessage> = {}): NormalizedMessage =>
    ({ senderId: 'ou_a', createTime: 2_000, content: '继续', rawContentType: 'text', ...over }) as NormalizedMessage;

  it('replaces the resume', () => {
    expect(continuesByHand(waiting, [msg()])).toBe(true);
  });

  it.each([
    ['a message queued before the interruption', waiting, msg({ createTime: 900 })],
    ['someone else in the chat', waiting, msg({ senderId: 'ou_b' })],
    ['the resume itself', waiting, autoResumeMessage(waiting)],
    ['a task waiting for quota', { ...waiting, kind: 'quota' as const }, msg()],
  ])('does not for %s', (_name, resume, m) => {
    expect(continuesByHand(resume, [m])).toBe(false);
  });
});
