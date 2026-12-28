import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { callPeer, sendToPeer, Tunnel } from '../../../src/ha/peer-link';

let dir: string;
let socketPath: string;
let server: Server;

/** Closes a connection when a second request comes in on it: the moment a kept one runs out of its idle time. */
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'peer-link-'));
  socketPath = join(dir, 's');
  const used = new WeakSet<Socket>();
  server = createServer((req, res) => {
    if (used.has(req.socket)) return void req.socket.destroy();
    used.add(req.socket);
    req.resume().once('end', () => res.end('{"ok":true}'));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

it('asks again after a while without running into a connection that is just being closed', async () => {
  for (let i = 0; i < 3; i++) {
    await expect(callPeer(socketPath, 'status')).resolves.toEqual({ ok: true });
    await pause();
  }
});

it('sends files the same way', async () => {
  for (let i = 0; i < 3; i++) {
    await expect(sendToPeer(socketPath, 'sync/take', Readable.from(['x']))).resolves.toEqual({ ok: true });
    await pause();
  }
});

it.each([
  ['ends when asked to', 'echo x >&2; exec sleep 30', 1_500],
  ['has to be killed', "trap '' TERM; echo x >&2; while :; do sleep 0.05; done", 5_000],
])('has no tunnel left once it is stopped: one that %s', async (_, script, withinMs) => {
  await writeFile(join(dir, 'ssh'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  const tunnel = new Tunnel({ ssh: 'user@standby', identity: '/none' }, []);
  try {
    await tunnel.start();
    const pid = tunnel.pid!;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const at = performance.now();
    await tunnel.stop(500);
    expect(performance.now() - at).toBeLessThan(withinMs);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  } finally {
    process.env.PATH = path;
  }
});
