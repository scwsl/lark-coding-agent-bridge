import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { log } from '../core/logger';
import { trackAgentChild } from '../platform/child-ledger';
import type { PeerAddress } from './config';
import type { PeerClient } from './peer';

const BODY_LIMIT = 16 * 1024 * 1024;
const CALL_TIMEOUT_MS = 8_000;
/** Streams take as long as they take, as long as something arrives. */
const IDLE_TIMEOUT_MS = 45_000;
/**
 * A connection for every request. Kept ones are closed by the answering side
 * after 5 idle seconds, and a request sent just then is lost ("socket hang
 * up") — nothing to repeat blindly when it starts a run or carries files.
 */
const OWN_CONNECTION = { agent: false } as const;

/** May answer with a stream of bytes instead of a value. */
export type PeerRoutes = Record<string, (body: Record<string, unknown>) => unknown>;
/** Asked with a stream of bytes. */
export type PeerIntakes = Record<string, (body: Readable, query: URLSearchParams) => unknown>;

/** The other machine was reached and says that it did not work, as opposed to not being reached. */
export class AnsweredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnsweredError';
  }
}

/**
 * Answers on a Unix socket: the other machine (through the SSH tunnel) and
 * `lark-channel-bridge ha …` on this one. File permissions are the access
 * control; nothing listens on the network.
 */
export async function servePeer(socketPath: string, routes: PeerRoutes, intakes: PeerIntakes = {}): Promise<{ close(): Promise<void> }> {
  await rm(socketPath, { force: true });
  const server: Server = createServer((req, res) => {
    void answer(req, res, routes, intakes).catch((err: unknown) => {
      log.warn('ha', 'peer-request-failed', { url: req.url, err: String(err) });
      // In the middle of an answer: cut it off, so that it is not taken for complete.
      if (res.headersSent) return res.destroy();
      res.writeHead(500);
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    });
  });
  // Sending a batch of files may take many minutes over a slow line.
  server.requestTimeout = 0;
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

async function answer(req: IncomingMessage, res: ServerResponse, routes: PeerRoutes, intakes: PeerIntakes): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://peer');
  const name = url.pathname.slice(1);
  let result: unknown;
  if (intakes[name]) result = await intakes[name](req, url.searchParams);
  else if (routes[name]) result = await routes[name](await jsonBody(req));
  else {
    res.writeHead(404);
    res.end('{}');
    return;
  }
  if (result instanceof Readable) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    await pipeline(result, res);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(result ?? {}));
}

async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
    if ((size += (chunk as Buffer).length) > BODY_LIMIT) throw new Error('request too large');
  }
  return size > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
}

/** One call to a socket served by {@link servePeer}. */
export function callPeer<T>(socketPath: string, route: string, body: unknown = {}, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const req = request(
      { ...OWN_CONNECTION, socketPath, path: `/${route}`, method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('error', reject);
        res.on('end', () => {
          try {
            const data = JSON.parse(text) as T & { error?: string };
            if (res.statusCode === 200) resolve(data);
            else reject(new AnsweredError(data.error ?? `HTTP ${res.statusCode}`));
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

/** Like {@link callPeer}, with a stream of bytes going there. */
export async function sendToPeer<T>(socketPath: string, route: string, body: Readable): Promise<T> {
  const res = await exchange(socketPath, route, body);
  return JSON.parse(await textOf(res)) as T;
}

/** Like {@link callPeer}, with a stream of bytes coming back. Ends with an error when it is cut off. */
export function streamFromPeer(socketPath: string, route: string, body: unknown): Promise<Readable> {
  return exchange(socketPath, route, Readable.from([JSON.stringify(body)]));
}

function exchange(socketPath: string, route: string, body: Readable): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({ ...OWN_CONNECTION, socketPath, path: `/${route}`, method: 'POST' });
    req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy(new Error(`${route}: nothing for ${IDLE_TIMEOUT_MS / 1000} s`)));
    req.once('error', reject);
    req.once('response', (res) => {
      if (res.statusCode === 200) return resolve(res);
      textOf(res)
        .then((text) => reject(new AnsweredError(errorIn(text) ?? `HTTP ${res.statusCode}`)), reject)
        // Turned down before everything was sent: no use going on.
        .finally(() => req.destroy());
    });
    pipeline(body, req).catch((err: unknown) => setImmediate(reject, err));
  });
}

async function textOf(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function errorIn(text: string): string | undefined {
  try {
    return (JSON.parse(text) as { error?: string }).error;
  } catch {
    return undefined;
  }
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
    if (this.stopped) return;
    const startedAt = Date.now();
    const child = spawn(
      'ssh',
      ['-N', '-T', '-C', ...sshOptions(this.peer), '-o', 'ExitOnForwardFailure=yes', '-o', 'StreamLocalBindUnlink=yes', ...this.forwards, this.peer.ssh],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    this.child = child;
    // Should this process be killed, the next one ends the connection it leaves behind.
    trackAgentChild(child, 'ssh');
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

  /** Resolves once ssh is gone: left behind, the next process would have to find and end it first. */
  async stop(withinMs = 2_000): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    const { child } = this;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), withinMs);
    await gone.finally(() => clearTimeout(timer));
  }
}
