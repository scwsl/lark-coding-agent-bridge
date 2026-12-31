import { readFile, stat } from 'node:fs/promises';
import type { KnowledgeBudget } from './budget';
import { noteCandidates, type NoteCandidates } from './inject';
import { findRules, type FindRulesOptions, type RelevantRule } from './memory-search';
import { DEFAULT_MAX_SNIPPETS, parseEntries, pickSnippets, rankEntries, type NoteEntry, type Snippet } from './snippets';
import type { KnowledgeStore, NoteFile } from './store';
import type { QueryPart } from './query';
import { loadSynonyms, queryWeights, terms, type QueryWeights } from './terms';

export { terms } from './terms';

/**
 * The notes most likely to bear on one message, found by matching its words
 * against each note's name and body (BM25) — the index ranks notes by how much
 * they were read, never by what is being asked now.
 *
 * Kept out of the index on purpose: the index is versioned so that a
 * conversation already holding it gets a stub, and a part that changed with
 * every message would resend the whole block every time.
 */
export interface RelevantNotes {
  /** Where the notes live: note `x/y` is `<notesDir>/x/y.md`. */
  notesDir?: string;
  /** Best match first. */
  notes: string[];
  /** The best single entries, word for word (at most a few, only those above the bar). */
  snippets?: Snippet[];
  /** Conventions and lessons of the profile that bear on the message and are not injected with every conversation. */
  rules?: RelevantRule[];
}

export interface FindRelevantNotesInput {
  store: KnowledgeStore;
  scopeId: string;
  /** What is being asked: the message text (a scheduled job's prompt). */
  query: string;
  /** Text searched along with it, counted less (`retrievalQuery`: a quote, the previous questions). */
  context?: readonly QueryPart[];
  limit?: number;
  /** The owner's own private chat: `notes/global-owner/` may match too. */
  ownerPrivate?: boolean;
  /** Entries (`<note>#<id>`) this conversation was already given: not pushed again. */
  exclude?: ReadonlySet<string>;
  /** At most this many entries pushed (default 3; 0: names only). */
  maxSnippets?: number;
  /** Their texts together at most this many bytes. */
  maxSnippetBytes?: number;
  /** An entry must score at least this (default `ENTRY_MIN_SCORE`): mid-turn pushes ask for more. */
  minSnippetScore?: number;
  /** Notes counted as fully on topic whatever the words say (the knowledge bound to the skill being used). */
  boostNotes?: ReadonlySet<string>;
  /**
   * At least this many entries of the best-matching note, whatever their score
   * — for an explicit search (`kbq`). The bar is set for whole messages: a search
   * of two or three words cannot reach it even when the note it names ranks first.
   */
  leadNoteSnippets?: number;
  /** How many conventions and lessons of the profile, and their bar; `false`: none. */
  rules?: Omit<FindRulesOptions, 'exclude'> | false;
  /** `noteCandidates` of this chat, when the caller already lists them. */
  candidates?: Promise<NoteCandidates>;
  /** How long the notes may take; past it only the conventions and lessons are returned. */
  budget?: KnowledgeBudget;
}

const DEFAULT_LIMIT = 8;
/** Below this a match is a word or two in common, not a topic in common. */
const MIN_SCORE = 6;
/** A match far weaker than the best one is noise next to it. */
const MIN_SHARE_OF_BEST = 0.35;
/** A lead note's entry far weaker than its best one is not worth showing. */
const LEAD_MIN_SHARE_OF_BEST = 0.5;
/** Words in a note's name or first heading say what it is about: counted this many times over. */
const TITLE_WEIGHT = 3;
const MAX_QUERY_CHARS = 4_000;
const K1 = 1.2;
const B = 0.75;

export async function findRelevantNotes(input: FindRelevantNotesInput): Promise<RelevantNotes | undefined> {
  const synonyms = await loadSynonyms(input.store.dir);
  const query = queryWeights(input.query.slice(0, MAX_QUERY_CHARS), synonyms);
  for (const part of input.context ?? []) {
    const weight = Math.max(0, Math.min(1, part.weight));
    for (const [term, w] of queryWeights(part.text.slice(0, MAX_QUERY_CHARS), synonyms)) {
      if ((query.get(term) ?? 0) < w * weight) query.set(term, w * weight);
    }
  }
  if (query.size === 0) return undefined;
  const [found, rules] = await Promise.all([
    input.budget ? input.budget.within(findNotes(input, query)) : findNotes(input, query),
    input.rules === false
      ? []
      : findRules(input.store, input.query.slice(0, MAX_QUERY_CHARS), query, { ...input.rules, ...(input.exclude ? { exclude: input.exclude } : {}) }).catch(() => []),
  ]);
  if (rules.length === 0) return found;
  return { ...(found ?? { notes: [] }), rules };
}

async function findNotes(input: FindRelevantNotesInput, query: QueryWeights): Promise<RelevantNotes | undefined> {
  const candidates = await (input.candidates ?? noteCandidates(input.store, input.scopeId, { ownerPrivate: input.ownerPrivate }));
  const notes = [...candidates.own, ...candidates.global, ...candidates.external];
  if (notes.length === 0) return undefined;
  const docs = (await Promise.all(notes.map(loadDoc))).filter((doc): doc is Doc => doc !== undefined);
  const ranked = rankDocs(docs, query);
  const best = ranked.slice(0, input.limit ?? DEFAULT_LIMIT);
  const maxSnippets = input.maxSnippets ?? DEFAULT_MAX_SNIPPETS;
  let snippets: Snippet[] = [];
  if (maxSnippets > 0) {
    const top = ranked[0]?.score ?? 0;
    const share = new Map(ranked.map((hit) => [hit.note.name, top > 0 ? hit.score / top : 0]));
    const boost = input.boostNotes;
    const noteShare = (name: string): number => (boost?.has(name) ? 1 : (share.get(name) ?? 0));
    const entries = docs.flatMap((doc) => doc.entries);
    let hits = rankEntries(entries, query, noteShare, input.minSnippetScore);
    const lead = leadEntries(entries, query, noteShare, ranked[0]?.note.name, input.leadNoteSnippets ?? 0);
    if (lead.length > 0) {
      const leading = new Set(lead.map((hit) => hit.entry));
      hits = [...lead, ...hits.filter((hit) => !leading.has(hit.entry))];
    }
    snippets = pickSnippets(hits, {
      max: maxSnippets,
      ...(input.maxSnippetBytes !== undefined ? { maxBytes: input.maxSnippetBytes } : {}),
      ...(input.exclude ? { exclude: input.exclude } : {}),
    });
    if (lead.length > 0) snippets.sort((a, b) => b.score - a.score);
  }
  if (best.length === 0 && snippets.length === 0) return undefined;
  const dir = commonDir([...best.map((hit) => hit.note), ...snippets.map((snippet) => noteOf(docs, snippet.note))].filter(
    (note): note is NoteFile => note !== undefined,
  ));
  return {
    ...(dir ? { notesDir: dir } : {}),
    notes: best.map((hit) => (dir ? hit.note.name : hit.note.path)),
    ...(snippets.length > 0
      ? { snippets: dir ? snippets : snippets.map((snippet) => ({ ...snippet, note: noteOf(docs, snippet.note)?.path ?? snippet.note })) }
      : {}),
  };
}

/** What a search hands over word for word, as the ledger and the push log know it: `memory#<id>`, then `<note>#<id>`. */
export function pushedKeys(result: RelevantNotes | undefined): string[] {
  return [...(result?.rules ?? []), ...(result?.snippets ?? [])].map((item) => item.key);
}

/**
 * The best `count` entries of note `name` sharing at least one word with the
 * question, scored like all others (same word weights across the whole library).
 */
function leadEntries(
  entries: readonly NoteEntry[],
  query: QueryWeights,
  noteShare: (name: string) => number,
  name: string | undefined,
  count: number,
): Array<{ entry: NoteEntry; score: number }> {
  if (count <= 0 || !name) return [];
  const own = rankEntries(entries, query, noteShare, 0, { minTerms: 1, minShareOfBest: 0 }).filter((hit) => hit.entry.note.name === name);
  const best = own[0]?.score ?? 0;
  return own.filter((hit) => hit.score >= best * LEAD_MIN_SHARE_OF_BEST).slice(0, count);
}

function noteOf(docs: readonly Doc[], name: string): NoteFile | undefined {
  return docs.find((doc) => doc.note.name === name)?.note;
}

interface Doc {
  note: NoteFile;
  tf: Map<string, number>;
  length: number;
  entries: NoteEntry[];
}

/** Notes scoring above the bar, best first. */
export function rankDocs(docs: readonly Doc[], query: readonly string[] | QueryWeights): Array<{ note: NoteFile; score: number }> {
  if (docs.length === 0) return [];
  const weights: QueryWeights = Array.isArray(query) ? new Map(query.map((term) => [term, 1])) : (query as QueryWeights);
  const avg = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const term of weights.keys()) df.set(term, docs.filter((doc) => doc.tf.has(term)).length);
  const scored = docs
    .map((doc) => {
      let score = 0;
      for (const [term, weight] of weights) {
        const tf = doc.tf.get(term);
        if (!tf) continue;
        const n = df.get(term)!;
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
        score += (weight * idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * doc.length) / avg));
      }
      return { note: doc.note, score };
    })
    .filter((hit) => hit.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  return scored.filter((hit) => hit.score >= top * MIN_SHARE_OF_BEST);
}

/** A note's term counts, title and keyword-line words weighted, and its entries. */
export function docOf(note: NoteFile, body: string): Doc {
  const tf = new Map<string, number>();
  const add = (term: string, by: number) => tf.set(term, (tf.get(term) ?? 0) + by);
  const bodyTerms = terms(body);
  for (const term of bodyTerms) add(term, 1);
  const topic = note.name.slice(note.name.indexOf('/') + 1);
  const heading = /^#\s+(.+)$/m.exec(body)?.[1] ?? '';
  // A subtopic's 「关键词：」 line names what it covers, as its title does.
  const keywords = /^关键词[：:]\s*(.+)$/m.exec(body)?.[1] ?? '';
  for (const term of new Set(terms(`${topic} ${heading} ${keywords}`))) add(term, TITLE_WEIGHT);
  return { note, tf, length: bodyTerms.length, entries: parseEntries(note, body) };
}

const cache = new Map<string, { mtimeMs: number; size: number; doc: Doc }>();

async function loadDoc(note: NoteFile): Promise<Doc | undefined> {
  try {
    const info = await stat(note.path);
    const hit = cache.get(note.path);
    if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size && hit.doc.note.name === note.name) return hit.doc;
    const doc = docOf(note, await readFile(note.path, 'utf8'));
    cache.set(note.path, { mtimeMs: info.mtimeMs, size: info.size, doc });
    return doc;
  } catch {
    return undefined;
  }
}

function commonDir(notes: readonly NoteFile[]): string | undefined {
  const first = notes[0];
  if (!first) return undefined;
  const suffix = `/${first.name}.md`;
  const dir = first.path.endsWith(suffix) ? first.path.slice(0, -suffix.length) : undefined;
  return dir && notes.every((note) => note.path === `${dir}/${note.name}.md`) ? dir : undefined;
}
