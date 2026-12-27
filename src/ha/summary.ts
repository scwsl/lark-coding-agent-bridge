import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';

/**
 * 摘要: what the machine on duty did since the other one last had a copy of
 * its state. Carried on the board while the two cannot talk directly, so that
 * whoever takes over neither fires a job again nor answers a message twice —
 * the little that matters when everything else is out of reach.
 */
export interface DutySummary {
  at: number;
  /** Every job with its next slot, `null` when it will not run again. Left out when the list could not be read. */
  jobs?: Record<string, number | null>;
  /** Messages taken in since the last copy and no longer worked on. */
  taken: string[];
  /** Turns in progress: their messages are left for the other machine to pick up. */
  runs: Array<{ scope: string; messageId: string; startedAt: number }>;
}

/** Newest ones win: older messages were copied over, or are too old to come up again. */
const MAX_TAKEN = 200;

type Json = Record<string, unknown>;

/** Reads what the bridge keeps on disk anyway; `since`: when the other machine's copy was last complete. */
export function dutySummary(profileDir: string, since: number, now: number = Date.now()): DutySummary {
  const jobs = read(join(profileDir, 'jobs.json'))?.jobs as Record<string, Json> | undefined;
  const runs = Object.values(read(join(profileDir, 'runs.json')) ?? {}) as Json[];
  const intake = read(join(profileDir, 'intake.json')) ?? {};
  const running = runs.map((r) => ({ scope: String(r.scope), messageId: String(r.originMessageId), startedAt: Number(r.startedAt) }));
  const busy = new Set(running.map((r) => r.messageId));
  return {
    at: now,
    ...(jobs
      ? { jobs: Object.fromEntries(Object.entries(jobs).map(([id, job]) => [id, job.enabled && typeof job.nextRunAt === 'number' ? job.nextRunAt : null])) }
      : {}),
    taken: Object.entries((intake.taken ?? {}) as Record<string, number>)
      .filter(([id, at]) => at >= since && !busy.has(id))
      .map(([id]) => id)
      .slice(-MAX_TAKEN),
    runs: running,
  };
}

/** Brings this machine's copy up to what the summary says. Only ever moves things forward. */
export async function applySummary(profileDir: string, summary: DutySummary): Promise<void> {
  const { jobs: theirs } = summary;
  if (theirs) {
    await update(join(profileDir, 'jobs.json'), (file) => {
      let changed = false;
      for (const [id, job] of Object.entries((file.jobs ?? {}) as Record<string, Json>)) {
        if (!job.enabled || Number(job.createdAt) > summary.at) continue;
        const next = theirs[id] ?? null;
        // Paused there, or a one-shot that is done and gone: it must not run again from an older copy.
        if (next === null) job.enabled = false;
        else if (typeof job.nextRunAt === 'number' && job.nextRunAt < next) job.nextRunAt = next;
        else continue;
        changed = true;
      }
      return changed;
    });
  }
  await update(join(profileDir, 'intake.json'), (file) => {
    const taken = (file.taken ??= {}) as Record<string, number>;
    const missing = summary.taken.filter((id) => !(id in taken));
    for (const id of missing) taken[id] = summary.at;
    return missing.length > 0;
  });
}

export function parseSummary(text: string | undefined): DutySummary | undefined {
  if (!text) return undefined;
  try {
    const { at, jobs, taken, runs } = JSON.parse(text) as Partial<DutySummary>;
    if (typeof at !== 'number') return undefined;
    return {
      at,
      ...(jobs ? { jobs } : {}),
      taken: (taken ?? []).filter((id) => typeof id === 'string'),
      runs: (runs ?? []).filter((r) => typeof r?.messageId === 'string'),
    };
  } catch {
    return undefined;
  }
}

/** Synchronous because a renewal must not wait; a few small files. */
function read(path: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

async function update(path: string, change: (file: Json) => boolean): Promise<void> {
  let file: Json = {};
  try {
    file = JSON.parse(await readFile(path, 'utf8')) as Json;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (change(file)) await writeFileAtomic(path, JSON.stringify(file), { mode: 0o600 });
}
