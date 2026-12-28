import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../core/logger';
import { systemClock } from './clock';
import type { HaConfig, PeerAddress } from './config';
import { HaController, type DutyService, type HaIntervals } from './controller';
import { BaseBoard, ReactionWitness, type FeishuApi } from './feishu';
import type { HaTimings } from './lease';
import { loadHaMemory } from './memory';
import type { BeatRequest } from './peer';
import { peerClient, servePeer, Tunnel, type PeerIntakes, type PeerRoutes } from './peer-link';

export interface PairOptions {
  config: HaConfig;
  api: FeishuApi;
  service: DutyService;
  /** `~/.lark-channel`, the same path on both machines. */
  rootDir: string;
  version: string;
  timings?: HaTimings;
  intervals?: Partial<HaIntervals>;
  tickMs?: number;
  /** More questions this machine answers on its socket. */
  routes?: PeerRoutes;
  intakes?: PeerIntakes;
}

export const haSocketPath = (rootDir: string): string => join(rootDir, 'ha.sock');
/** The other machine's socket, as a tunnel shows it here. */
export const haPeerSocketPath = (rootDir: string, tunnel: 'ha' | 'ha-bulk' = 'ha'): string => join(rootDir, `${tunnel}-peer.sock`);

export const haStatePath = (rootDir: string): string => join(rootDir, 'ha-state.json');

/** The other machine's `remote` socket shows up here as `local`. */
export function socketTunnel(peer: PeerAddress, local: string, remote: string): Tunnel {
  return new Tunnel(peer, ['-L', `${local}:${remote}`], () => rm(local, { force: true }));
}

/** This machine's half of the pair, connected to the real world. */
export class Pair {
  readonly controller: HaController;
  readonly tunnel: Tunnel | undefined;
  private server: { close(): Promise<void> } | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: PairOptions) {
    const { config, api, rootDir } = opts;
    const peerSocket = haPeerSocketPath(rootDir);
    this.tunnel = config.peer ? socketTunnel(config.peer, peerSocket, haSocketPath(rootDir)) : undefined;
    this.controller = new HaController({
      machine: config.machine,
      role: config.role,
      clock: systemClock,
      board: new BaseBoard(api, config.board),
      ...(config.witness ? { witness: new ReactionWitness(api, config.witness) } : {}),
      ...(config.peer ? { peer: peerClient(peerSocket) } : {}),
      service: opts.service,
      ...(config.limits ? { limits: { jobs: new Set(config.limits.jobs), ...(config.limits.note ? { note: config.limits.note } : {}) } } : {}),
      memory: loadHaMemory(haStatePath(rootDir), (err) => log.warn('ha', 'state-file', { err: String(err) })),
      version: opts.version,
      log: (level, event, fields) => log[level]('ha', event, fields),
      ...(opts.timings ? { timings: opts.timings } : {}),
      ...(opts.intervals ? { intervals: opts.intervals } : {}),
    });
  }

  async start(): Promise<void> {
    const { controller } = this;
    const routes: PeerRoutes = {
      beat: (body) => controller.onBeat(body as unknown as BeatRequest),
      status: () => controller.status(),
      handover: (body) => controller.onHandoverRequest(body as { from: string; epoch: number; reason: string }),
      offer: (body) => controller.onOffer(body as { from: string; epoch: number; reason: string }),
      details: () => ({ ...controller.status(), ...controller.details() }),
      switch: () => controller.requestSwitch('manual'),
      ...this.opts.routes,
    };
    this.server = await servePeer(haSocketPath(this.opts.rootDir), routes, this.opts.intakes);
    await this.tunnel?.start();
    controller.tick();
    this.timer = setInterval(() => controller.tick(), this.opts.tickMs ?? 1_000);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.controller.shutdown();
    await Promise.all([this.tunnel?.stop(), this.server?.close()]);
  }
}
