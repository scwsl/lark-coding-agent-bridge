import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PushLog, pushTurns, readPushLog, type PushLogRecord } from '../../../src/knowledge/push-log.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const rec = (at: string, scope: string, source: PushLogRecord['source'], extra: Partial<PushLogRecord> = {}): PushLogRecord => ({
  at,
  scope,
  source,
  keys: [],
  ...extra,
});

describe('push log', () => {
  it('reads back what was appended and the rotated file, oldest first, skipping torn lines and old records', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'push-log-'));
    dirs.push(dir);
    const path = join(dir, 'kb-push.jsonl');
    await writeFile(`${path}.1`, `${JSON.stringify(rec('2026-12-01T00:00:00Z', 'a', 'prompt'))}\n{"torn`);
    const log = new PushLog(path);
    log.append({ at: '2026-12-09T01:00:00Z', scope: 'a', source: 'read', keys: [], notes: ['global/x--y'] });
    log.append({ at: '2026-12-08T01:00:00Z', scope: 'b', source: 'kbq', keys: ['global/x--y#aaaaaa'], query: 'q' });
    await log.flush();
    expect((await readPushLog(path)).map((r) => r.at)).toEqual(['2026-12-01T00:00:00Z', '2026-12-08T01:00:00Z', '2026-12-09T01:00:00Z']);
    expect((await readPushLog(path, Date.parse('2026-12-05T00:00:00Z'))).map((r) => r.scope)).toEqual(['b', 'a']);
    expect(await readPushLog(join(dir, 'missing.jsonl'))).toEqual([]);
  });

  it('cuts the log into turns per conversation', () => {
    const turns = pushTurns([
      rec('1', 'a', 'prompt', { query: 'q1' }),
      rec('2', 'b', 'skill', { skill: 's' }),
      rec('3', 'a', 'read', { notes: ['global/x--y'] }),
      rec('4', 'a', 'prompt', { query: 'q2' }),
      rec('5', 'a', 'grep', { query: 'g' }),
    ]);
    expect(turns.map((turn) => [turn.scope, turn.prompt?.query, turn.events.map((event) => event.source)])).toEqual([
      ['a', 'q1', ['read']],
      ['b', undefined, ['skill']],
      ['a', 'q2', ['grep']],
    ]);
  });
});
