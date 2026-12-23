import type { MemoryEntry, KnowledgeStore } from './store';
import { isLesson, readMemoryTiers, splitMemories, type MemoryTiers } from './memory-tiers';
import { pickSnippets, rankEntries, type NoteEntry } from './snippets';
import { terms, type QueryWeights } from './terms';

/**
 * The conventions and lessons that are not injected in every conversation
 * (`./memory-tiers`), looked up for each message in a pool of their own, so a
 * rule never competes with a note entry for a place, nor the other way round.
 *
 * A convention is mostly found by its triggers: people ask 「画张架构图」, the
 * convention says 「用 diagram-design 出图时」, and no word is shared. A message
 * that starts a workflow (`/deploy`, a release evaluation) gets every
 * convention of that workflow, a dozen or more: they are meant to be followed
 * together, and each goes out once per conversation. Words in common alone
 * only count when the match is unmistakable; that is also the one way to a
 * lesson, which has no triggers.
 */

/** One convention or lesson that bears on the message. `key` is `memory#<id>` (never a note's name: those have a `/`). */
export interface RelevantRule {
  key: string;
  id: string;
  kind: '约定' | '教训';
  text: string;
  score: number;
}

const MEMORY_NOTE = { name: 'memory', path: '' } as NoteEntry['note'];

/** Conventions a trigger calls for, with one message at most: the largest workflow has 18 of them, 3,900 characters. */
export const MAX_TRIGGERED = 24;
const MAX_TRIGGERED_BYTES = 15_000;
/** Conventions, and lessons, found by their words alone. A convention missed is a rule broken; a lesson missed is a hint less. */
export const MAX_CONVENTIONS = 3;
export const MAX_LESSONS = 1;
const MAX_RULE_BYTES = 3_000;
/** Without a trigger, below this a rule shares words with the message, not its subject (offline eval 2026-12-23, `kb-review-1223/rules-eval.mts`). */
export const RULE_MIN_SCORE = 24;
/** Distinct words shared: rules are long, two in common is chance. */
const RULE_MIN_TERMS = 3;
/** What each trigger found in the message adds to a convention's score, by its length: 「南通发布」 says more than 「发布」. */
const TRIGGER_BASE = 10;
const TRIGGER_PER_CHAR = 2;
const TRIGGER_MAX = 30;

export interface FindRulesOptions {
  /** Conventions, and lessons, found by their words alone; those a trigger calls for come on top. */
  maxConventions?: number;
  maxLessons?: number;
  /** A match by words alone must score at least this. */
  minScore?: number;
  minTerms?: number;
  /** `memory#<id>` of the rules this conversation already holds. */
  exclude?: ReadonlySet<string>;
}

/** `text` is the message itself (triggers are looked up in it), `query` its words as searched. */
export async function findRules(store: KnowledgeStore, text: string, query: QueryWeights, options: FindRulesOptions = {}): Promise<RelevantRule[]> {
  if (query.size === 0) return [];
  const [entries, tiers] = await Promise.all([store.listMemories({ kind: 'profile' }), readMemoryTiers(store.dir)]);
  return rankRules(splitMemories(entries, tiers).searchable, tiers.onDemand, text, query, options);
}

export function rankRules(
  searchable: readonly MemoryEntry[],
  triggers: MemoryTiers['onDemand'],
  text: string,
  query: QueryWeights,
  options: FindRulesOptions = {},
): RelevantRule[] {
  const byWords = new Map(
    rankEntries(searchable.map(indexed), query, () => 1, 0, { minTerms: 1, minShareOfBest: 0 }).map((hit) => [hit.entry.id, hit]),
  );
  const minScore = options.minScore ?? RULE_MIN_SCORE;
  // Again with the usual conditions: what matches by its words alone.
  const alone = new Set(rankEntries(searchable.map(indexed), query, () => 1, minScore, { minTerms: options.minTerms ?? RULE_MIN_TERMS }).map((hit) => hit.entry.id));
  const sentences = text.toLowerCase().split(SENTENCE_END);
  const triggered: RankedRule[] = [];
  const worded: RankedRule[] = [];
  for (const entry of searchable) {
    const called = triggerScore(triggers[entry.id] ?? [], sentences);
    if (called === 0 && !alone.has(entry.id)) continue;
    (called > 0 ? triggered : worded).push({ entry: indexed(entry), score: called + (byWords.get(entry.id)?.score ?? 0) });
  }
  const lessons = new Set(searchable.filter(isLesson).map((entry) => entry.id));
  const pick = (kind: RelevantRule['kind'], hits: RankedRule[], max: number, maxBytes: number): RelevantRule[] =>
    pickSnippets(
      hits.filter((hit) => lessons.has(hit.entry.id) === (kind === '教训')).sort((x, y) => y.score - x.score),
      { max, maxPerNote: max, maxBytes, ...(options.exclude ? { exclude: options.exclude } : {}) },
    ).map(({ key, id, text: body, score }) => ({ key, id, kind, text: body, score }));
  return [
    ...pick('约定', triggered, MAX_TRIGGERED, MAX_TRIGGERED_BYTES),
    ...pick('约定', worded, options.maxConventions ?? MAX_CONVENTIONS, MAX_RULE_BYTES),
    ...pick('教训', worded, options.maxLessons ?? MAX_LESSONS, MAX_RULE_BYTES),
  ];
}

interface RankedRule {
  entry: NoteEntry;
  score: number;
}

/** Triggers found in the message (lower case), each worth more the longer it is; 0 when none is. */
function triggerScore(words: readonly string[], sentences: readonly string[]): number {
  let score = 0;
  for (const word of words) if (sentences.some((sentence) => mentions(sentence, word))) score += TRIGGER_BASE + TRIGGER_PER_CHAR * word.length;
  return Math.min(score, TRIGGER_MAX);
}

const SENTENCE_END = /[。！？；!?;\n]/;
const FOUR_HAN = /^(\p{Script=Han}{2})(\p{Script=Han}{2})$/u;

/**
 * Whether the sentence has every part of the trigger, in any order: people
 * turn words round and put others between them. Parts are separated by spaces
 * (「升级 python」 is in 「把 Python 升级一下」); four Chinese characters are two
 * parts (「效果评估」 is in 「评估下效果」).
 */
function mentions(sentence: string, trigger: string): boolean {
  return trigger
    .split(/\s+/)
    .flatMap((part) => part.match(FOUR_HAN)?.slice(1) ?? [part])
    .every((part) => hasWord(sentence, part));
}

/** A Latin word has to stand on its own (`ci` is not in `cici`, `/deploy` is in `antelope:deploy`); a Chinese one may sit anywhere. */
function hasWord(sentence: string, word: string): boolean {
  const bare = word.replace(/^\//, '');
  if (!bare) return false;
  for (let at = sentence.indexOf(bare); at !== -1; at = sentence.indexOf(bare, at + 1)) {
    const before = sentence[at - 1] ?? '';
    const after = sentence[at + bare.length] ?? '';
    if ((!LATIN.test(bare[0]!) || !LATIN.test(before)) && (!LATIN.test(bare.at(-1)!) || !LATIN.test(after))) return true;
  }
  return false;
}

const LATIN = /[a-z0-9]/;

const cache = new Map<string, NoteEntry>();

/** An entry with its words counted; kept as long as its text stays the same. */
function indexed(entry: MemoryEntry): NoteEntry {
  const hit = cache.get(entry.id);
  if (hit && hit.text === entry.text) return hit;
  const words = terms(entry.text);
  const tf = new Map<string, number>();
  for (const word of words) tf.set(word, (tf.get(word) ?? 0) + 1);
  // A lesson is something that happened once, as a note's case is.
  const doc: NoteEntry = { note: MEMORY_NOTE, id: entry.id, text: entry.text, section: isLesson(entry) ? 'case' : 'rule', tf, length: words.length };
  if (cache.size > 5_000) cache.clear();
  cache.set(entry.id, doc);
  return doc;
}
