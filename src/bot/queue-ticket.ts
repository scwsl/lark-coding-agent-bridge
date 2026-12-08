import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { log } from '../core/logger';
import { JsonFile } from '../platform/json-file';
import { TICKET_VIEWPORT, ticketHtml, ticketMarkdown, ticketNumber, type TicketView } from './queue-ticket-html';

/**
 * 排队等候单: when a person's message really has to wait — behind a run still
 * going on in its conversation, or for a free slot once every concurrent run
 * is taken — answer it with a queue ticket (an image; text when no browser can
 * render it) instead of leaving it silent. Messages that start at once get
 * nothing: the ticket only shows up when there is an actual wait.
 *
 * The desk numbers every message the bridge takes in today (local date) and
 * keeps today's run durations for the estimate; both survive a restart.
 */

const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const RENDER_TIMEOUT_MS = 20_000;
/** Message → number memory; older entries are dropped first. */
const MAX_NUMBERED = 500;
/** Durations kept for today's average / median. */
const MAX_DURATIONS = 2000;
/** Estimate used before today's first run has finished. */
const DEFAULT_MEDIAN_MINUTES = 2;

interface DeskState {
  date: string;
  count: number;
  durationsMs: number[];
}

export interface WaitInfo {
  reason: 'scope' | 'pool';
  busy: number;
  cap: number;
  /** Waiters ahead in the slot queue (pool). */
  ahead?: number;
  /** How long the run it waits behind has been going (scope). */
  aheadElapsedMs?: number;
}

export type TicketRenderer = (html: string) => Promise<Buffer | undefined>;

export interface QueueTicketDeskOptions {
  /** State file; memory-only without one. */
  file?: string;
  now?: () => Date;
  render?: TicketRenderer;
}

const localDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function median(sorted: number[]): number {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class QueueTicketDesk {
  private state: DeskState;
  private readonly numbers = new Map<string, { no: number; at: Date }>();
  /** Messages a ticket went to already: one ticket per message. */
  private readonly issued = new Set<string>();
  private readonly file: JsonFile;
  private readonly now: () => Date;
  private readonly render: TicketRenderer;
  private loaded: Promise<void>;

  constructor(opts: QueueTicketDeskOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.render = opts.render ?? renderWithChrome;
    this.state = { date: localDate(this.now()), count: 0, durationsMs: [] };
    this.file = new JsonFile(opts.file, {
      onLoadError: (err, movedTo) => log.warn('queue-ticket', 'load-failed', { err: String(err), movedTo }),
      onPersistError: (err) => log.warn('queue-ticket', 'persist-failed', { err: String(err) }),
    });
    this.loaded = this.file.load().then((raw) => {
      const s = raw as Partial<DeskState> | undefined;
      if (s && s.date === this.state.date && typeof s.count === 'number') {
        // Numbers taken before the load finished stay ahead of the saved ones.
        this.state.count += s.count;
        this.state.durationsMs = [...(Array.isArray(s.durationsMs) ? s.durationsMs : []), ...this.state.durationsMs];
      }
    });
  }

  /** Resolves once the saved state has been read (tests). */
  ready(): Promise<void> {
    return this.loaded;
  }

  /** Resolves once every state write queued so far has landed (tests). */
  flush(): Promise<void> {
    return this.file.flush();
  }

  private rollover(): void {
    const today = localDate(this.now());
    if (today === this.state.date) return;
    this.state = { date: today, count: 0, durationsMs: [] };
  }

  private save(): void {
    this.file.write(JSON.stringify(this.state));
  }

  /** Give the message today's next number (once; later calls return the same one). */
  take(messageId: string): number {
    const known = this.numbers.get(messageId);
    if (known) return known.no;
    this.rollover();
    this.state.count += 1;
    this.numbers.set(messageId, { no: this.state.count, at: this.now() });
    while (this.numbers.size > MAX_NUMBERED) {
      const oldest = this.numbers.keys().next().value;
      if (oldest === undefined) break;
      this.numbers.delete(oldest);
      this.issued.delete(oldest);
    }
    this.save();
    return this.state.count;
  }

  /** A run for an IM batch finished after `durationMs`. */
  recordDone(durationMs: number): void {
    if (!(durationMs >= 0)) return;
    this.rollover();
    this.state.durationsMs.push(Math.round(durationMs));
    if (this.state.durationsMs.length > MAX_DURATIONS) this.state.durationsMs.shift();
    this.save();
  }

  stats(): { done: number; avgMinutes: number; medianMinutes: number } {
    this.rollover();
    const d = [...this.state.durationsMs].sort((a, b) => a - b);
    if (d.length === 0) return { done: 0, avgMinutes: 0, medianMinutes: 0 };
    const avg = d.reduce((s, x) => s + x, 0) / d.length;
    return { done: d.length, avgMinutes: avg / 60_000, medianMinutes: median(d) / 60_000 };
  }

  /** The ticket a waiting message would get. */
  view(messageId: string, wait: WaitInfo): TicketView {
    const no = this.take(messageId);
    const takenAt = this.numbers.get(messageId)?.at ?? this.now();
    const s = this.stats();
    const typical = s.done > 0 ? s.medianMinutes : DEFAULT_MEDIAN_MINUTES;
    const ahead = wait.ahead ?? 0;
    const etaMinutes =
      wait.reason === 'scope'
        ? typical - (wait.aheadElapsedMs ?? 0) / 60_000
        : (typical * (ahead + 1)) / Math.max(1, wait.cap);
    return {
      no,
      takenAt,
      busy: wait.busy,
      cap: wait.cap,
      reason: wait.reason,
      ahead,
      etaMinutes: Math.max(1, etaMinutes),
      doneToday: s.done,
      avgMinutes: s.avgMinutes,
      medianMinutes: s.medianMinutes,
    };
  }

  /**
   * Answer `msg` with a queue ticket — once per message. Resolves true when a
   * ticket (image or text) went out.
   */
  async issue(
    channel: Pick<LarkChannel, 'reply'>,
    msg: Pick<NormalizedMessage, 'chatId' | 'messageId' | 'threadId'>,
    wait: WaitInfo,
  ): Promise<boolean> {
    if (this.issued.has(msg.messageId)) return true;
    this.issued.add(msg.messageId);
    await this.loaded;
    const view = this.view(msg.messageId, wait);
    const fields = { msgId: msg.messageId, no: ticketNumber(view.no), reason: wait.reason, busy: wait.busy, ahead: view.ahead };
    const png = await this.render(ticketHtml(view)).catch((err: unknown) => {
      log.warn('queue-ticket', 'render-failed', { err: String(err) });
      return undefined;
    });
    try {
      if (png) await channel.reply(msg, { image: { source: png } });
      else await channel.reply(msg, { markdown: ticketMarkdown(view) });
      log.info('queue-ticket', 'issued', { ...fields, as: png ? 'image' : 'text' });
      return true;
    } catch (err) {
      log.warn('queue-ticket', 'send-failed', { ...fields, err: String(err) });
      this.issued.delete(msg.messageId);
      return false;
    }
  }
}

/** Ticket on by default; `preferences.queueTicket: false` turns it off. */
export function queueTicketEnabled(pref: boolean | undefined): boolean {
  return pref !== false;
}

/** Render the ticket page with headless Chrome; undefined when there is no Chrome. */
export async function renderWithChrome(html: string): Promise<Buffer | undefined> {
  const chrome = process.env.LARK_BRIDGE_CHROME || DEFAULT_CHROME;
  if (!existsSync(chrome)) return undefined;
  const dir = await mkdtemp(join(tmpdir(), 'queue-ticket-'));
  try {
    const page = join(dir, 'ticket.html');
    const out = join(dir, 'ticket.png');
    await writeFile(page, html, 'utf8');
    await new Promise<void>((resolve, reject) => {
      execFile(
        chrome,
        [
          '--headless=new',
          '--disable-gpu',
          '--hide-scrollbars',
          '--no-first-run',
          '--no-default-browser-check',
          `--user-data-dir=${join(dir, 'profile')}`,
          '--force-device-scale-factor=1',
          `--window-size=${TICKET_VIEWPORT.width},${TICKET_VIEWPORT.height}`,
          `--screenshot=${out}`,
          `file://${page}`,
        ],
        { timeout: RENDER_TIMEOUT_MS },
        (err) => (err ? reject(err) : resolve()),
      );
    });
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
