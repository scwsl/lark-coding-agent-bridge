import { appendFile, rename, stat } from 'node:fs/promises';

/**
 * One line per knowledge push (`kb-push.jsonl` in the profile directory):
 * which entries went into which conversation, from where (with the message,
 * mid-turn after a tool call, an explicit `kbq`), for the daily report to
 * measure whether pushed knowledge gets used.
 */
export interface PushLogRecord {
  at: string;
  scope: string;
  source: 'prompt' | 'hook' | 'kbq';
  /** `<note>#<id>` of each entry pushed. */
  keys: string[];
  /** The note names listed alongside (prompt pushes). */
  notes?: string[];
  tool?: string;
  skill?: string;
  /** What was searched, clipped. */
  query?: string;
}

const MAX_BYTES = 20 * 1024 * 1024;

export class PushLog {
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  /** Append a record; never throws (a lost line costs a statistic, not a reply). */
  append(record: Omit<PushLogRecord, 'at'> & { at?: string }): void {
    const line = `${JSON.stringify({ at: record.at ?? new Date().toISOString(), ...record, ...(record.query ? { query: record.query.slice(0, 300) } : {}) })}\n`;
    this.writing = this.writing
      .then(async () => {
        const info = await stat(this.path).catch(() => undefined);
        if (info && info.size > MAX_BYTES) await rename(this.path, `${this.path}.1`).catch(() => undefined);
        await appendFile(this.path, line, { encoding: 'utf8', mode: 0o600 });
      })
      .catch(() => undefined);
  }

  /** Resolves once every line appended so far is written (tests). */
  flush(): Promise<void> {
    return this.writing;
  }
}
