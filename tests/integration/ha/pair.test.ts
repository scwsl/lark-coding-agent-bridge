import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAppPaths } from '../../../src/config/app-paths';
import type { ProfileConfig } from '../../../src/config/profile-schema';
import type { AppConfig } from '../../../src/config/schema';
import { parseHaConfig } from '../../../src/ha/config';
import { BaseBoard, FeishuApi } from '../../../src/ha/feishu';
import { takeFirstTerm } from '../../../src/ha/first-term';
import { loadHaMemory } from '../../../src/ha/memory';
import { haStatePath } from '../../../src/ha/pair';
import { runPair, type PairHost, type PairStage } from '../../../src/ha/run';
import { installDuty, type StopMode } from '../../../src/runtime/duty';
import { FakeFeishu } from '../../helpers/fake-feishu';

/**
 * Both halves the way `run` starts them, each in its own home directory. Only
 * three things stand in for the real ones: Feishu, the bot itself, and `ssh`,
 * which here connects the two homes, and nothing while the file `down` exists.
 */
const SSH = `#!/usr/bin/env node
const { existsSync } = require('node:fs');
const { connect, createServer } = require('node:net');
const { pipeline } = require('node:stream');
const end = () => {
  if (!existsSync(process.env.FAKE_SSH_DOWN)) return;
  console.error('unreachable');
  process.exit(255);
};
end();
setInterval(end, 50);
const [here, there] = process.argv[process.argv.indexOf('-L') + 1].split(':');
createServer((socket) => {
  const other = connect(there.replace('/A/', '/B/'));
  pipeline(socket, other, () => {});
  pipeline(other, socket, () => {});
}).listen(here);
`;

/** About a fiftieth of the real times. */
const PACE: PairStage['pace'] = {
  tickMs: 20,
  timings: { leaseMs: 1_800, takeoverMs: 3_000 },
  intervals: {
    beatMs: 200, boardMs: 500, boardIdleMs: 3_000, retryMs: 100, watchIdleMs: 3_000, watchMs: 300, directLostMs: 800,
    stableMs: [500], drainMs: 2_000, drainMaxMs: 4_000, handoverAbandonedMs: 1_800, unfitMs: 1_000,
  },
  sync: { stateMs: 100, filesMs: 200, retryMs: 200, markMs: 300 },
};
const PROFILE = '.lark-channel/profiles/claude';

let root: string;
let feishu: FakeFeishu;
let down: string;
const running = new Set<{ stop(): Promise<void> }>();
/** Who has the bot running. Never both. */
const serving = new Set<string>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ha-'));
  feishu = new FakeFeishu();
  down = join(root, 'down');
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/ssh'), SSH);
  chmodSync(join(root, 'bin/ssh'), 0o755);
  vi.stubEnv('PATH', `${join(root, 'bin')}:${process.env.PATH}`);
  vi.stubEnv('FAKE_SSH_DOWN', down);
});
afterEach(async () => {
  await Promise.all([...running].map((half) => half.stop()));
  running.clear();
  serving.clear();
  installDuty(undefined);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const put = (path: string, value: unknown) => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
};
const get = (path: string): string | undefined => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined);
const eventually = (check: () => unknown, timeout = 15_000) => vi.waitFor(() => expect(check()).toBeTruthy(), { timeout, interval: 20 });
const api = () => new FeishuApi({ tenant: 'feishu', appId: 'a', secret: async () => 's', fetch: feishu.fetch });
const board = () => new BaseBoard(api(), { app: 'a', table: 't' });

class Bot implements PairHost {
  readonly log: string[] = [];
  active = 0;
  onStop = () => {};
  constructor(private readonly machine: string) {}
  async startProfile() {
    this.log.push('start');
    serving.add(this.machine);
    expect([...serving]).toEqual([this.machine]);
  }
  async shutdown(mode: StopMode = 'shutdown') {
    this.log.push(`stop ${mode}`);
    serving.delete(this.machine);
    this.onStop();
  }
  activity() {
    return { active: this.active, waiting: 0 };
  }
  channelFor() {
    return serving.has(this.machine) ? { getConnectionStatus: () => ({ state: 'connected' }) } : undefined;
  }
}

async function start(machine: 'main' | 'm4') {
  const primary = machine === 'main';
  const home = join(root, primary ? 'A' : 'B');
  const appPaths = resolveAppPaths({ rootDir: join(home, '.lark-channel') });
  mkdirSync(appPaths.profileDir, { recursive: true });
  const config = parseHaConfig({
    enabled: true, machine, role: primary ? 'primary' : 'standby', labels: { main: '主机', m4: '从机' }, board: { app: 'a', table: 't' }, witness: 'om_1',
    ...(primary ? { peer: { ssh: 'user@standby', identity: '/none' } } : {}),
  })!;
  const bot = new Bot(machine);
  const said: string[] = [];
  const half = await runPair(
    config,
    bot,
    { cfg: { accounts: { app: { tenant: 'feishu', id: 'a' } } } as AppConfig, profileConfig: { agentKind: 'codex' } as ProfileConfig, appPaths, version: '1' },
    { api: api(), home, say: (text) => said.push(text), pace: PACE },
  );
  running.add(half);
  const { controller } = half.pair;
  return {
    bot,
    said,
    controller,
    /** Gone without a word, as far as the other machine can tell. */
    async stop() {
      running.delete(half);
      await half.stop();
    },
  };
}
const init = () => takeFirstTerm(board(), loadHaMemory(haStatePath(join(root, 'A/.lark-channel')), () => {}), 'main');

describe('two machines, one bot', () => {
  it('switched on for the first time: the primary serves at once, without a standby to be seen and whatever is left on the board from setting up', async () => {
    writeFileSync(down, '');
    mkdirSync(join(root, 'A/.lark-channel'), { recursive: true });
    await board().create({ epoch: 1, holder: 'setup', status: 'released', startedAt: 1, beat: 1, nonce: 'x', reason: 'setup', summary: '' });
    await init();
    const main = await start('main');
    await eventually(() => serving.has('main'), 2_000);
    expect(main.said).toEqual([]);
  });

  it('goes over to the standby and back, along with what was changed meanwhile', async () => {
    mkdirSync(join(root, 'A/.lark-channel'), { recursive: true });
    put('A/.lark-channel/ha-sync.json', { trees: [{ name: 'notes', path: 'notes' }] });
    put('A/notes/a.md', 'written on the primary');
    put(`A/${PROFILE}/runs.json`, { r1: { scope: 'oc_1', originMessageId: 'om_1', startedAt: 1 } });
    await init();
    let main = await start('main');
    await eventually(() => serving.has('main'), 2_000);

    const m4 = await start('m4');
    await eventually(() => m4.controller.status().fit && main.controller.peerTrouble() === undefined);
    expect(get('B/notes/a.md')).toBe('written on the primary');
    expect(m4.bot.log).toEqual([]);

    await main.stop();
    await eventually(() => serving.has('m4'));
    expect(main.bot.log).toEqual(['start', 'stop shutdown']);
    expect(JSON.parse(get(`B/${PROFILE}/runs.json`)!)).toHaveProperty('r1');
    expect(m4.said).toEqual([expect.stringMatching(/^主机联系不上.*已由从机接班。正在接着处理：没做完的任务 1 个/)]);
    put(`B/${PROFILE}/runs.json`, {});
    put('B/notes/a.md', 'changed on the standby');
    put('B/notes/b.md', 'new on the standby');

    main = await start('main');
    m4.bot.active = 1;
    await eventually(() => m4.controller.phase === 'handing-over');
    expect(serving.has('m4')).toBe(true);
    m4.bot.active = 0;
    await eventually(() => serving.has('main'));
    expect(m4.bot.log).toEqual(['start', 'stop handover']);
    expect(get('A/notes/a.md')).toBe('changed on the standby');
    expect(get('A/notes/b.md')).toBe('new on the standby');
    expect(get(`A/${PROFILE}/runs.json`)).toBe('{}');
    expect(main.said).toEqual([expect.stringMatching(/^主机已恢复并接回值班。从机代班约 1 分钟（/)]);
  }, 60_000);

  it('the standby has let go, but what it did cannot be fetched: it goes on itself until it can', async () => {
    mkdirSync(join(root, 'A/.lark-channel'), { recursive: true });
    await init();
    let main = await start('main');
    const m4 = await start('m4');
    await eventually(() => serving.has('main') && main.controller.peerTrouble() === undefined);
    await main.stop();
    await eventually(() => serving.has('m4'));
    put(`B/${PROFILE}/sessions.json`, { from: 'm4' });
    m4.bot.onStop = () => writeFileSync(down, '');
    main = await start('main');
    await eventually(() => m4.bot.log.includes('stop handover'));
    m4.bot.onStop = () => {};
    await eventually(() => serving.has('m4'));
    expect(main.bot.log).toEqual([]);
    rmSync(down);
    await eventually(() => serving.has('main'), 30_000);
    expect(JSON.parse(get(`A/${PROFILE}/sessions.json`)!)).toEqual({ from: 'm4' });
  }, 90_000);

  it('by hand, and stays there until asked back', async () => {
    mkdirSync(join(root, 'A/.lark-channel'), { recursive: true });
    await init();
    const [main, m4] = [await start('main'), await start('m4')];
    await eventually(() => serving.has('main') && main.controller.peerTrouble() === undefined);
    expect(main.controller.requestSwitch('manual')).toMatchObject({ ok: true });
    await eventually(() => serving.has('m4'));
    expect(m4.said).toEqual([expect.stringMatching(/^主机已把值班交给从机（手动切换）/)]);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect([...serving]).toEqual(['m4']);
    expect(main.controller.requestSwitch('manual')).toMatchObject({ ok: true });
    await eventually(() => serving.has('main'));
  }, 60_000);

  it('cut off from each other but both online: whoever is on duty stays on duty', async () => {
    mkdirSync(join(root, 'A/.lark-channel'), { recursive: true });
    await init();
    const [main, m4] = [await start('main'), await start('m4')];
    await eventually(() => serving.has('main') && main.controller.peerTrouble() === undefined);
    writeFileSync(down, '');
    await eventually(() => main.controller.peerTrouble() === '联系不上');
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect([...serving]).toEqual(['main']);
    expect(m4.bot.log).toEqual([]);
    expect(main.bot.log).toEqual(['start']);
  }, 60_000);
});
