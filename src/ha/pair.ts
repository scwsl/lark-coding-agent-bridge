import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../core/logger';
import { systemClock } from './clock';
import type { HaConfig } from './config';
import { HaController, type DutyService, type HaIntervals } from './controller';
import { BaseBoard, ReactionWitness, type FeishuApi } from './feishu';
import { loadHaMemory } from './memory';
import type { BeatRequest } from './peer';
import { peerClient, servePeer, Tunnel, type PeerRoutes } from './peer-link';

export interface PairOptions {
  config: HaConfig;
  api: FeishuApi;
  service: DutyService;
  /** `~/.lark-channel`, the same path on both machines. */
  rootDir: string;
  version: string;
  /** Prefix of the socket and state files, so that a drill does not touch the real ones. */
  name?: string;
  intervals?: Partial<HaIntervals>;
  /** More questions this machine answers on its socket. */
  routes?: PeerRoutes;
  /** More SSH forwards on the tunnel to the standby. */
  forwards?: string[];
  log?: (level: 'info' | 'warn', event: string, fields?: Record<string, unknown>) => void;
}

export const haSocketPath = (rootDir: string, name = 'ha'): string => join(rootDir, `${name}.sock`);
/** The other machine's socket, as the tunnel shows it here. */
export const haPeerSocketPath = (rootDir: string, name = 'ha'): string => join(rootDir, `${name}-peer.sock`);

/** This machine's half of the pair, connected to the real world. */
export class Pair {
  readonly controller: HaController;
  readonly tunnel: Tunnel | undefined;
  private server: { close(): Promise<void> } | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly opts: PairOptions) {
    const { config, api, rootDir, name = 'ha' } = opts;
    const note = opts.log ?? ((level, event, fields) => log[level]('ha', event, fields));
    const peerSocket = haPeerSocketPath(rootDir, name);
    this.tunnel = config.peer
      ? new Tunnel(config.peer, ['-L', `${peerSocket}:${haSocketPath(rootDir, name)}`, ...(opts.forwards ?? [])], () =>
          rm(peerSocket, { force: true }),
        )
      : undefined;
    this.controller = new HaController({
      machine: config.machine,
      role: config.role,
      clock: systemClock,
      board: new BaseBoard(api, config.board),
      ...(config.witness ? { witness: new ReactionWitness(api, config.witness) } : {}),
      ...(config.peer ? { peer: peerClient(peerSocket) } : {}),
      service: opts.service,
      memory: loadHaMemory(join(rootDir, `${name}-state.json`), (err) => note('warn', 'state-file', { err: String(err) })),
      version: opts.version,
      log: note,
      ...(opts.intervals ? { intervals: opts.intervals } : {}),
    });
  }

  async start(): Promise<void> {
    const { controller } = this;
    this.server = await servePeer(haSocketPath(this.opts.rootDir, this.opts.name), {
      beat: (body) => controller.onBeat(body as unknown as BeatRequest),
      status: () => controller.status(),
      handover: (body) => controller.onHandoverRequest(body as { from: string; epoch: number; reason: string }),
      offer: (body) => controller.onOffer(body as { from: string; epoch: number; reason: string }),
      details: () => ({ ...controller.status(), ...controller.details() }),
      switch: () => controller.requestSwitch('manual'),
      ...this.opts.routes,
    });
    await this.tunnel?.start();
    controller.tick();
    this.timer = setInterval(() => controller.tick(), 1_000);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.controller.shutdown();
    this.tunnel?.stop();
    await this.server?.close();
  }
}
