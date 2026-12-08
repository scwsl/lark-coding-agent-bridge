import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { QueueTicketDesk, queueTicketEnabled } from '../../../src/bot/queue-ticket';
import { ticketCode, ticketHtml, ticketMarkdown, ticketNumber, ticketRows } from '../../../src/bot/queue-ticket-html';
import { ProcessPool } from '../../../src/runtime/process-pool';

const at = (iso: string) => () => new Date(iso);
const msg = (id: string, threadId?: string) => ({ chatId: 'oc_1', messageId: id, ...(threadId ? { threadId } : {}) });

describe('QueueTicketDesk numbering', () => {
  it('numbers each message once, in order', () => {
    const desk = new QueueTicketDesk({ now: at('2026-12-08T10:00:00') });
    expect(desk.take('om_a')).toBe(1);
    expect(desk.take('om_b')).toBe(2);
    expect(desk.take('om_a')).toBe(1);
  });

  it('starts again at 1 on a new day', () => {
    let now = new Date('2026-12-08T23:59:00');
    const desk = new QueueTicketDesk({ now: () => now });
    desk.take('om_a');
    desk.recordDone(60_000);
    now = new Date('2026-12-09T00:01:00');
    expect(desk.take('om_b')).toBe(1);
    expect(desk.stats().done).toBe(0);
  });

  it('keeps today\'s count and durations across a restart', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'qt-')), 'queue-ticket.json');
    const first = new QueueTicketDesk({ file, now: at('2026-12-08T10:00:00') });
    await first.ready();
    first.take('om_a');
    first.take('om_b');
    first.recordDone(120_000);
    await first.flush();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ date: '2026-12-08', count: 2 });
    const second = new QueueTicketDesk({ file, now: at('2026-12-08T11:00:00') });
    await second.ready();
    expect(second.take('om_c')).toBe(3);
    expect(second.stats().done).toBe(1);
  });

  it('forgets a saved state from another day', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'qt-')), 'queue-ticket.json');
    const first = new QueueTicketDesk({ file, now: at('2026-12-07T10:00:00') });
    await first.ready();
    first.take('om_a');
    await first.flush();
    const second = new QueueTicketDesk({ file, now: at('2026-12-08T10:00:00') });
    await second.ready();
    expect(second.take('om_b')).toBe(1);
  });
});

describe('QueueTicketDesk estimates', () => {
  it('reports average and median minutes of today\'s runs', () => {
    const desk = new QueueTicketDesk({ now: at('2026-12-08T10:00:00') });
    for (const m of [1, 2, 9]) desk.recordDone(m * 60_000);
    expect(desk.stats()).toEqual({ done: 3, avgMinutes: 4, medianMinutes: 2 });
  });

  it('behind a run: the typical run minus how long it has been going, at least 1 minute', () => {
    const desk = new QueueTicketDesk({ now: at('2026-12-08T10:00:00') });
    for (const m of [4, 6]) desk.recordDone(m * 60_000);
    const view = desk.view('om_a', { reason: 'scope', busy: 3, cap: 10, aheadElapsedMs: 2 * 60_000 });
    expect(view.etaMinutes).toBe(3);
    expect(desk.view('om_b', { reason: 'scope', busy: 3, cap: 10, aheadElapsedMs: 60 * 60_000 }).etaMinutes).toBe(1);
  });

  it('waiting for a slot: scales with the waiters ahead over the slots', () => {
    const desk = new QueueTicketDesk({ now: at('2026-12-08T10:00:00') });
    desk.recordDone(10 * 60_000);
    const view = desk.view('om_a', { reason: 'pool', busy: 10, cap: 10, ahead: 4 });
    expect(view.etaMinutes).toBe(5);
    expect(view.ahead).toBe(4);
  });
});

describe('QueueTicketDesk.issue', () => {
  it('replies with the rendered image, once per message', async () => {
    const reply = vi.fn(async () => ({ messageId: 'om_t' }));
    const render = vi.fn(async (_html: string) => Buffer.from('png'));
    const desk = new QueueTicketDesk({ now: at('2026-12-08T10:00:00'), render });
    const m = msg('om_a', 'omt_1');
    expect(await desk.issue({ reply } as never, m, { reason: 'pool', busy: 10, cap: 10, ahead: 0 })).toBe(true);
    expect(await desk.issue({ reply } as never, m, { reason: 'pool', busy: 10, cap: 10, ahead: 0 })).toBe(true);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(m, { image: { source: Buffer.from('png') } });
    expect(render.mock.calls[0]![0]).toContain('OC001');
  });

  it('falls back to a text ticket when nothing can render it', async () => {
    const reply = vi.fn(async () => ({ messageId: 'om_t' }));
    const desk = new QueueTicketDesk({ now: at('2026-12-08T10:00:00'), render: async () => undefined });
    await desk.issue({ reply } as never, msg('om_a'), { reason: 'scope', busy: 2, cap: 10, aheadElapsedMs: 0 });
    const input = (reply.mock.calls[0] as unknown as [unknown, { markdown: string }])[1];
    expect(input.markdown).toContain('OC001');
    expect(input.markdown).toContain('本会话 1 单进行中');
  });

  it('a render error also falls back to text', async () => {
    const reply = vi.fn(async () => ({ messageId: 'om_t' }));
    const desk = new QueueTicketDesk({
      now: at('2026-12-08T10:00:00'),
      render: async () => {
        throw new Error('chrome crashed');
      },
    });
    expect(await desk.issue({ reply } as never, msg('om_a'), { reason: 'pool', busy: 10, cap: 10, ahead: 1 })).toBe(true);
    expect(reply.mock.calls[0]).toBeDefined();
  });

  it('reports false when the reply fails, and may try again', async () => {
    const reply = vi
      .fn()
      .mockRejectedValueOnce(new Error('230002'))
      .mockResolvedValue({ messageId: 'om_t' });
    const desk = new QueueTicketDesk({ now: at('2026-12-08T10:00:00'), render: async () => undefined });
    expect(await desk.issue({ reply } as never, msg('om_a'), { reason: 'pool', busy: 10, cap: 10, ahead: 0 })).toBe(false);
    expect(await desk.issue({ reply } as never, msg('om_a'), { reason: 'pool', busy: 10, cap: 10, ahead: 0 })).toBe(true);
  });
});

describe('ticket page', () => {
  const view = {
    no: 71,
    takenAt: new Date('2026-12-08T13:58:48'),
    busy: 10,
    cap: 10,
    reason: 'pool' as const,
    ahead: 2,
    etaMinutes: 3.4,
    doneToday: 70,
    avgMinutes: 4.4,
    medianMinutes: 1.6,
  };

  it('shows the number, the wait and today\'s stats', () => {
    expect(ticketNumber(71)).toBe('OC071');
    expect(ticketCode(view)).toBe('20261208-OC071');
    expect(ticketRows(view)).toEqual([
      ['取号时间', '13:58:48'],
      ['受理窗口', '10 / 10 在忙'],
      ['前面等候', '2 人'],
      ['预计等待', '约 3 分钟'],
    ]);
    const html = ticketHtml(view);
    expect(html).toContain('星期二');
    expect(html).toContain('今日第 71 位');
    expect(html).toContain('今日已办 70 单 · 平均 4.4 分钟 · 中位 1.6 分钟');
    expect(ticketMarkdown(view)).not.toContain('<br>');
  });
});

describe('queueTicketEnabled', () => {
  it('is on unless set to false', () => {
    expect(queueTicketEnabled(undefined)).toBe(true);
    expect(queueTicketEnabled(true)).toBe(true);
    expect(queueTicketEnabled(false)).toBe(false);
  });
});

describe('ProcessPool onWait', () => {
  it('tells a caller that has to queue where it stands, and nobody else', async () => {
    const pool = new ProcessPool(() => 1);
    const first = vi.fn();
    const release = await pool.acquire(first);
    expect(first).not.toHaveBeenCalled();
    const second = vi.fn();
    const third = vi.fn();
    const p2 = pool.acquire(second);
    const p3 = pool.acquire(third);
    expect(second).toHaveBeenCalledWith({ ahead: 0, active: 1, cap: 1 });
    expect(third).toHaveBeenCalledWith({ ahead: 1, active: 1, cap: 1 });
    release();
    (await p2)();
    (await p3)();
  });

  it('a throwing callback does not lose the slot', async () => {
    const pool = new ProcessPool(() => 1);
    const release = await pool.acquire();
    const p = pool.acquire(() => {
      throw new Error('boom');
    });
    release();
    const r = await p;
    expect(pool.snapshot().active).toBe(1);
    r();
  });
});
