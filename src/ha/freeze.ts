import { isAlive, listDescendants, signalAll } from '../agent/process-tree';

/**
 * While it is unclear who is on duty, nothing that acts for the bot may go on
 * either, whether the bridge started it or launchd did: an agent halfway through a task does not ask the gate.
 * Stopped processes carry on where they were once duty is confirmed, and do
 * not get another instruction in when it is lost.
 */
export class Freezer {
  private readonly stopped = new Set<number>();

  constructor(
    /** What is needed to find out who is on duty: the tunnels. */
    private readonly spare: () => ReadonlyArray<number | undefined>,
    /** Not started by the bridge: stopped themselves, not only what is below them. */
    private readonly others: () => readonly number[] = () => [],
    private readonly root: number = process.pid,
  ) {}

  freeze(): void {
    // Again until nothing is new: a process may start another between being listed and being stopped.
    for (let pass = 0; pass < 5; pass++) {
      const spared = new Set(this.spare());
      const all = [...listDescendants(this.root), ...this.others().flatMap((pid) => [pid, ...listDescendants(pid)])];
      const fresh = all.filter((pid) => !this.stopped.has(pid) && !spared.has(pid) && isAlive(pid));
      if (fresh.length === 0) return;
      signalAll(fresh, 'SIGSTOP');
      for (const pid of fresh) this.stopped.add(pid);
    }
  }

  thaw(): void {
    signalAll([...this.stopped], 'SIGCONT');
    this.stopped.clear();
  }

  /** The other machine is acting: end it all without a chance to finish anything. */
  kill(): void {
    this.freeze();
    signalAll([...this.stopped], 'SIGKILL');
    this.stopped.clear();
  }
}
