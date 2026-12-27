import { randomUUID } from 'node:crypto';
import { currentTerm, type Board, type TermRecord } from './board';
import type { HaMemory } from './controller';

/**
 * Before the pair is switched on: gives this machine the next term, as if it
 * had been on duty all along. Its start then waits for nobody — not for
 * silence, and not for the changes of a machine that is not up yet.
 *
 * @returns the latest term if it was not given back; nothing is changed then.
 */
export async function takeFirstTerm(board: Board, memory: HaMemory, machine: string, now = Date.now()): Promise<TermRecord | undefined> {
  const before = currentTerm(await board.read());
  if (before?.status === 'on') return before;
  const [epoch, nonce] = [(before?.epoch ?? 0) + 1, randomUUID()];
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
