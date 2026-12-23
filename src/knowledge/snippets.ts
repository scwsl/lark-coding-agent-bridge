import type { NoteFile } from './store';
import { terms, type QueryWeights } from './terms';

/**
 * Single entries of the notes (`- [a1b2c3] …` lines), ranked against a
 * question so the best few can be put in front of the agent word for word.
 *
 * A list of note names was ignored nineteen times out of twenty: reading a
 * note costs a tool call, and the name alone rarely says it holds the answer.
 * The entry itself does — a rule or a case is one or two sentences.
 */

export type EntrySection = 'rule' | 'case' | 'other';

export interface NoteEntry {
  note: NoteFile;
  id: string;
  /** The entry's text, without the trailing `‹source ids›`. */
  text: string;
  section: EntrySection;
  tf: Map<string, number>;
  length: number;
}

/** One entry chosen to push: `key` is `<note>#<id>`, unique across the knowledge base. */
export interface Snippet {
  key: string;
  note: string;
  id: string;
  text: string;
  score: number;
}

const ENTRY_LINE = /^-\s*\[([0-9a-f]{6})\]\s*(.+)$/;
const SOURCES_TAIL = /\s*‹[^›]*›\s*$/;

/** The entries of one note, in order, each knowing the section (`## 规则…` / `## 案例`) it sits under. */
export function parseEntries(note: NoteFile, body: string): NoteEntry[] {
  const out: NoteEntry[] = [];
  let section: EntrySection = 'other';
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    const heading = /^##\s+(.+)$/.exec(line)?.[1];
    if (heading !== undefined) {
      section = /案例|case/i.test(heading) ? 'case' : /规则|机制|rule/i.test(heading) ? 'rule' : 'other';
      continue;
    }
    const match = ENTRY_LINE.exec(line);
    if (!match) continue;
    const text = match[2]!.replace(SOURCES_TAIL, '').trim();
    if (!text) continue;
    const words = terms(text);
    const tf = new Map<string, number>();
    for (const word of words) tf.set(word, (tf.get(word) ?? 0) + 1);
    out.push({ note, id: match[1]!, text, section, tf, length: words.length });
  }
  return out;
}

const K1 = 1.2;
const B = 0.75;
/**
 * An entry that matches only a word or two of the question is a coincidence, not an answer
 * (offline eval 2026-12-09 over 91 past turns: 9 → 12 pushes ~12% less, mostly weak matches of short questions, for 2 hits fewer).
 */
export const ENTRY_MIN_SCORE = 12;
/** An entry must share at least this many distinct words with the question. */
const ENTRY_MIN_TERMS = 2;
/** Entries far weaker than the best one are noise next to it. */
const ENTRY_MIN_SHARE_OF_BEST = 0.5;
/**
 * How much an entry's note being on topic counts: an entry of a note that
 * did not match the question at all keeps this share of its own score.
 */
const OFF_TOPIC_NOTE_FACTOR = 0.45;
/** Rules say what to do; cases say what happened once. */
const CASE_FACTOR = 0.9;

export interface RankEntriesOptions {
  /** Distinct question words an entry must share (default 2). */
  minTerms?: number;
  /** Entries below this share of the best one are dropped (default 0.5; 0 keeps all). */
  minShareOfBest?: number;
}

/**
 * Entries scoring above the bar, best first. `noteShare(name)` is how well
 * the entry's note matched the question, from 0 (not at all) to 1 (the best).
 */
export function rankEntries(
  entries: readonly NoteEntry[],
  query: QueryWeights,
  noteShare: (name: string) => number = () => 0,
  minScore: number = ENTRY_MIN_SCORE,
  options: RankEntriesOptions = {},
): Array<{ entry: NoteEntry; score: number }> {
  const minTerms = options.minTerms ?? ENTRY_MIN_TERMS;
  const minShareOfBest = options.minShareOfBest ?? ENTRY_MIN_SHARE_OF_BEST;
  if (entries.length === 0 || query.size === 0) return [];
  const avg = entries.reduce((sum, entry) => sum + entry.length, 0) / entries.length || 1;
  const df = new Map<string, number>();
  for (const term of query.keys()) df.set(term, 0);
  for (const entry of entries) {
    for (const term of entry.tf.keys()) {
      const n = df.get(term);
      if (n !== undefined) df.set(term, n + 1);
    }
  }
  const scored: Array<{ entry: NoteEntry; score: number }> = [];
  for (const entry of entries) {
    let score = 0;
    let matched = 0;
    for (const [term, weight] of query) {
      const tf = entry.tf.get(term);
      if (!tf) continue;
      matched++;
      const n = df.get(term)!;
      const idf = Math.log(1 + (entries.length - n + 0.5) / (n + 0.5));
      score += (weight * idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * entry.length) / avg));
    }
    if (matched < minTerms) continue;
    const share = Math.max(0, Math.min(1, noteShare(entry.note.name)));
    score *= OFF_TOPIC_NOTE_FACTOR + (1 - OFF_TOPIC_NOTE_FACTOR) * share;
    if (entry.section === 'case') score *= CASE_FACTOR;
    if (score >= minScore) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  return scored.filter((hit) => hit.score >= top * minShareOfBest);
}

export interface PickSnippetsOptions {
  /** At most this many entries. */
  max?: number;
  /** Their texts together at most this many bytes (UTF-8). */
  maxBytes?: number;
  /** Entries already pushed in this conversation (`<note>#<id>`): not again. */
  exclude?: ReadonlySet<string>;
  /** At most this many entries of one note (default 2). */
  maxPerNote?: number;
}

export const DEFAULT_MAX_SNIPPETS = 3;
/** About 800 tokens of Chinese. */
export const DEFAULT_MAX_SNIPPET_BYTES = 2_560;
/** One long entry may not take the whole budget. */
const MAX_ONE_SNIPPET_BYTES = 1_100;
/** At most this many entries from one note: the rest of it is a read away. */
const MAX_PER_NOTE = 2;

/** The best entries that fit, skipping those already pushed. */
export function pickSnippets(
  ranked: ReadonlyArray<{ entry: NoteEntry; score: number }>,
  options: PickSnippetsOptions = {},
): Snippet[] {
  const max = options.max ?? DEFAULT_MAX_SNIPPETS;
  const maxPerNote = options.maxPerNote ?? MAX_PER_NOTE;
  let budget = options.maxBytes ?? DEFAULT_MAX_SNIPPET_BYTES;
  const perNote = new Map<string, number>();
  const seen = new Set<string>();
  const out: Snippet[] = [];
  for (const { entry, score } of ranked) {
    if (out.length >= max) break;
    const key = `${entry.note.name}#${entry.id}`;
    if (seen.has(key) || options.exclude?.has(key)) continue;
    if ((perNote.get(entry.note.name) ?? 0) >= maxPerNote) continue;
    const text = clipBytes(entry.text, MAX_ONE_SNIPPET_BYTES);
    const bytes = Buffer.byteLength(text);
    if (bytes > budget) continue;
    budget -= bytes;
    seen.add(key);
    perNote.set(entry.note.name, (perNote.get(entry.note.name) ?? 0) + 1);
    out.push({ key, note: entry.note.name, id: entry.id, text, score: Math.round(score * 10) / 10 });
  }
  return out;
}

/** `text` cut to at most `max` bytes at a character boundary, `…` marking the cut. */
export function clipBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let out = '';
  let bytes = Buffer.byteLength('…');
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > max) break;
    out += char;
    bytes += size;
  }
  return `${out}…`;
}
