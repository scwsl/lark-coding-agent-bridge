/** Shorter gaps (a restart, a short sleep, a change of network) are nobody's business. */
const WORTH_SAYING_MS = 30 * 60_000;
/** It has to stay up a moment before that is announced. */
const SETTLED_MS = 2 * 60_000;

export interface PeerWatchDeps {
  /** Why nobody could take over right now; `undefined` when someone could. */
  trouble: () => string | undefined;
  /** This machine is on duty, so the question arises. */
  relevant: () => boolean;
  send: (text: string) => void;
  now?: () => number;
}

/** Tells the owner, once, that there is no stand-in — and that there is one again. */
export class PeerWatch {
  private readonly now: () => number;
  private since: number | undefined;
  private goodSince: number | undefined;
  private said = false;

  constructor(private readonly deps: PeerWatchDeps) {
    this.now = deps.now ?? Date.now;
  }

  tick(): void {
    const now = this.now();
    if (!this.deps.relevant()) {
      // Whatever kept this machine from serving may explain the silence too.
      if (!this.said) this.since = undefined;
      this.goodSince = undefined;
      return;
    }
    const trouble = this.deps.trouble();
    if (trouble) {
      this.goodSince = undefined;
      this.since ??= now;
      if (this.said || now - this.since < WORTH_SAYING_MS) return;
      this.said = true;
      const hint = trouble === '联系不上' ? '\n常见原因：从机关机、没插电又合着盖、重启后没人登录、蒲公英没连上。' : '';
      this.deps.send(`从机已经 ${minutes(now - this.since)} 分钟没法接班（${trouble}）。主机照常工作，只是这段时间没有备份。${hint}`);
      return;
    }
    this.goodSince ??= now;
    if (now - this.goodSince < SETTLED_MS) return;
    if (this.said) this.deps.send(`从机恢复了，可以随时接班（中断约 ${minutes(this.goodSince - (this.since ?? this.goodSince))} 分钟）。`);
    this.said = false;
    this.since = undefined;
  }
}

const minutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));
