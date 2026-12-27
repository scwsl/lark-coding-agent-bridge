import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({ spawnProcess: vi.fn() }));
vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import { runWithAccountFailover } from '../../../src/agent/claude/account-failover';
import { ClaudeAccountPool, claudeAccountsPaths } from '../../../src/agent/claude/accounts';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter';
import type { Placed, RemotePlace, RemoteSpawn } from '../../../src/agent/claude/elsewhere';
import type { AgentEvent, AgentRunOptions } from '../../../src/agent/types';
import { initialState, reduce } from '../../../src/card/run-state';
import { ScriptedRun } from '../../helpers/scripted-run';

const dirs: string[] = [];
const pools: ClaudeAccountPool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.flush()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
beforeEach(() => spawnMock.spawnProcess.mockReset());

/** `default` (the CLI's own login on this machine only), then two accounts both machines have. */
async function pool(): Promise<ClaudeAccountPool> {
  const dir = await mkdtemp(join(tmpdir(), 'lcb-elsewhere-'));
  dirs.push(dir);
  const paths = claudeAccountsPaths(dir);
  await writeFile(paths.configFile, JSON.stringify({ accounts: [{ id: 'default', label: '自己' }, { id: 'b', label: '乙' }, { id: 'c', label: '丙' }] }));
  const made = new ClaudeAccountPool({ paths, readSecret: async (id) => `tok-${id}` });
  await made.refresh();
  pools.push(made);
  return made;
}

const OPTS: AgentRunOptions = { runId: 'r', prompt: '问题', cwd: '/tmp', sessionId: 's1' };
const done: AgentEvent = { type: 'done', sessionId: 's1', terminationReason: 'normal' };
const blocked: AgentEvent = { type: 'rate_limit', blocked: true, limitType: 'five_hour', resetsAt: Date.now() + 3_600_000, at: Date.now() };

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe('a run on the other machine', () => {
  it('never gets an account that is not there, neither at first nor later, and leaves the main one what it is', async () => {
    const accounts = await pool();
    const used: string[] = [];
    const run = runWithAccountFailover(OPTS, {
      pool: accounts,
      without: () => new Set(['default']),
      spawn: (opts, account) => {
        used.push(account.id);
        const process = new ScriptedRun(opts, account.id);
        if (used.length > 1) return process;
        process.say(blocked, done).exit();
        return process;
      },
      labelOf: async (account) => account.label,
      exitWaitMs: 5,
    });
    void collect(run.events);
    await vi.waitFor(() => expect(used).toEqual(['b', 'c']));
    expect(accounts.accounts()[0]!.id).toBe('default');
    await run.stop();
  });

  it('says on the card where it runs when there is something to say', async () => {
    const accounts = await pool();
    const run = runWithAccountFailover(OPTS, {
      pool: accounts,
      note: '从机没有就绪，在主机处理',
      spawn: (opts) => {
        const scripted = new ScriptedRun(opts).say(done);
        scripted.exit();
        return scripted;
      },
      labelOf: async (account) => account.label,
    });
    const events = await collect(run.events);
    expect(events).toEqual([{ type: 'account', label: '自己', note: '从机没有就绪，在主机处理' }, done]);
    const shown = events.reduce(reduce, initialState);
    expect(JSON.stringify(shown.blocks)).toContain('🔄 **从机没有就绪，在主机处理**');
    expect(shown.sponsor).toBe('自己');
  });
});

describe('ClaudeAdapter with a second machine', () => {
  function fakeChild(): EventEmitter & { stdin: PassThrough } {
    return Object.assign(new EventEmitter(), {
      pid: 4242,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: 0,
      signalCode: null,
      kill: vi.fn(),
    });
  }

  async function adapterWith(placed: (opts: AgentRunOptions) => Placed) {
    const adapter = new ClaudeAdapter({ accounts: await pool(), probeQuota: false });
    adapter.setBotIdentity({ openId: 'ou_bot', name: 'Bridge' });
    adapter.setElsewhere({ place: async (opts) => placed(opts) });
    return adapter;
  }

  it('starts the process over there, with who the bot is and a way back', async () => {
    const spawned: Array<{ opts: AgentRunOptions; on: RemoteSpawn }> = [];
    const there: RemotePlace = {
      without: () => new Set(['default']),
      suffix: () => ' · 从机',
      spawn: (opts, on) => {
        spawned.push({ opts, on });
        return new ScriptedRun(opts).say(done);
      },
    };
    const adapter = await adapterWith(() => ({ there, prompt: '换了机器：问题' }));
    const opts = { ...OPTS };
    await adapter.prepareRun(opts);
    const events = adapter.run(opts).events[Symbol.asyncIterator]();
    expect((await events.next()).value).toEqual({ type: 'account', label: '乙 · 从机' });
    expect(spawned[0]!.opts.prompt).toBe('换了机器：问题');
    expect(spawned[0]!.on.account.id).toBe('b');
    expect(spawned[0]!.on.identity).toMatchObject({ openId: 'ou_bot' });
    expect(spawnMock.spawnProcess).not.toHaveBeenCalled();

    spawnMock.spawnProcess.mockReturnValue(fakeChild());
    spawned[0]!.on.local({ ...opts, prompt: '接着做' });
    expect(spawnMock.spawnProcess.mock.calls[0]![2].env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-claude-oauth-b');
  });

  it('runs here what stays here, and whatever was never asked about', async () => {
    const adapter = await adapterWith(() => ({}));
    spawnMock.spawnProcess.mockImplementation(() => fakeChild());
    const opts = { ...OPTS };
    await adapter.prepareRun(opts);
    adapter.run(opts);
    adapter.run({ ...OPTS });
    expect(spawnMock.spawnProcess).toHaveBeenCalledTimes(2);
  });

  it('runs one process on exactly the account the other machine chose, or says that it has none such', async () => {
    const adapter = new ClaudeAdapter({ accounts: await pool(), probeQuota: false });
    spawnMock.spawnProcess.mockImplementation(() => fakeChild());
    await adapter.spawnOn(OPTS, 'c', { openId: 'ou_bot', machineNote: '你在从机上' });
    const [, args, { env }] = spawnMock.spawnProcess.mock.calls[0]! as [string, string[], { env: Record<string, string> }];
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-claude-oauth-c');
    expect(args).toContain('--resume');
    await expect(adapter.spawnOn(OPTS, 'x', undefined)).rejects.toThrow('no such Claude account here: x');
  });
});
