import { spawn, type ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Freezer } from '../../../src/ha/freeze';
import { Health, type HealthDeps } from '../../../src/ha/health';
import { Notices } from '../../../src/ha/notices';

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

/** `T…` in `ps` means stopped. */
const stat = (pid: number): string => {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};

/** A parent with a child of its own, standing in for an agent and its tools. */
async function family(): Promise<{ root: number; parent: number; child: number }> {
  const root = spawn('sh', ['-c', `sh -c 'echo parent $$; sleep 60 & echo child $!; wait' & wait`], { stdio: ['ignore', 'pipe', 'ignore'] });
  children.push(root);
  let out = '';
  root.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
  await vi.waitFor(() => expect(out).toMatch(/child \d+/));
  return { root: root.pid!, parent: Number(/parent (\d+)/.exec(out)![1]), child: Number(/child (\d+)/.exec(out)![1]) };
}

describe('Freezer', () => {
  it('stops everything below, lets it go on, and spares what is needed to find out', async () => {
    const { root, child } = await family();
    const freezer = new Freezer(() => [undefined], undefined, root);
    freezer.freeze();
    await vi.waitFor(() => expect(stat(child)).toMatch(/^T/));
    freezer.thaw();
    await vi.waitFor(() => expect(stat(child)).toMatch(/^S/));
    const sparing = new Freezer(() => [child], undefined, root);
    sparing.freeze();
    expect(stat(child)).toMatch(/^S/);
    sparing.thaw();
  });

  it('ends stopped processes without giving them another moment', async () => {
    const { root, parent, child } = await family();
    const freezer = new Freezer(() => [], undefined, root);
    freezer.freeze();
    freezer.kill();
    await vi.waitFor(() => expect([stat(parent), stat(child)].every((s) => s === '' || s.startsWith('Z'))).toBe(true));
  });

  it('takes along what launchd started for the bot, the process itself included', async () => {
    const { parent, child } = await family();
    const freezer = new Freezer(() => [], () => [parent], 1_000_000);
    freezer.freeze();
    await vi.waitFor(() => expect([stat(parent), stat(child)]).toEqual([expect.stringMatching(/^T/), expect.stringMatching(/^T/)]));
    freezer.kill();
    await vi.waitFor(() => expect([stat(parent), stat(child)].every((s) => s === '' || s.startsWith('Z'))).toBe(true));
  });
});

describe('Health', () => {
  const setup = (over: Partial<HealthDeps> = {}) => {
    let now = 0;
    const health = new Health({
      reachable: async () => true, connected: () => true, dir: '/', freeBytes: async () => 50 * 1024 ** 3, now: () => now, ...over,
    });
    return { health, pass: (ms: number) => void (now += ms) };
  };

  it('is fine to begin with, and unfit once the disk is nearly full', async () => {
    let free = 50;
    const { health } = setup({ freeBytes: async () => free * 1024 ** 3 });
    expect(health.current()).toEqual({ ok: true });
    free = 1;
    await health.check();
    expect(health.current()).toEqual({ ok: false, reason: '磁盘空间不足 2 GB' });
    free = 10;
    await health.check();
    expect(health.current().ok).toBe(true);
    expect(health.crowded()).toBe('那边磁盘只剩 10 GB');
    free = 20;
    await health.check();
    expect(health.crowded()).toBeUndefined();
  });

  it('gives up on the model only after several failures in a row, and not while offline altogether', async () => {
    let online = false;
    let status = 0;
    const { health } = setup({
      reachable: async () => online,
      probe: 'https://model.example/',
      fetch: (async () => (status ? new Response(null, { status }) : Promise.reject(new Error('down')))) as typeof fetch,
    });
    for (let i = 0; i < 9; i++) await health.check();
    expect(health.current().ok).toBe(true);
    online = true;
    for (let i = 0; i < 4; i++) await health.check();
    expect(health.current().ok).toBe(true);
    status = 403;
    await health.check();
    expect(health.current()).toEqual({ ok: false, reason: '模型接口连不上' });
    // Any other answer means that the address is reachable.
    status = 404;
    await health.check();
    expect(health.current().ok).toBe(true);
  });

  it('is unfit when no messages can arrive although Feishu answers', async () => {
    let connected: boolean | undefined = false;
    const { health, pass } = setup({ connected: () => connected });
    await health.check();
    pass(90_000);
    await health.check();
    expect(health.current().ok).toBe(true);
    pass(40_000);
    expect(health.current()).toEqual({ ok: false, reason: '收不到飞书消息' });
    // Not serving at all is not the same as being deaf.
    connected = undefined;
    await health.check();
    expect(health.current().ok).toBe(true);
  });

  it('asks for blocking reasons every time', () => {
    let reason: string | undefined = '还没有完整同步过';
    const { health } = setup({ blocked: () => reason });
    expect(health.current()).toEqual({ ok: false, reason });
    reason = undefined;
    expect(health.current().ok).toBe(true);
  });
});

describe('Notices', () => {
  it('writes to the owner and into the topic, retrying under the same key', async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let failures = 1;
    const notices = new Notices({
      owner: 'ou_owner', journal: 'om_topic', retryMs: 1,
      api: {
        call: async (_method, path, body) => {
          calls.push({ path, body: body as Record<string, unknown> });
          if (path.includes('/reply') && failures-- > 0) throw new Error('no reply');
          return {};
        },
      },
    });
    await notices.send('你好');
    const [direct, ...replies] = [calls.find((c) => c.path.includes('open_id'))!, ...calls.filter((c) => c.path.includes('/reply'))];
    expect(direct.body).toMatchObject({ receive_id: 'ou_owner', msg_type: 'text', content: '{"text":"你好"}' });
    expect(replies).toHaveLength(2);
    expect(replies[0]!.path).toBe('/open-apis/im/v1/messages/om_topic/reply');
    expect(replies[0]!.body).toEqual(replies[1]!.body);
    expect(replies[0]!.body).toMatchObject({ reply_in_thread: true });
  });

  it('gives up quietly', async () => {
    const call = vi.fn().mockRejectedValue(new Error('offline'));
    await new Notices({ owner: 'ou_owner', retryMs: 1, api: { call } }).send('x');
    expect(call).toHaveBeenCalledTimes(4);
  });
});
