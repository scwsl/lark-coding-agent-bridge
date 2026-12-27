import { randomUUID } from 'node:crypto';
import { currentTerm, type Board, type TermRecord } from './board';
import type { HaMemory } from './controller';

/**
 * Before the pair is started for the first time: gives this machine the first
 * term. Without it there would be nobody the first start could take over
 * from, and it would have to wait for silence.
 *
 * @returns the latest row if there are any already; nothing is changed then.
 */
export async function takeFirstTerm(board: Board, memory: HaMemory, machine: string, now = Date.now()): Promise<TermRecord | undefined> {
  const before = currentTerm(await board.read());
  if (before) return before;
  const [epoch, nonce] = [1, randomUUID()];
  // On disk before the request goes out (lease.ts, rule 5).
  memory.claim = { epoch, nonce };
  memory.save();
  await board.create({ epoch, holder: machine, status: 'on', startedAt: now, beat: now, nonce, reason: 'setup', summary: '' });
  const row = currentTerm(await board.read());
  if (row?.nonce !== nonce) throw new Error('起始记录没有写成（可能以前写过又被删了）。直接启动也可以，首次上岗要多等几分钟。');
  memory.term = { epoch, recordId: row.recordId };
  memory.save();
  return undefined;
}
