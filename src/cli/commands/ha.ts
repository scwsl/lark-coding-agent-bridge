import { hostname } from 'node:os';
import pkg from '../../../package.json';
import { resolveAppPaths } from '../../config/app-paths';
import { resolveAppSecret } from '../../config/secret-resolver';
import { resolveProfileRuntime } from '../../app/profile-runtime';
import { loadHaConfig, type HaConfig } from '../../ha/config';
import type { DutyService } from '../../ha/controller';
import { BaseBoard, FeishuApi } from '../../ha/feishu';
import { haSocketPath, Pair } from '../../ha/pair';
import { callPeer } from '../../ha/peer-link';

interface HaOptions {
  profile?: string;
}

/** `ha status`: what this machine believes, straight from the running bridge. */
export async function runHaStatus(): Promise<void> {
  const { rootDir } = resolveAppPaths();
  if (!(await loadHaConfig(rootDir))) {
    console.log('这台机器没有启用双机（没有 ha.json，或 enabled 不是 true）。');
    return;
  }
  console.log(JSON.stringify(await callPeer(haSocketPath(rootDir), 'details'), null, 2));
}

/** `ha switch`: hand duty over, or take it back. */
export async function runHaSwitch(): Promise<void> {
  const { rootDir } = resolveAppPaths();
  const reply = await callPeer<{ ok: boolean; message: string }>(haSocketPath(rootDir), 'switch');
  console.log(reply.message);
  if (!reply.ok) process.exitCode = 1;
}

/** `ha init`: the first row of the board, so that the first machine to start need not wait for silence. */
export async function runHaInit(opts: HaOptions & { table?: string }): Promise<void> {
  const config = await loadHaConfig(resolveAppPaths().rootDir, true);
  if (!config) throw new Error('需要先写好 ha.json');
  const board = new BaseBoard(await haFeishuApi(opts.profile), { ...config.board, ...(opts.table ? { table: opts.table } : {}) });
  const rows = await board.read();
  if (rows.length > 0) {
    console.log(`值班表已有记录（最新任期 ${rows[0]!.epoch}，${rows[0]!.holder}，${rows[0]!.status}），不用初始化。`);
    return;
  }
  const outcome = await board.create({
    epoch: 1, holder: 'setup', status: 'released', startedAt: Date.now(), beat: Date.now(), nonce: 'setup', reason: 'setup', summary: '',
  });
  console.log(outcome === 'created' ? '已写入起始记录。' : '起始记录之前写过又被删了：直接启动即可，首次上岗要多等几分钟。');
}

async function haFeishuApi(profile?: string, viaFetch?: typeof fetch): Promise<FeishuApi> {
  const { cfg, appPaths } = await resolveProfileRuntime({ allowBootstrap: false, ...(profile ? { profile } : {}) });
  return new FeishuApi({
    tenant: cfg.accounts.app.tenant,
    appId: cfg.accounts.app.id,
    secret: () => resolveAppSecret(cfg, appPaths),
    ...(viaFetch ? { fetch: viaFetch } : {}),
  });
}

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
 * `ha drill`: this machine's half of the pair with everything real — board,
 * reactions, tunnel, clocks — except the bot: being on duty only means saying
 * so. Uses its own table and sockets, so it can run next to the real thing.
 */
export async function runHaDrill(opts: HaOptions & { table: string; machine?: string; witness?: string }): Promise<void> {
  const { rootDir } = resolveAppPaths();
  const base = await loadHaConfig(rootDir, true);
  if (!base) throw new Error('需要先写好 ha.json');
  const { witness: _real, ...rest } = base;
  const config: HaConfig = {
    ...rest,
    machine: opts.machine ?? base.machine,
    board: { ...base.board, table: opts.table },
    ...(opts.witness ? { witness: opts.witness } : {}),
  };
  const faults = new Faults();
  const say = (event: string, fields: Record<string, unknown> = {}): void =>
    console.log(JSON.stringify({ at: new Date().toISOString(), host: hostname().split('.')[0], event, ...fields }));
  const pretend: DutyService = {
    prepare: async () => say('prepare'),
    start: async (info) => say('START', { epoch: info.epoch, silent: info.silent, silentMs: Math.round(info.silentMs) }),
    stop: async (mode) => say('STOP', { mode }),
    handOff: async () => say('hand-off'),
    freeze: () => say('FREEZE'),
    thaw: () => say('THAW'),
    activity: () => ({ active: 0, waiting: 0 }),
    hold: () => () => {},
    summary: () => '',
    health: () => ({ ok: true }),
    notify: (event) => say(`notify:${event.type}`),
  };
  const pair = new Pair({
    config,
    api: await haFeishuApi(opts.profile, faults.fetch),
    service: pretend,
    rootDir,
    version: pkg.version,
    name: 'ha-drill',
    log: (level, event, fields) => say(event, { level, ...fields }),
    routes: {
      // `curl --unix-socket ~/.lark-channel/ha-drill.sock -d '{"what":"net","seconds":60}' http://x/fault`
      fault: ({ what, seconds }) => {
        const [name, time] = [String(what), Number(seconds ?? 60)];
        say('fault', { what: name, seconds: time });
        if (name === 'stall') setImmediate(() => stall(time));
        else if (name === 'link') hangTunnel(time);
        else faults.set(name, time);
        return { ok: true };
      },
    },
  });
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
  await pair.start();
  say('up', { machine: config.machine, role: config.role });
  let last = '';
  setInterval(() => {
    const now = pair.controller.state();
    if (now !== last) say(`duty:${now}`);
    last = now;
  }, 200);
  await new Promise<void>((resolve) => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, resolve);
  });
  await pair.stop();
  say('down');
  process.exit(0);
}
