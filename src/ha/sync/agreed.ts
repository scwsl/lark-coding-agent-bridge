import { mkdirSync, readFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../../platform/atomic-write';
import { sameEntry, type Entry } from './tree';

/**
 * What both machines had when they were last the same, per file: the only way
 * to tell which of two different copies has been changed, and a deleted file
 * from a new one. Kept as a journal, since a few entries out of many thousands
 * change every few seconds.
 */
export class Agreed {
  private readonly entries = new Map<string, Entry>();
  private unsaved: string[] = [];
  private lines = 0;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    let text = '';
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const [name, entry] = JSON.parse(line) as [string, Entry | null];
        if (entry) this.entries.set(name, entry);
        else this.entries.delete(name);
        this.lines++;
      } catch {
        // Cut off in the middle of a write: that file is simply compared again.
      }
    }
    // A cut-off line must not swallow the next one.
    if (text && !text.endsWith('\n')) this.unsaved.push('');
  }

  get size(): number {
    return this.entries.size;
  }

  get(path: string): Entry | undefined {
    return this.entries.get(path);
  }

  paths(): IterableIterator<string> {
    return this.entries.keys();
  }

  set(path: string, entry: Entry | undefined): void {
    if (sameEntry(this.entries.get(path), entry)) return;
    if (entry) this.entries.set(path, entry);
    else this.entries.delete(path);
    this.unsaved.push(JSON.stringify([path, entry ?? null]));
  }

  save(): Promise<void> {
    this.saving = this.saving
      .catch(() => {})
      .then(async () => {
        if (this.unsaved.length === 0) return;
        const lines = this.unsaved;
        this.unsaved = [];
        this.lines += lines.length;
        if (this.lines > 2 * this.entries.size + 5_000) {
          await writeFileAtomic(this.path, [...this.entries].map((line) => `${JSON.stringify(line)}\n`).join(''), { mode: 0o600 });
          this.lines = this.entries.size;
        } else {
          await appendFile(this.path, lines.map((line) => `${line}\n`).join(''), { mode: 0o600 });
        }
      });
    return this.saving;
  }
}
