import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAppPaths } from '../../../src/config/app-paths';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types';
import type { ProfileConfig } from '../../../src/config/profile-schema';
import type { AppConfig } from '../../../src/config/schema';
import { parseHaConfig } from '../../../src/ha/config';
import { BaseBoard, FeishuApi } from '../../../src/ha/feishu';
import { takeFirstTerm } from '../../../src/ha/first-term';
import { loadHaMemory } from '../../../src/ha/memory';
import { haStatePath } from '../../../src/ha/pair';
import { callPeer } from '../../../src/ha/peer-link';
import { runPair, type PairHost, type PairStage } from '../../../src/ha/run';
import { askLine, serveLines } from '../../../src/platform/line-socket';
import { createRuntimeAgent, installElsewhere } from '../../../src/runtime/agent-runtime';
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

/** Says where it runs and what it was asked; to `slow…` nothing more than that it has begun. Stays until its input ends. */
const CLAUDE = `#!/usr/bin/env node
const say = (line) => console.log(JSON.stringify(line));
const at = process.argv.indexOf('--resume');
const session_id = at < 0 ? 'session-' + process.pid : process.argv[at + 1];
const where = process.env.LARK_CHANNEL_HOME.includes('/B/') ? 'm4' : 'main';
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { uuid, message: { content } } = JSON.parse(line);
  const asked = typeof content === 'string' ? content : content.map((part) => part.text).join('');
  const slow = asked.startsWith('slow');
  say({ type: 'system', subtype: 'init', session_id, cwd: process.cwd(), model: 'm' });
  say({ type: 'user', uuid, isReplay: true });
  say({ type: 'assistant', session_id, message: { content: [{ type: 'text', text: '<' + where + '> ' + asked }] } });
  if (slow) return setInterval(() => {}, 1000);
  say({ type: 'result', subtype: 'success', is_error: false, session_id, result: 'ok' });
}).on('close', () => process.exit(0));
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
  runs: {
    sent: { keepMs: 100, freshMs: 600, lostMs: 3_000, retryMs: 50, stopMs: 500 },
    hosted: { hostedMs: 2_400, freshMs: 600, aliveMs: 100, tickMs: 50, goneMs: 1_000 },
  },
};
const PROFILE = '.lark-channel/profiles/claude';
const CLAUDE_PROFILE = { agentKind: 'claude' } as ProfileConfig;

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
  for (const [name, script] of Object.entries({ ssh: SSH, claude: CLAUDE })) {
    writeFileSync(join(root, 'bin', name), script);
    chmodSync(join(root, 'bin', name), 0o755);
  }
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('PATH', `${join(root, 'bin')}:${process.env.PATH}`);
  vi.stubEnv('FAKE_SSH_DOWN', down);
});
afterEach(async () => {
  await Promise.all([...running].map((half) => half.stop()));
  running.clear();
  serving.clear();
  installDuty(undefined);
  installElsewhere(undefined);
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
  onStart = async () => {};
  constructor(private readonly machine: string) {}
  async startProfile() {
    await this.onStart();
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
    ...(primary ? { peer: { ssh: 'user@standby', identity: '/none' }, runs: {} } : {}),
  })!;
  const bot = new Bot(machine);
  const said: string[] = [];
  const half = await runPair(
    config,
    bot,
    { cfg: { accounts: { app: { tenant: 'feishu', id: 'a' } } } as AppConfig, profileConfig: CLAUDE_PROFILE, appPaths, version: '1' },
    { api: api(), home, say: (text) => said.push(text), pace: PACE },
  );
  running.add(half);
  const { controller } = half.pair;
  return {
    bot,
    said,
    controller,
    /** Both halves live in this process: runs are this one's from now on. */
    front() {
      installDuty(controller);
      installElsewhere(half.elsewhere);
    },
    /** Gone without a word, as far as the other machine can tell. */
    async stop() {
      running.delete(half);
      await half.stop();
    },
  };
}

/** A run of the bot, on the primary unless told otherwise. */
function ask(opts: Partial<AgentRunOptions>, home: 'A' | 'B' = 'A') {
  const agent = createRuntimeAgent(CLAUDE_PROFILE, resolveAppPaths({ rootDir: join(root, `${home}/.lark-channel`) }));
  const events: AgentEvent[] = [];
  let run: AgentRun | undefined;
  const options: AgentRunOptions = { runId: 'r', prompt: 'x', cwd: join(root, `${home}/ws`), ...opts };
  const over = (async () => {
    await agent.prepareRun?.(options);
    run = agent.run(options);
    for await (const event of run.events) {
      events.push(event);
      if (event.type === 'done') run.endInput?.();
    }
  })();
  return {
    over,
    events,
    run: () => run,
    text: () => events.map((event) => (event.type === 'text' ? event.delta : '')).join(''),
    sessionId: () => events.map((event) => (event.type === 'system' ? event.sessionId : undefined)).filter(Boolean).at(-1),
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

  describe('with both at work', () => {
    async function both() {
      put('A/.lark-channel/ha-sync.json', { trees: [{ name: 'ws', path: 'ws' }] });
      put('A/ws/notes.md', 'x');
      await init();
      const [main, m4] = [await start('main'), await start('m4')];
      main.front();
      const status = async () => ({
        main: await callPeer<{ runs: { there: number; why?: string } }>(join(root, 'A/.lark-channel/ha.sock'), 'details'),
        m4: await callPeer<{ placed: number }>(join(root, 'B/.lark-channel/ha.sock'), 'details'),
      });
      await vi.waitFor(async () => expect((await status()).main.runs).toEqual({ there: 0 }), { timeout: 15_000, interval: 50 });
      return { main, m4, status };
    }

    it('a run is done on the standby, its conversation goes on there, and comes back when asked to', async () => {
      const { main } = await both();
      const first = ask({ prompt: 'hello', placement: { text: 'hello', wanted: 'there' } });
      await first.over;
      expect(first.text()).toBe('<m4> hello');
      expect(first.events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
      const sessionId = first.sessionId()!;

      const next = ask({ prompt: 'more', sessionId, placement: { text: 'more' } });
      await next.over;
      expect(next.text()).toBe('<m4> more');

      const back = ask({ prompt: 'here now', sessionId, placement: { text: 'here now', wanted: 'here' } });
      await back.over;
      expect(back.text()).toMatch(/^<main> \[bridge\] 从这条消息起，这个会话改在主机上处理[\s\S]*\nhere now$/);
      const stays = ask({ prompt: 'and on', sessionId, placement: { text: 'and on' } });
      await stays.over;
      expect(stays.text()).toBe('<main> and on');
      expect(main.said).toEqual([]);
    }, 60_000);

    it('a conversation is told where it is when the other machine goes on with it, and can use the knowledge search there', async () => {
      const { main, m4 } = await both();
      const knowledge = await serveLines(join(root, `A/${PROFILE}/kb.sock`), async (line) => `about ${line}`);
      const slow = ask({ prompt: 'slow one', placement: { text: 'x', wanted: 'there' } });
      await eventually(() => slow.text() === '<m4> slow one');
      expect(await askLine(join(root, `B/${PROFILE}/kb.sock`), 'frames', 2_000)).toBe('about frames');
      await slow.run()!.stop();
      await knowledge.close();

      const sessionId = 'session-1';
      const over = ask({ prompt: 'over there', sessionId, placement: { text: 'x', wanted: 'there' } });
      await over.over;
      expect(over.text()).toMatch(/^<m4> \[bridge\] 从这条消息起，这个会话改在从机上处理[\s\S]*TO_PRIMARY[\s\S]*\nover there$/);

      expect(main.controller.requestSwitch('manual')).toMatchObject({ ok: true });
      await eventually(() => serving.has('m4'));
      m4.front();
      const alone = ask({ prompt: 'alone', sessionId }, 'B');
      await alone.over;
      expect(alone.text()).toMatch(/^<m4> \[bridge\][\s\S]*现在主机不在线[\s\S]*\nalone$/);
      const again = ask({ prompt: 'again', sessionId }, 'B');
      await again.over;
      expect(again.text()).toBe('<m4> again');

      expect(main.controller.requestSwitch('manual')).toMatchObject({ ok: true });
      await eventually(() => serving.has('main'));
      main.front();
      const home = ask({ prompt: 'home', sessionId, placement: { text: 'x' } });
      await home.over;
      expect(home.text()).toMatch(/^<main> \[bridge\] 从这条消息起，这个会话改在主机上处理[\s\S]*\nhome$/);
    }, 60_000);

    it('the standby is cut off in the middle: the primary goes on with it once nothing over there can be at it any more', async () => {
      const { status } = await both();
      const task = ask({ prompt: 'slow task', placement: { text: 'slow task', wanted: 'there' } });
      await eventually(() => task.text() === '<m4> slow task');
      expect(task.run()?.there?.()).toBe(true);
      expect(await status()).toMatchObject({ main: { runs: { there: 1 } }, m4: { placed: 1 } });
      writeFileSync(down, '');
      await eventually(() => task.text().includes('<main>'));
      expect((await status()).m4.placed).toBe(0);
      await task.over;
      expect(task.text()).toMatch(/<main> \[bridge\] 这条消息刚才派给另一台机器[\s\S]*slow task$/);
      expect(task.events).toContainEqual(expect.objectContaining({ type: 'account', note: expect.stringContaining('从机失联') }));

      const next = ask({ prompt: 'x', placement: { text: 'x', wanted: 'there' } });
      await next.over;
      expect(next.text()).toBe('<main> x');
      expect(next.events).toContainEqual(expect.objectContaining({ type: 'account', note: expect.stringContaining('从机现在接不了') }));
    }, 60_000);

    it('the standby has to go on duty: what it does for the primary is over before', async () => {
      const { main, m4 } = await both();
      const task = ask({ prompt: 'slow task', placement: { text: 'slow task', wanted: 'there' } });
      await eventually(() => task.text() === '<m4> slow task');
      m4.bot.onStart = async () => {
        expect((await callPeer<{ placed: number }>(join(root, 'B/.lark-channel/ha.sock'), 'details')).placed).toBe(0);
      };
      expect(main.controller.requestSwitch('manual')).toMatchObject({ ok: true });
      await eventually(() => serving.has('m4'));
      await task.over;
      expect(task.text()).toBe('<m4> slow task');
      expect(task.events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'interrupted' });
    }, 60_000);

    it('a task left for the bot on the standby is picked up on the primary, and does not come back', async () => {
      await both();
      for (const name of ['k1', 'k2']) {
        put(`B/${PROFILE}/kickoffs/${name}.json`, { name });
        await eventually(() => get(`A/${PROFILE}/kickoffs/${name}.json`));
        rmSync(join(root, `A/${PROFILE}/kickoffs/${name}.json`));
        await eventually(() => !get(`B/${PROFILE}/kickoffs/${name}.json`));
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(get(`A/${PROFILE}/kickoffs/${name}.json`)).toBeUndefined();
      }
    }, 60_000);
  });
});
