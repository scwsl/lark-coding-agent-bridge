import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SWITCH_LINE_PROMPT, runWithAccountFailover } from '../../../src/agent/claude/account-failover.js';
import { ClaudeAccountPool, claudeAccountsPaths, readAccountsConfig } from '../../../src/agent/claude/accounts.js';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types.js';

// 2026-12-02 主人：Mia 的账户不接大任务、多 sub agent 的任务（maxTaskSize）。

const NOW = Date.UTC(2026, 11, 2, 6, 0);
const HOUR = 3_600_000;
const dirs: string[] = [];
const pools: ClaudeAccountPool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.flush()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function poolOf(accounts: Array<Record<string, unknown>>) {
  const dir = await mkdtemp(join(tmpdir(), 'lcb-maxsize-'));
  dirs.push(dir);
  const paths = claudeAccountsPaths(dir);
  await writeFile(paths.configFile, JSON.stringify({ lines: { five_hour: 98, seven_day: 90 }, accounts }));
  const pool = new ClaudeAccountPool({
    paths,
    now: () => NOW,
    readSecret: async (secretId) => `tok-${secretId.replace('claude-oauth-', '')}`,
  });
  await pool.refresh();
  pools.push(pool);
  return { pool, paths };
}

/** Mia first (the main account), only small runs; then `b`. */
const ROSTER = [
  { id: 'backup2', label: 'Mia', maxTaskSize: 'M' },
  { id: 'default' },
  { id: 'b', label: 'b' },
];

const fiveHour = (usedPercent: number): AgentEvent => ({
  type: 'rate_limit',
  blocked: false,
  at: NOW,
  windows: [{ kind: 'five_hour', usedPercent, resetsAt: NOW + HOUR }],
});

function fakeRun(events: AgentEvent[]): AgentRun {
  return {
    runId: 'r',
    pid: 1,
    events: (async function* () {
      yield* events;
    })(),
    stop: async () => {},
    waitForExit: async () => true,
  };
}

async function collect(run: AgentRun): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const evt of run.events) out.push(evt);
  return out;
}

const OPTS: AgentRunOptions = { runId: 'r', prompt: 'hello', cwd: '/tmp', sessionId: 's0' };

describe('an account that only takes small runs (maxTaskSize)', () => {
  it('reads the cap and drops anything that is not a size', async () => {
    const { paths } = await poolOf([...ROSTER, { id: 'c', maxTaskSize: 'huge' }]);
    const config = readAccountsConfig(paths);
    expect(config.accounts.find((a) => a.id === 'backup2')?.maxTaskSize).toBe('M');
    expect(config.accounts.find((a) => a.id === 'c')?.maxTaskSize).toBeUndefined();
  });

  it('keeps small runs on it and starts big ones elsewhere', async () => {
    const { pool } = await poolOf(ROSTER);
    expect(pool.pickFor('S').account?.id).toBe('backup2');
    expect(pool.pickFor('M').account?.id).toBe('backup2');
    expect(pool.pickFor('L').account?.id).not.toBe('backup2');
    expect(pool.pickFor('XL').account?.id).not.toBe('backup2');
    expect(pool.tooBigFor('L')).toEqual(new Set(['backup2']));
    expect(pool.takesSize('backup2', 'M')).toBe(true);
    expect(pool.takesSize('backup2', 'L')).toBe(false);
  });

  it('still takes a big run when no other account can', async () => {
    const { pool } = await poolOf(ROSTER);
    pool.observe('default', { type: 'rate_limit', blocked: true, at: NOW, resetsAt: NOW + HOUR });
    pool.observe('b', { type: 'rate_limit', blocked: true, at: NOW, resetsAt: NOW + HOUR });
    expect(pool.pickFor('L').account?.id).toBe('backup2');
  });

  it('a run that grows big on it (a subagent) moves at the next quiet point', async () => {
    const { pool } = await poolOf(ROSTER);
    const calls: Array<{ id: string; opts: AgentRunOptions }> = [];
    const run = runWithAccountFailover(OPTS, {
      pool,
      spawn: (opts, account) => {
        calls.push({ id: account.id, opts });
        if (calls.length === 1) {
          return fakeRun([
            { type: 'system', sessionId: 's1' },
            fiveHour(10),
            { type: 'tool_use', id: 't1', name: 'Agent', input: {} },
            { type: 'tool_result', id: 't1', output: 'ok', isError: false },
            { type: 'text', delta: 'never reached' },
            { type: 'done', sessionId: 's1', terminationReason: 'normal' },
          ]);
        }
        return fakeRun([
          { type: 'system', sessionId: 's1' },
          { type: 'text', delta: 'done there' },
          { type: 'done', sessionId: 's1', terminationReason: 'normal' },
        ]);
      },
      labelOf: async (account) => account.label ?? account.id,
    });
    const events = await collect(run);
    expect(calls.map((c) => c.id)[0]).toBe('backup2');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.id).not.toBe('backup2');
    expect(calls[1]!.opts).toMatchObject({ sessionId: 's1', prompt: SWITCH_LINE_PROMPT });
    expect(events.some((e) => e.type === 'text' && e.delta === 'never reached')).toBe(false);
    expect(events.some((e) => e.type === 'account' && e.reason?.includes('只接小任务'))).toBe(true);
  });

  it('a small run on it stays put', async () => {
    const { pool } = await poolOf(ROSTER);
    const spawned: string[] = [];
    const run = runWithAccountFailover(OPTS, {
      pool,
      spawn: (_opts, account) => {
        spawned.push(account.id);
        return fakeRun([
          { type: 'system', sessionId: 's1' },
          fiveHour(10),
          { type: 'tool_use', id: 't1', name: 'Bash', input: {} },
          { type: 'tool_result', id: 't1', output: 'ok', isError: false },
          { type: 'done', sessionId: 's1', terminationReason: 'normal' },
        ]);
      },
      labelOf: async () => 'x',
    });
    await collect(run);
    expect(spawned).toEqual(['backup2']);
  });
});

// W49 周自查：00b7dcb、8f98803 交叉留下的两处漏判。
/** {@link fiveHour}, typed as the rate-limit event `pool.observe` takes. */
const usage = (usedPercent: number) => fiveHour(usedPercent) as Extract<AgentEvent, { type: 'rate_limit' }>;

describe('maxTaskSize on the other ways a run picks an account', () => {
  it('a capped run (课堂精练) starts on a small-runs account under the cap rather than one past it', async () => {
    const { pool } = await poolOf(ROSTER);
    pool.observe('default', usage(90));
    pool.observe('b', usage(90));
    pool.observe('backup2', usage(10));
    const spawned: string[] = [];
    const run = runWithAccountFailover(
      { ...OPTS, accountLineCap: { five_hour: 80 } },
      {
        pool,
        spawn: (_opts, account) => {
          spawned.push(account.id);
          return fakeRun([{ type: 'system', sessionId: 's1' }, { type: 'done', sessionId: 's1', terminationReason: 'normal' }]);
        },
        labelOf: async () => 'x',
      },
    );
    await collect(run);
    expect(spawned[0]).toBe('backup2');
  });

  it('a capped run still prefers an account that takes big runs when one is under the cap', async () => {
    const { pool } = await poolOf(ROSTER);
    pool.observe('default', usage(20));
    pool.observe('backup2', usage(10));
    const spawned: string[] = [];
    const run = runWithAccountFailover(
      { ...OPTS, accountLineCap: { five_hour: 80 } },
      {
        pool,
        spawn: (_opts, account) => {
          spawned.push(account.id);
          return fakeRun([{ type: 'system', sessionId: 's1' }, { type: 'done', sessionId: 's1', terminationReason: 'normal' }]);
        },
        labelOf: async () => 'x',
      },
    );
    await collect(run);
    expect(spawned[0]).not.toBe('backup2');
  });

  it('a big run kept alive does not follow the main account onto one that only takes small runs', async () => {
    const { pool } = await poolOf([{ id: 'default' }, { id: 'backup2', label: 'Mia', maxTaskSize: 'M' }, { id: 'b' }]);
    const calls: string[] = [];
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = runWithAccountFailover(
      { ...OPTS, sizeHint: { size: 'L', why: ['test'] } },
      {
        pool,
        spawn: (_opts, account) => {
          calls.push(account.id);
          return {
            ...fakeRun([]),
            events: (async function* () {
              yield { type: 'system', sessionId: 's1' } as AgentEvent;
              yield { type: 'background', count: 1 } as AgentEvent;
              yield { type: 'done', sessionId: 's1', terminationReason: 'normal' } as AgentEvent;
              await gate;
              yield { type: 'done', terminationReason: 'interrupted' } as AgentEvent;
            })(),
            stop: async () => release(),
            send: (prompt: string) => {
              sent.push(prompt);
              release();
              return true;
            },
          };
        },
        labelOf: async (account) => account.label ?? account.id,
      },
    );
    const it = run.events[Symbol.asyncIterator]();
    const seen: AgentEvent[] = [];
    while (seen.at(-1)?.type !== 'done') seen.push((await it.next()).value as AgentEvent);
    expect(calls).toEqual(['default']);
    pool.promote('backup2');
    expect(run.send?.('new message')).toBe(true);
    for (let r = await it.next(); !r.done; r = await it.next()) seen.push(r.value);
    expect(calls).toEqual(['default']);
    expect(sent).toEqual(['new message']);
  });
});
