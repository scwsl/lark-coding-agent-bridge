import { log } from '../core/logger';
import { JsonFile } from '../platform/json-file';

/** Longer than Feishu's last redelivery (6 h), and as far back as a catch-up looks. */
export const INTAKE_KEEP_MS = 24 * 60 * 60_000;
/**
 * Not known to be connected for this long: something may have been missed.
 * Shorter gaps are covered by Feishu's first redelivery (after 15 s).
 */
const GAP_MS = 45_000;
/** `connectedAt` alone is not worth a write more often than this. */
const PERSIST_EVERY_MS = 60_000;

interface IntakeFile {
  connectedAt?: number;
  gaps?: number[];
  taken?: Record<string, number>;
  /** Taken in, but the process that did has not said what became of them. */
  open?: Record<string, number>;
}

/**
 * What came in, and until when we were listening. On disk, so that the next
 * process — or the other machine of a pair — neither answers a message twice
 * nor misses one: a redelivered message is recognised, and a gap is read back
 * (catch-up.ts).
 */
export class IntakeLog {
  private readonly file: JsonFile;
  /** messageId → when, oldest first. */
  private readonly taken = new Map<string, number>();
  private readonly open = new Set<string>();
  private connectedAt: number | undefined;
  private gaps: number[] = [];
  private persistedAt = 0;

  constructor(path: string | undefined) {
    this.file = new JsonFile(path, {
      mode: 0o600,
      onLoadError: (err, movedTo) => log.warn('intake-log', 'load-failed', { err: String(err), ...(movedTo ? { movedTo } : {}) }),
      onPersistError: (err) => log.warn('intake-log', 'persist-failed', { err: String(err) }),
    });
  }

  async load(now: number = Date.now()): Promise<void> {
    const raw = (await this.file.load()) as IntakeFile | null | undefined;
    if (!raw || typeof raw !== 'object') return;
    if (typeof raw.connectedAt === 'number') this.connectedAt = Math.min(raw.connectedAt, now);
    if (Array.isArray(raw.gaps)) this.gaps = raw.gaps.filter((at) => typeof at === 'number');
    for (const [id, at] of Object.entries(raw.taken ?? {})) {
      if (typeof at === 'number' && now - at < INTAKE_KEEP_MS) this.taken.set(id, at);
    }
    // Lost between arriving and being queued: read back like a gap.
    const lost = Object.values(raw.open ?? {}).filter((at) => typeof at === 'number');
    if (lost.length > 0) this.gaps.push(Math.min(...lost));
  }

  has(messageId: string): boolean {
    return this.taken.has(messageId);
  }

  /** Records a message as taken in; false when it already was. To be followed by {@link settle}. */
  take(messageId: string, now: number = Date.now()): boolean {
    if (this.taken.has(messageId)) return false;
    this.taken.set(messageId, now);
    this.open.add(messageId);
    this.persist(now);
    return true;
  }

  /** It is queued (pending-store.ts), answered or turned down: not to be read back. */
  settle(messageId: string, now: number = Date.now()): void {
    if (!this.taken.has(messageId)) this.taken.set(messageId, now);
    else if (!this.open.has(messageId)) return;
    this.open.delete(messageId);
    this.persist(now);
  }

  /** Taken in at or after `since`, newest last. */
  recent(since: number): string[] {
    return [...this.taken].filter(([, at]) => at >= since).map(([id]) => id);
  }

  /** The event connection is up right now. */
  connected(now: number = Date.now()): void {
    const last = this.connectedAt;
    const gap = last !== undefined && now - last > GAP_MS;
    if (gap) this.gaps.push(last);
    this.connectedAt = now;
    if (gap || now - this.persistedAt >= PERSIST_EVERY_MS) this.persist(now);
  }

  /** Stopped listening on purpose: a quick restart is then no gap. */
  closing(now: number = Date.now()): void {
    if (this.connectedAt === undefined) return;
    this.connectedAt = now;
    this.persist(now);
  }

  /** When each gap not yet read back began. */
  openGaps(): readonly number[] {
    return this.gaps;
  }

  /** The oldest `count` gaps have been read back. */
  caughtUp(count: number, now: number = Date.now()): void {
    this.gaps = this.gaps.slice(count);
    this.persist(now);
  }

  flush(): Promise<void> {
    return this.file.flush();
  }

  private persist(now: number): void {
    this.persistedAt = now;
    for (const [id, at] of this.taken) {
      if (now - at < INTAKE_KEEP_MS) break;
      this.taken.delete(id);
      this.open.delete(id);
    }
    const [open, settled] = [new Map<string, number>(), new Map<string, number>()];
    for (const [id, at] of this.taken) (this.open.has(id) ? open : settled).set(id, at);
    const data: IntakeFile = {
      ...(this.connectedAt === undefined ? {} : { connectedAt: this.connectedAt }),
      ...(this.gaps.length > 0 ? { gaps: this.gaps } : {}),
      taken: Object.fromEntries(settled),
      ...(open.size > 0 ? { open: Object.fromEntries(open) } : {}),
    };
    this.file.write(JSON.stringify(data));
  }
}
