import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '../core/logger';
import { writeFileAtomicSync } from '../platform/atomic-write';
import { dutyState, mayStartWork } from '../runtime/duty';

/** Often enough for a reader to tell a running bridge from one that is gone. */
const REFRESH_MS = 5_000;

const pathIn = (rootDir: string): string => join(rootDir, 'ha-duty');

/**
 * `~/.lark-channel/ha-duty`: whether this machine is on duty, for what runs
 * outside the bridge (`bin/on-duty`): `<on|wait|off> <until> <as of> <machine>`,
 * times in epoch seconds. `on` holds only until `until`: a machine that slept
 * reads an old file before the bridge gets to write a new one.
 */
export class DutyFile {
  private last: { state: string; at: number } | undefined;

  constructor(
    private readonly rootDir: string,
    private readonly machine: string,
    private readonly remainingMs: () => number,
  ) {}

  /** To be called every second. */
  tick(): void {
    const state = mayStartWork() ? 'on' : dutyState() === 'off' ? 'off' : 'wait';
    const at = Date.now();
    if (this.last?.state === state && at - this.last.at < REFRESH_MS) return;
    const seconds = (ms: number) => Math.floor(ms / 1000);
    try {
      writeFileAtomicSync(pathIn(this.rootDir), `${state} ${seconds(at + this.remainingMs())} ${seconds(at)} ${this.machine}\n`);
      this.last = { state, at };
    } catch (err) {
      log.warn('ha', 'duty-file', { err: String(err) });
    }
  }
}

/** Without a second machine there is nothing to ask. */
export function removeDutyFile(rootDir: string): void {
  rmSync(pathIn(rootDir), { force: true });
}
