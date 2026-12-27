import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import pkg from '../../../package.json';
import { resolveProfileRuntime } from '../../app/profile-runtime';
import { resolveAppPaths } from '../../config/app-paths';
import { resolveAppSecret } from '../../config/secret-resolver';
import { configureLogger } from '../../core/logger';
import { loadHaConfig, type HaConfig } from '../../ha/config';
import { BaseBoard, FeishuApi } from '../../ha/feishu';
import { takeFirstTerm } from '../../ha/first-term';
import { loadHaMemory } from '../../ha/memory';
import { haSocketPath, haStatePath } from '../../ha/pair';
import { callPeer } from '../../ha/peer-link';
import { runPair, type PairHost } from '../../ha/run';
import { writeFileAtomicSync } from '../../platform/atomic-write';
import type { StopMode } from '../../runtime/duty';
import { startAgentChildLedger } from '../../runtime/reap-agent-children';

interface HaOptions {
  profile?: string;
}

/** Everything a drill keeps on disk is in a home directory of its own; without one it is about the real pair. */
const rootOf = (home: string | undefined): string => (home ? join(resolve(home), '.lark-channel') : resolveAppPaths().rootDir);

/** `ha status`: what this machine believes, straight from the running bridge (or drill). */
export async function runHaStatus(opts: { home?: string } = {}): Promise<void> {
  const rootDir = rootOf(opts.home);
  if (!opts.home && !(await loadHaConfig(rootDir))) {
    console.log('这台机器没有启用双机（没有 ha.json，或 enabled 不是 true）。');
    return;
  }
  console.log(JSON.stringify(await callPeer(haSocketPath(rootDir), 'details'), null, 2));
}

/** `ha switch`: hand duty over, or take it back. */
export async function runHaSwitch(opts: { home?: string } = {}): Promise<void> {
  const reply = await callPeer<{ ok: boolean; message: string }>(haSocketPath(rootOf(opts.home)), 'switch');
  console.log(reply.message);
  if (!reply.ok) process.exitCode = 1;
}

/** `ha init`, on the primary, before the pair is switched on: the next term is this machine's. */
export async function runHaInit(opts: HaOptions & { home?: string; table?: string } = {}): Promise<void> {
  const config = await loadHaConfig(resolveAppPaths().rootDir, true);
  if (config?.role !== 'primary') throw new Error('在主机上执行，并先写好 ha.json');
  if (opts.home && !opts.table) throw new Error('演练要用 --table 指定演练表');
  const { api } = await realProfile(opts.profile);
  const board = new BaseBoard(api(), { ...config.board, ...(opts.table ? { table: opts.table } : {}) });
  const memory = loadHaMemory(haStatePath(rootOf(opts.home)), (err) => {
    throw err;
  });
  const before = await takeFirstTerm(board, memory, config.machine);
  if (before) {
    const holder = config.labels[before.holder] ?? before.holder;
    console.log(`第 ${before.epoch} 任在${holder}手里，没有交班，不用初始化。${before.holder === config.machine ? '' : '主机启动后要等它没有动静才能接班。'}`);
    return;
  }
  console.log(`第 ${memory.term?.epoch} 任已登记给${config.labels[config.machine] ?? config.machine}。`);
}

async function realProfile(profile?: string) {
  const { cfg, profileConfig, appPaths } = await resolveProfileRuntime({ allowBootstrap: false, ...(profile ? { profile } : {}) });
  const api = (viaFetch?: typeof fetch): FeishuApi =>
    new FeishuApi({
      tenant: cfg.accounts.app.tenant,
      appId: cfg.accounts.app.id,
      secret: () => resolveAppSecret(cfg, appPaths),
      ...(viaFetch ? { fetch: viaFetch } : {}),
    });
  return { cfg, profileConfig, profile: appPaths.profile, api };
}

type Say = (event: string, fields?: Record<string, unknown>) => void;

/** What `ha drill` can be told to break, each until a point in time. */
class Faults {
  private readonly until: Record<string, number> = {};

  set(name: string, seconds: number): void {
    this.until[name] = Date.now() + seconds * 1000;
  }

  on(name: string): boolean {
    return (this.until[name] ?? 0) > Date.now();
  }

  /** `net`: Feishu unreachable. `board`: only the table. `late`: requests arrive, their replies do not. */
  readonly fetch: typeof fetch = async (input, init) => {
    const table = String(input).includes('/bitable/');
    if (this.on('net') || (table && this.on('board'))) throw new Error('drill: unreachable');
    const reply = await fetch(input, init);
    if (table && this.on('late')) throw new Error('drill: no reply');
    return reply;
  };
}

/**
 * Stands in for the bot. All it does on duty is to write down that it is: a
 * state file like any other, which the other machine goes on with. In the
 * end the file tells who served from when to when.
 */
class DrillBot implements PairHost {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly file: string,
    private readonly machine: string,
    private readonly say: Say,
  ) {}

  async startProfile(): Promise<void> {
    const served = this.read();
    const before = served.at(-1);
    this.say('START', before ? { after: before.machine, gapMs: Date.now() - before.to, stints: served.length } : {});
    served.push({ machine: this.machine, from: Date.now(), to: Date.now() });
    const note = () => {
      served.at(-1)!.to = Date.now();
      writeFileAtomicSync(this.file, JSON.stringify(served));
    };
    note();
    this.timer = setInterval(note, 1_000);
  }

  async shutdown(mode?: StopMode): Promise<void> {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.say('STOP', { mode });
  }

  activity(): { active: number; waiting: number } {
    return { active: 0, waiting: 0 };
  }

  channelFor(): { getConnectionStatus(): { state: string } } | undefined {
    return this.timer && { getConnectionStatus: () => ({ state: 'connected' }) };
  }

  private read(): Array<{ machine: string; from: number; to: number }> {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as Array<{ machine: string; from: number; to: number }>;
    } catch {
      return [];
    }
  }
}

/**
 * `ha drill`: this machine's half of the pair, put together as the bridge
 * does it (run.ts) and with everything real — table, reactions, tunnel,
 * clocks, copying of files — except the bot and the home directory. The
 * latter is the same path on both machines, with what is to be kept the same
 * below it (`<home>/.lark-channel/ha-sync.json`).
 *
 * `curl --unix-socket <home>/.lark-channel/ha.sock -d '{"what":"net","seconds":60}' http://x/fault`
 */
export async function runHaDrill(opts: HaOptions & { home: string; table: string; machine?: string; witness?: string }): Promise<void> {
  const base = await loadHaConfig(resolveAppPaths().rootDir, true);
  if (!base) throw new Error('需要先写好 ha.json');
  // Neither reported to anyone, nor any real task started.
  const { witness: _witness, owner: _owner, journal: _journal, tasks: _tasks, ...rest } = base;
  const config: HaConfig = {
    ...rest,
    machine: opts.machine ?? base.machine,
    board: { ...base.board, table: opts.table },
    ...(opts.witness ? { witness: opts.witness } : {}),
  };
  const { cfg, profileConfig, profile, api } = await realProfile(opts.profile);
  const home = resolve(opts.home);
  const appPaths = resolveAppPaths({ rootDir: rootOf(home), profile });
  await mkdir(appPaths.profileDir, { recursive: true });
  configureLogger({ logsDir: appPaths.logsDir });
  await startAgentChildLedger(appPaths.rootDir);

  const say: Say = (event, fields = {}) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), host: hostname().split('.')[0], event, ...fields }));
  const faults = new Faults();
  const { pair, stop } = await runPair(
    config,
    new DrillBot(join(appPaths.profileDir, 'drill.json'), config.machine, say),
    { cfg, profileConfig, appPaths, version: pkg.version },
    {
      api: api(faults.fetch),
      home,
      say: (text) => say('would-tell', { text }),
      routes: {
        fault: ({ what, seconds }) => {
          const [name, time] = [String(what), Number(seconds ?? 60)];
          say('fault', { what: name, seconds: time });
          if (name === 'stall') setImmediate(() => stall(time));
          else if (name === 'link') hangTunnel(time);
          else faults.set(name, time);
          return { ok: true };
        },
      },
    },
  );
  /** Everything stands still, as with a closed lid. */
  const stall = (seconds: number): void => {
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
    say('stall-over', { duty: pair.controller.state() });
  };
  /** The tunnel is up but nothing gets through. */
  const hangTunnel = (seconds: number): void => {
    const until = Date.now() + seconds * 1000;
    const timer = setInterval(() => {
      const over = Date.now() > until;
      if (over) clearInterval(timer);
      try {
        if (pair.tunnel?.pid) process.kill(pair.tunnel.pid, over ? 'SIGCONT' : 'SIGSTOP');
      } catch {
        // Between two tunnels.
      }
    }, 500);
  };
  say('up', { machine: config.machine, role: config.role });
  let last = '';
  setInterval(() => {
    const now = pair.controller.state();
    if (now !== last) say(`duty:${now}`);
    last = now;
  }, 200);
  await new Promise<void>((done) => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, done);
  });
  await stop();
  say('down');
  process.exit(0);
}
