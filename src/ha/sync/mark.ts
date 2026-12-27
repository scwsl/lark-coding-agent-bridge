import { readFileSync } from 'node:fs';
import { writeFileAtomic } from '../../platform/atomic-write';

/**
 * `ha-synced.json`, on both machines: up to when the standby has everything.
 * `ready`: it has had all of the files at least once, not only the state —
 * before that it could answer, but would know nothing.
 */
export class SyncMark {
  private value: { at?: number; ready: boolean } = { ready: false };

  constructor(private readonly path: string) {
    try {
      const { at, ready } = JSON.parse(readFileSync(path, 'utf8')) as { at?: unknown; ready?: unknown };
      this.value = { ...(typeof at === 'number' ? { at } : {}), ready: ready === true };
    } catch {
      // Never synced.
    }
  }

  get at(): number | undefined {
    return this.value.at;
  }

  get ready(): boolean {
    return this.value.ready;
  }

  async set(at: number, ready: boolean): Promise<void> {
    // Having had it all once stays true; what is missing since is what `at` is for.
    this.value = { at, ready: ready || this.value.ready };
    await writeFileAtomic(this.path, JSON.stringify(this.value), { mode: 0o600 });
  }
}
