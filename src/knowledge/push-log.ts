import { appendFile, readFile, rename, stat } from 'node:fs/promises';

/**
 * One line per knowledge push (`kb-push.jsonl` in the profile directory):
 * which entries went into which conversation, from where (with the message,
 * mid-turn after a tool call, an explicit `kbq`), for the daily report to
 * measure whether pushed knowledge gets used. The tool hook also logs what
 * the agent did with the knowledge base on its own — a note read, a grep
 * over the notes, a skill opened — which is what that measure, the nightly
 * skill bindings and the synonym review are worked out from.
 */
export type PushSource = 'prompt' | 'hook' | 'kbq' | 'read' | 'grep' | 'skill';

export interface PushLogRecord {
  at: string;
  scope: string;
  source: PushSource;
  /** `<note>#<id>` of each entry pushed (empty for the agent's own reads, greps and skills). */
  keys: string[];
  /** The note names listed alongside (prompt pushes), or read (`read`). */
  notes?: string[];
  tool?: string;
  skill?: string;
  /** What was searched, clipped. */
  query?: string;
}

const MAX_BYTES = 20 * 1024 * 1024;

export class PushLog {
  private writing: Promise<void> = Promise.resolve();

  constructor(readonly path: string) {}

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

/** The records of a push log written since `sinceMs` (and its rotated `.1`), oldest first; unreadable lines are skipped. */
export async function readPushLog(path: string, sinceMs = 0): Promise<PushLogRecord[]> {
  const out: PushLogRecord[] = [];
  for (const file of [`${path}.1`, path]) {
    const text = await readFile(file, 'utf8').catch(() => '');
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      try {
        const record = JSON.parse(raw) as PushLogRecord;
        if (typeof record.scope !== 'string' || typeof record.source !== 'string' || !Array.isArray(record.keys)) continue;
        if (Date.parse(record.at) >= sinceMs) out.push(record);
      } catch {
        // a torn line
      }
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** One turn as the push log saw it: the push with the message, and what followed in that conversation until the next. */
export interface PushTurn {
  scope: string;
  at: string;
  prompt?: PushLogRecord;
  events: PushLogRecord[];
}

/**
 * The log cut into turns: a `prompt` record opens one in its conversation;
 * what comes after in the same conversation belongs to it. Records before a
 * conversation's first prompt (a cron turn, `kbq` run by hand) open a turn of
 * their own.
 */
export function pushTurns(records: readonly PushLogRecord[]): PushTurn[] {
  const open = new Map<string, PushTurn>();
  const out: PushTurn[] = [];
  for (const record of records) {
    let turn = open.get(record.scope);
    if (record.source === 'prompt' || !turn) {
      turn = { scope: record.scope, at: record.at, events: [], ...(record.source === 'prompt' ? { prompt: record } : {}) };
      open.set(record.scope, turn);
      out.push(turn);
      if (record.source === 'prompt') continue;
    }
    turn.events.push(record);
  }
  return out;
}
