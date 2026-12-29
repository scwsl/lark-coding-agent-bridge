import { statfs } from 'node:fs/promises';
import { log } from '../core/logger';

const CHECK_MS = 60_000;
/** The model's API has to fail this many checks in a row. */
const PROBE_FAILURES = 5;
/** Feishu answers, yet the event connection stays down: messages arrive nowhere. */
const DEAF_MS = 120_000;
const MIN_FREE_BYTES = 2 * 1024 ** 3;
/** Below this a machine can still be on duty, but gets no new runs: a single full build takes 6 GB. */
const ROOM_BYTES = 20 * 1024 ** 3;

export interface HealthDeps {
  /** Does Feishu answer? Without a network nobody can take over anyway; that is what the lease is for. */
  reachable: () => Promise<boolean>;
  /** Event connection up? `undefined` while this machine does not serve. */
  connected: () => boolean | undefined;
  /** Any answer from this address counts, except 403 (this network is not let in). */
  probe?: string;
  /** Checked on every call: a reason why this machine must not serve. */
  blocked?: () => string | undefined;
  /** The disk everything lives on. */
  dir: string;
  freeBytes?: () => Promise<number>;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Is this machine fit to be on duty: online is not enough, it also has to be able to do the work. */
export class Health {
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private checking = false;
  private probeFailures = 0;
  private deafSince: number | undefined;
  private lowDisk = false;
  private freeBytes: number | undefined;
  private said: string | undefined;

  constructor(private readonly deps: HealthDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), CHECK_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  current(): { ok: boolean; reason?: string } {
    const reason = this.deps.blocked?.() ?? this.reason();
    if (reason !== this.said) {
      this.said = reason;
      log.info('ha', reason ? 'unfit' : 'fit', reason ? { reason } : {});
    }
    return reason ? { ok: false, reason } : { ok: true };
  }

  async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      const [online, probed, free] = await Promise.all([this.deps.reachable(), this.probe(), this.free()]);
      this.freeBytes = free;
      this.lowDisk = free !== undefined && free < MIN_FREE_BYTES;
      // Offline altogether says nothing about the model's API or the connection.
      if (!online) return;
      this.probeFailures = probed ? 0 : this.probeFailures + 1;
      if (this.deps.connected() === false) this.deafSince ??= this.now();
      else this.deafSince = undefined;
    } finally {
      this.checking = false;
    }
  }

  /** Why there is no room for work that is not here yet. */
  crowded(): string | undefined {
    if (this.freeBytes === undefined || this.freeBytes >= ROOM_BYTES) return undefined;
    return `那边磁盘只剩 ${Math.floor(this.freeBytes / 1024 ** 3)} GB`;
  }

  private reason(): string | undefined {
    if (this.lowDisk) return '磁盘空间不足 2 GB';
    if (this.probeFailures >= PROBE_FAILURES) return '模型接口连不上';
    if (this.deafSince !== undefined && this.now() - this.deafSince >= DEAF_MS) return '收不到飞书消息';
    return undefined;
  }

  private async probe(): Promise<boolean> {
    if (!this.deps.probe) return true;
    try {
      const reply = await (this.deps.fetch ?? fetch)(this.deps.probe, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
      return reply.status !== 403;
    } catch {
      return false;
    }
  }

  private async free(): Promise<number | undefined> {
    try {
      if (this.deps.freeBytes) return await this.deps.freeBytes();
      const { bavail, bsize } = await statfs(this.deps.dir);
      return bavail * bsize;
    } catch {
      return undefined;
    }
  }
}
