import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { callPeer, sendToPeer } from '../../../src/ha/peer-link';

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
