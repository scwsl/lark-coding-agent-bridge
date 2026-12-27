import { createHash } from 'node:crypto';

/**
 * 值班表: the record of who is on duty, kept where both machines can read it
 * without reaching each other — a Feishu Base table. One row per term; only
 * the machine that holds a term writes to its row.
 */
export type TermStatus =
  /** The holder is (or was, if it fell silent) on duty. */
  | 'on'
  /** The holder stopped and flushed its state: the other machine may take over at once. */
  | 'released';

export interface TermRecord {
  recordId: string;
  epoch: number;
  holder: string;
  status: TermStatus;
  startedAt: number;
  /**
   * The holder's last renewal through the board: its wall clock, but always
   * going up. Only compared for change (a sign of life), never with a clock.
   */
  beat: number;
  /** Identifies the attempt that created the row. */
  nonce: string;
  reason: string;
  /** What the other machine needs to know if its copy of the state is behind (JSON, see summary.ts). */
  summary: string;
  createdAt: number;
}

export type NewTerm = Omit<TermRecord, 'recordId' | 'createdAt'>;
export type TermPatch = Partial<Pick<TermRecord, 'status' | 'beat' | 'reason' | 'summary'>>;

export interface Board {
  /** The latest rows. Rejects when the table could not be read. */
  read(): Promise<TermRecord[]>;
  /**
   * Creates the row of a new term. Feishu accepts one creation per term; for
   * every later attempt this resolves to `taken`. A rejection means the
   * outcome is unknown: read back.
   */
  create(term: NewTerm): Promise<'created' | 'taken'>;
  /** Changes one's own row. Rejects with {@link TermRowGoneError} if there is none. */
  update(recordId: string, patch: TermPatch): Promise<void>;
}

/**
 * The current term: the highest epoch. Should two rows ever carry the same
 * one (the creation guard only remembers for so long), the older row has it.
 */
export function currentTerm(records: readonly TermRecord[]): TermRecord | undefined {
  let top: TermRecord | undefined;
  for (const record of records) {
    if (!top || record.epoch > top.epoch) top = record;
    else if (record.epoch === top.epoch && isOlder(record, top)) top = record;
  }
  return top;
}

function isOlder(a: TermRecord, b: TermRecord): boolean {
  return a.createdAt !== b.createdAt ? a.createdAt < b.createdAt : a.recordId < b.recordId;
}

/** Whether two looks at the board show the same term in the same state. */
export function sameTerm(a: TermRecord | undefined, b: TermRecord | undefined): boolean {
  return a?.recordId === b?.recordId && a?.status === b?.status;
}

/** Thrown by {@link Board.update} when the row does not exist any more (deleted by hand). */
export class TermRowGoneError extends Error {
  constructor(recordId: string) {
    super(`term record ${recordId} is gone`);
    this.name = 'TermRowGoneError';
  }
}

/** The idempotency token of a term: the same for every machine, so the second creation is refused. */
export function termToken(boardId: string, epoch: number): string {
  const hex = createHash('sha256').update(`occam-duty:${boardId}:${epoch}`).digest('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
