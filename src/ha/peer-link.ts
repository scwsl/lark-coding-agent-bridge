import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { log } from '../core/logger';
import type { PeerAddress } from './config';
import type { PeerClient } from './peer';

const BODY_LIMIT = 256 * 1024;
const CALL_TIMEOUT_MS = 8_000;

export type PeerRoutes = Record<string, (body: Record<string, unknown>) => unknown>;

/**
 * Answers on a Unix socket: the other machine (through the SSH tunnel) and
 * `lark-channel-bridge ha …` on this one. File permissions are the access
 * control; nothing listens on the network.
 */
export async function servePeer(socketPath: string, routes: PeerRoutes): Promise<{ close(): Promise<void> }> {
  await rm(socketPath, { force: true });
  const server: Server = createServer((req, res) => {
    void answer(req, res, routes).catch((err: unknown) => {
      log.warn('ha', 'peer-request-failed', { url: req.url, err: String(err) });
      if (!res.headersSent) res.writeHead(500);
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function answer(req: IncomingMessage, res: ServerResponse, routes: PeerRoutes): Promise<void> {
  const route = routes[(req.url ?? '').replace(/^\//, '')];
  if (!route) {
    res.writeHead(404);
    res.end('{}');
    return;
  }
  let text = '';
  for await (const chunk of req) {
    text += String(chunk);
    if (text.length > BODY_LIMIT) throw new Error('request too large');
  }
  const result = await route(text ? (JSON.parse(text) as Record<string, unknown>) : {});
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(result ?? {}));
}

/** One call to a socket served by {@link servePeer}. */
export function callPeer<T>(socketPath: string, route: string, body: unknown = {}, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const req = request(
      { socketPath, path: `/${route}`, method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('error', reject);
        res.on('end', () => {
          try {
            const data = JSON.parse(text) as T & { error?: string };
            if (res.statusCode === 200) resolve(data);
            else reject(new Error(data.error ?? `HTTP ${res.statusCode}`));
          } catch (err) {
            reject(err as Error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

export function peerClient(socketPath: string): PeerClient {
  return {
    beat: (body) => callPeer(socketPath, 'beat', body),
    status: () => callPeer(socketPath, 'status'),
    requestHandover: (body) => callPeer(socketPath, 'handover', body),
    offer: (body) => callPeer(socketPath, 'offer', body),
  };
}

/** Options for every SSH call to the other machine: our key only, no prompts, quick to give up. */
export function sshOptions(peer: PeerAddress): string[] {
  return [
    '-i', peer.identity,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=3',
  ];
}

/**
 * Keeps `ssh -N` running with the given forwards. Restarts it a little later
 * whenever it ends — a dead link is noticed by SSH itself within 15 seconds.
 */
export class Tunnel {
  private child: ChildProcess | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private failures = 0;

  constructor(
    private readonly peer: PeerAddress,
    private readonly forwards: string[],
    private readonly onStart: () => Promise<void> = async () => {},
  ) {}

  /** Never to be frozen along with the runs (see freeze.ts). */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    await this.onStart();
    const startedAt = Date.now();
    const child = spawn(
      'ssh',
      ['-N', '-T', ...sshOptions(this.peer), '-o', 'ExitOnForwardFailure=yes', '-o', 'StreamLocalBindUnlink=yes', ...this.forwards, this.peer.ssh],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    this.child = child;
    let said = '';
    child.stderr?.on('data', (chunk: Buffer) => (said = (said + chunk.toString()).slice(-400)));
    child.once('error', (err) => (said = String(err)));
    child.once('close', (code) => {
      if (this.child === child) this.child = undefined;
      if (this.stopped) return;
      this.failures = Date.now() - startedAt > 60_000 ? 0 : this.failures + 1;
      const waitMs = Math.min(2_000 * 2 ** Math.min(this.failures, 3), 15_000);
      // Said once per outage: offline for a night is one event, not thousands.
      if (this.failures <= 1) log.warn('ha', 'tunnel-down', { code, said: said.trim(), waitMs });
      this.timer = setTimeout(() => void this.start().catch((err: unknown) => log.warn('ha', 'tunnel-start-failed', { err: String(err) })), waitMs);
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.child?.kill('SIGTERM');
  }
}
