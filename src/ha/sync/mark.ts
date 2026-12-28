import { readFileSync } from 'node:fs';
import { writeFileAtomic } from '../../platform/atomic-write';

/**
 * `ha-synced.json`, on both machines: up to when the standby has everything.
 * `ready`: it has had all of the files at least once, not only the state —
 * before that it could answer, but would know nothing. `old`: so many files
 * that nobody has touched for days are still on their way.
 */
export class SyncMark {
  private value: { at?: number; ready: boolean; old?: number } = { ready: false };

  constructor(private readonly path: string) {
    try {
      const { at, ready, old } = JSON.parse(readFileSync(path, 'utf8')) as { at?: unknown; ready?: unknown; old?: unknown };
      this.value = { ...(typeof at === 'number' ? { at } : {}), ready: ready === true, ...(typeof old === 'number' ? { old } : {}) };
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

  get old(): number | undefined {
    return this.value.old;
  }

  async set(at: number, ready: boolean, old?: number): Promise<void> {
    // Having had it all once stays true; what is missing since is what `at` is for.
    this.value = { at, ready: ready || this.value.ready, ...(old === undefined ? {} : { old }) };
    await writeFileAtomic(this.path, JSON.stringify(this.value), { mode: 0o600 });
  }
}
