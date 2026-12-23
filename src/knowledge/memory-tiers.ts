import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MemoryEntry } from './store';

/**
 * Which of the profile's memories ride along in every conversation and which
 * wait until a message calls for them (主人 2026-12-23).
 *
 * All of them used to compete for one budget, newest first. 课堂精练 adds
 * lessons every night, so within two days a new convention was pushed out,
 * and nothing searched for what was dropped: 4 of 222 conventions were left.
 *
 * Now a convention is either resident (always injected) or on demand, and
 * lessons are always on demand. What is not injected is searched with every
 * message (`findRelevantNotes`), so an entry is always one or the other.
 */

/** Lessons from 课堂精练's 错题本 start with this. */
export const LESSON_PREFIX = '【教训】';

/** `{"resident": ["<id>", …], "onDemand": {"<id>": ["<trigger>", …], …}}`, kept by 课堂精练 (`dream/memory-tiering`). */
export const MEMORY_TIERS_FILE = 'notes/global/_memory-tiers.json';

/** Budget of the resident conventions; past it the rest becomes searchable instead. */
export const RESIDENT_MAX_CHARS = 16_000;

const ID_RE = /^[0-9a-f]{6}$/;

export interface MemoryTiers {
  resident: readonly string[];
  /** Each on-demand convention with its triggers: words a message that needs it would contain (lower case). */
  onDemand: Readonly<Record<string, readonly string[]>>;
}

export interface SplitMemories {
  /** Injected in every conversation, in file order. */
  resident: MemoryEntry[];
  /** Everything else (on-demand conventions, lessons, residents past the budget), in file order: found by search. */
  searchable: MemoryEntry[];
  /** Conventions meant to be resident that did not fit. */
  overflow: number;
}

export function isLesson(entry: Pick<MemoryEntry, 'text'>): boolean {
  return entry.text.startsWith(LESSON_PREFIX);
}

/** The tiers file under a knowledge directory; empty when missing or unreadable. */
export async function readMemoryTiers(dir: string): Promise<MemoryTiers> {
  try {
    const raw = JSON.parse(await readFile(join(dir, ...MEMORY_TIERS_FILE.split('/')), 'utf8')) as Record<string, unknown>;
    return { resident: ids(raw.resident), onDemand: triggers(raw.onDemand) };
  } catch {
    return { resident: [], onDemand: {} };
  }
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && ID_RE.test(id)) : [];
}

function triggers(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(([id]) => ID_RE.test(id))
      .map(([id, words]) => [id, Array.isArray(words) ? words.filter((word): word is string => typeof word === 'string' && word.length > 0) : []]),
  );
}

/**
 * A convention no one has tiered yet counts as resident, and first in line
 * (newest first): what the owner just added must work in the next message.
 */
export function splitMemories(entries: readonly MemoryEntry[], tiers: MemoryTiers, maxChars: number = RESIDENT_MAX_CHARS): SplitMemories {
  const tiered = new Set(tiers.resident);
  const wanted = entries.filter((entry) => !isLesson(entry) && !Object.hasOwn(tiers.onDemand, entry.id));
  const line = [...wanted.filter((entry) => !tiered.has(entry.id)).reverse(), ...wanted.filter((entry) => tiered.has(entry.id))];
  const kept = new Set<string>();
  let used = 0;
  for (const entry of line) {
    if (used + entry.text.length > maxChars) continue;
    kept.add(entry.id);
    used += entry.text.length;
  }
  return {
    resident: entries.filter((entry) => kept.has(entry.id)),
    searchable: entries.filter((entry) => !kept.has(entry.id)),
    overflow: wanted.length - kept.size,
  };
}
