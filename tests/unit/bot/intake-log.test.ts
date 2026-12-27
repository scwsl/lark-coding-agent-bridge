import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { INTAKE_KEEP_MS, IntakeLog } from '../../../src/bot/intake-log';
import { createTmpProfile } from '../../helpers/tmp-profile';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const T0 = 1_800_000_000_000;

async function file(): Promise<string> {
  const tmp = await createTmpProfile('intake-log-');
  cleanups.push(tmp.cleanup);
  return join(tmp.profile, 'intake.json');
}

async function reopened(path: string, now: number): Promise<IntakeLog> {
  const log = new IntakeLog(path);
  await log.load(now);
  return log;
}

describe('IntakeLog', () => {
  it('takes a message once, also across a restart', async () => {
    const path = await file();
    const log = await reopened(path, T0);
    expect(log.take('om_1', T0)).toBe(true);
    expect(log.take('om_1', T0 + 1)).toBe(false);
    log.settle('om_1', T0 + 2);
    await log.flush();

    const next = await reopened(path, T0 + 1000);
    expect(next.has('om_1')).toBe(true);
    expect(next.openGaps()).toEqual([]);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ taken: { om_1: T0 } });
  });

  it('has a message read back that was lost between arriving and being queued', async () => {
    const path = await file();
    const log = await reopened(path, T0);
    log.take('om_done', T0);
    log.settle('om_done', T0 + 5);
    log.take('om_lost', T0 + 10);
    await log.flush();

    const next = await reopened(path, T0 + 1000);
    expect(next.has('om_done')).toBe(true);
    expect(next.has('om_lost')).toBe(false);
    expect(next.openGaps()).toEqual([T0 + 10]);
  });

  it('notices a gap, and keeps it until it has been read back', async () => {
    const path = await file();
    const log = await reopened(path, T0);
    log.connected(T0);
    log.connected(T0 + 15_000);
    log.connected(T0 + 30_000);
    expect(log.openGaps()).toEqual([]);
    log.connected(T0 + 300_000);
    log.connected(T0 + 315_000);
    expect(log.openGaps()).toEqual([T0 + 30_000]);
    await log.flush();

    // Restarted before the catch-up was through, and gone again for a while.
    const next = await reopened(path, T0 + 400_000);
    next.connected(T0 + 400_000);
    expect(next.openGaps()).toEqual([T0 + 30_000, T0 + 300_000]);
    next.caughtUp(1, T0 + 400_000);
    expect(next.openGaps()).toEqual([T0 + 300_000]);
  });

  it('sees no gap in a quick restart that was announced, but does in a long stop', async () => {
    const path = await file();
    const log = await reopened(path, T0);
    log.connected(T0);
    log.connected(T0 + 50_000 - 15_000);
    log.closing(T0 + 50_000);
    await log.flush();

    const soon = await reopened(path, T0 + 60_000);
    soon.connected(T0 + 60_000);
    expect(soon.openGaps()).toEqual([]);

    const late = await reopened(path, T0 + 600_000);
    late.connected(T0 + 600_000);
    expect(late.openGaps()).toEqual([T0 + 50_000]);
  });

  it('is not misled by a first start or by a clock that was set back', async () => {
    const path = await file();
    const first = await reopened(path, T0);
    first.connected(T0);
    expect(first.openGaps()).toEqual([]);
    await first.flush();
    const earlier = await reopened(path, T0 - 3_600_000);
    earlier.connected(T0 - 3_600_000);
    earlier.connected(T0 - 3_600_000 + 120_000);
    expect(earlier.openGaps()).toEqual([T0 - 3_600_000]);
  });

  it('forgets after a day, and lists what came in recently', async () => {
    const path = await file();
    const log = await reopened(path, T0);
    log.take('om_old', T0);
    log.settle('om_old', T0);
    log.take('om_new', T0 + INTAKE_KEEP_MS);
    log.settle('om_new', T0 + INTAKE_KEEP_MS);
    expect(log.has('om_old')).toBe(false);
    expect(log.recent(T0 + 1)).toEqual(['om_new']);
  });

  it('works without a file', async () => {
    const log = await reopened(undefined as unknown as string, T0);
    expect(log.take('om_1', T0)).toBe(true);
    expect(log.take('om_1', T0)).toBe(false);
  });
});
