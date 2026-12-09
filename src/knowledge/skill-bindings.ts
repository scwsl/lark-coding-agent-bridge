import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeSkillFilesFor } from '../agent/native-skills';
import type { AgentKind } from '../agent/registry';
import { pushTurns, type PushLogRecord } from './push-log';
import { docOf, rankDocs } from './relevance';
import { queryWeights } from './terms';
import { parseSkillHeader, type KnowledgeStore, type NoteFile } from './store';

/**
 * Which knowledge goes with which skill (`notes/global/_skill-bindings.json`):
 * opening a skill pushes the entries of the sub-topics bound to it, so the
 * agent starting a tcpdump gets the tcpdump pitfalls before it trips on them.
 *
 * 课堂精练 rebuilds the file every night from two things: what a skill says
 * it does, matched against the sub-topics' titles and keywords; and what the
 * agent actually read after opening it (the push log's `skill` and `read`
 * records, in the same turn). A hand-kept `manual` section is kept as is and
 * comes first.
 */

export const SKILL_BINDINGS_FILE = 'notes/global/_skill-bindings.json';

export interface SkillInfo {
  name: string;
  description: string;
}

/** Sub-topics bound per skill, at most. */
const MAX_PER_SKILL = 4;
/** Of them, matched from the description, at most. */
const MAX_MATCHED = 3;
/** A description match has to be this clear, and this close to the skill's best one. */
const MIN_MATCH_SCORE = 12;
const MIN_SHARE_OF_BEST = 0.6;
/** Without a word of the skill's name, a match needs this many of its description's words. */
const MIN_MATCHED_TERMS = 4;
/** Turns in which a note was read after the skill was opened, at least. */
const MIN_USES = 2;
/** The layer scopes whose sub-topics can be bound. */
const LAYER_SCOPES = ['global', 'global-owner', 'global-external'];

/** Every skill the agent can open: the bridge's index and the ones the agent CLI lists itself. */
export async function knownSkills(store: KnowledgeStore, kinds: readonly AgentKind[] = ['claude']): Promise<SkillInfo[]> {
  const out = new Map<string, SkillInfo>();
  for (const skill of await store.listSkills().catch(() => [])) out.set(skill.name, { name: skill.name, description: skill.description });
  for (const kind of kinds) {
    for (const file of nativeSkillFilesFor(kind)) {
      const raw = await readFile(file.path, 'utf8').catch(() => undefined);
      if (raw === undefined) continue;
      const header = parseSkillHeader(file.dir, raw);
      if (!out.has(header.name)) out.set(header.name, header);
    }
  }
  return [...out.values()];
}

/** The layer's sub-topic notes under a knowledge checkout (`<dir>/notes/global*`). */
export async function layerSubtopics(dir: string): Promise<Array<{ note: NoteFile; body: string }>> {
  const out: Array<{ note: NoteFile; body: string }> = [];
  for (const scope of LAYER_SCOPES) {
    const names = await readdir(join(dir, 'notes', scope)).catch(() => [] as string[]);
    for (const file of names.filter((name) => /^[a-z0-9][a-z0-9-]*--[a-z0-9-]+\.md$/.test(name)).sort()) {
      const path = join(dir, 'notes', scope, file);
      const body = await readFile(path, 'utf8').catch(() => undefined);
      if (body !== undefined) out.push({ note: { name: `${scope}/${file.slice(0, -3)}`, path }, body });
    }
  }
  return out;
}

/**
 * Per skill and note, the turns in which the note was read after the skill
 * was opened. Skills are keyed as the push log names them (`antelope:tcpdump`,
 * or the directory `antelope-tcpdump`); {@link computeSkillBindings} folds them.
 */
export function skillUsage(records: readonly PushLogRecord[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const turn of pushTurns(records)) {
    const seen = new Set<string>();
    const opened: string[] = [];
    for (const event of turn.events) {
      if (event.skill && (event.source === 'skill' || event.source === 'hook')) opened.push(event.skill);
      if (event.source !== 'read' || opened.length === 0) continue;
      for (const note of event.notes ?? []) {
        if (!note.includes('--')) continue;
        for (const skill of opened) {
          const key = `${skill}\n${note}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const notes = out.get(skill) ?? new Map<string, number>();
          notes.set(note, (notes.get(note) ?? 0) + 1);
          out.set(skill, notes);
        }
      }
    }
  }
  return out;
}

/** `antelope:tcpdump`, its directory `antelope-tcpdump` and the short name `tcpdump` are one skill. */
export function skillKey(name: string): string {
  return name.toLowerCase().replace(/:/g, '-');
}

function sameSkill(a: string, b: string): boolean {
  const x = skillKey(a);
  const y = skillKey(b);
  return x === y || x.endsWith(`-${y}`) || y.endsWith(`-${x}`);
}

/** What a skill says it is not for names other skills' work: left out of what it is matched on. */
export function ownDescription(description: string): string {
  return description
    .replace(/(?:不要用于|不负责|不用于|不要用|Don't use|Do not use|Not for)[^。；;]*[。；;]?/gi, ' ')
    .replace(/全称\s*\S+[，,]\s*简称\s*\S+/g, ' ');
}

export interface ComputeSkillBindingsInput {
  skills: readonly SkillInfo[];
  subtopics: ReadonlyArray<{ note: NoteFile; body: string }>;
  usage?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  synonyms?: readonly (readonly string[])[];
}

/** English filler in skill descriptions (the retrieval stop list is for questions, not for prose like this). */
const DESCRIPTION_STOP = new Set(
  (
    'a an the and or of to in on at by for from into with as is are be it its this that these those when where which who what how ' +
    'use used uses using via plus any all each every one more most only also not no do does don dont up me my your you we our ' +
    'make makes run runs get set add edit view show list find open read write new real single time code test help mode site page pages ' +
    'file files data user users team check update available local work works project anything something whether rather than'
  ).split(' '),
);

/** Bindings per skill name, sorted; skills with nothing bound are left out. */
export function computeSkillBindings(input: ComputeSkillBindingsInput): Record<string, string[]> {
  const docs = input.subtopics.map((item) => docOf(item.note, item.body));
  const known = new Set(input.subtopics.map((item) => item.note.name));
  const prefixes = projectPrefixes(input.skills);
  const out: Record<string, string[]> = {};
  for (const skill of [...input.skills].sort((a, b) => a.name.localeCompare(b.name))) {
    const used = new Map<string, number>();
    for (const [name, notes] of input.usage ?? []) {
      if (!sameSkill(name, skill.name)) continue;
      for (const [note, n] of notes) if (known.has(note)) used.set(note, (used.get(note) ?? 0) + n);
    }
    const fromUse = [...used]
      .filter(([, n]) => n >= MIN_USES)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([note]) => note);
    const query = skillQuery(skill, prefixes, input.synonyms);
    const ranked = rankDocs(docs, query.weights).filter((hit) => {
      // A match on the skill's own name, or on several things it says it does — not on one stray word.
      const doc = docs.find((item) => item.note.name === hit.note.name)!;
      const matched = [...query.weights.keys()].filter((term) => doc.tf.has(term));
      return matched.some((term) => query.name.has(term)) || matched.length >= MIN_MATCHED_TERMS;
    });
    const best = ranked[0]?.score ?? 0;
    const matched = ranked
      .filter((hit) => hit.score >= MIN_MATCH_SCORE && hit.score >= best * MIN_SHARE_OF_BEST)
      .map((hit) => hit.note.name);
    out[skill.name] = slots([...fromUse, ...matched], MAX_PER_SKILL, fromUse.length, MAX_MATCHED).flatMap((note) =>
      // The owner's side of a bound sub-topic comes along (it only shows in the owner's private chat anyway).
      [note, sibling(note)].filter((name, index): name is string => index === 0 || (name !== undefined && known.has(name))),
    );
    out[skill.name] = [...new Set(out[skill.name])];
    if (out[skill.name]!.length === 0) delete out[skill.name];
  }
  return out;
}

/** A sub-topic and the owner's side of it (`global/x` and `global-owner/x`) take one slot. */
function slotOf(note: string): string {
  return note.replace(/^global-owner\//, 'global/');
}

function sibling(note: string): string | undefined {
  if (note.startsWith('global/')) return `global-owner/${note.slice('global/'.length)}`;
  if (note.startsWith('global-owner/')) return `global/${note.slice('global-owner/'.length)}`;
  return undefined;
}

/** The first `max` slots (`fromUse` first, then at most `maxMatched` matched ones), each with every note sharing it. */
function slots(notes: readonly string[], max: number, fromUse: number, maxMatched: number): string[] {
  const order: string[] = [];
  const bySlot = new Map<string, string[]>();
  let matched = 0;
  notes.forEach((note, index) => {
    const slot = slotOf(note);
    const list = bySlot.get(slot);
    if (list) {
      if (!list.includes(note)) list.push(note);
      return;
    }
    if (order.length >= max) return;
    if (index >= fromUse) {
      if (matched >= maxMatched) return;
      matched += 1;
    }
    order.push(slot);
    bySlot.set(slot, [note]);
  });
  return order.flatMap((slot) => bySlot.get(slot)!);
}

/** The first segment of a name shared by several skills (`lark-`, `cilab-`, `antelope:`) says whose it is, not what it does. */
function projectPrefixes(skills: readonly SkillInfo[]): Set<string> {
  const counts = new Map<string, number>();
  for (const skill of skills) {
    const head = skill.name.toLowerCase().split(/[:-]/)[0];
    if (head && head !== skill.name.toLowerCase()) counts.set(head, (counts.get(head) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n >= 3).map(([head]) => head));
}

/** The skill's own name counts most, what it says it does less; project prefixes and filler not at all. */
function skillQuery(
  skill: SkillInfo,
  prefixes: ReadonlySet<string>,
  synonyms?: readonly (readonly string[])[],
): { weights: Map<string, number>; name: Set<string> } {
  const weights = new Map<string, number>();
  const name = new Set<string>();
  const words = skill.name.toLowerCase().split(/[:_-]+/).filter((word, index) => !(index === 0 && prefixes.has(word)));
  for (const [term, w] of queryWeights(words.join(' '), synonyms)) {
    if (DESCRIPTION_STOP.has(term) || prefixes.has(term)) continue;
    weights.set(term, w * 1.5);
    if (w === 1) name.add(term);
  }
  // No synonyms for the description: it is long enough on its own, and widened it drifts (OKR's 量化指标 is no stock pick).
  for (const [term] of queryWeights(ownDescription(skill.description).slice(0, 1_500), [])) {
    if (DESCRIPTION_STOP.has(term) || prefixes.has(term) || weights.has(term)) continue;
    weights.set(term, 0.5);
  }
  return { weights, name };
}

export interface WrittenBindings {
  file: string;
  skills: number;
  added: number;
  removed: number;
}

/**
 * Write the bindings under a knowledge checkout, keeping its `manual`
 * section (merged in front). Undefined when nothing changed.
 */
export async function writeSkillBindings(dir: string, computed: Record<string, string[]>): Promise<WrittenBindings | undefined> {
  const path = join(dir, ...SKILL_BINDINGS_FILE.split('/'));
  let manual: Record<string, string[]> = {};
  let before: Record<string, string[]> = {};
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as { manual?: unknown; skills?: unknown };
    manual = stringLists(raw.manual);
    before = stringLists(raw.skills);
  } catch {
    // no file yet
  }
  const skills: Record<string, string[]> = {};
  for (const name of [...new Set([...Object.keys(manual), ...Object.keys(computed)])].sort()) {
    skills[name] = [...new Set([...(manual[name] ?? []), ...(computed[name] ?? [])])];
  }
  const pairs = (map: Record<string, string[]>) => new Set(Object.entries(map).flatMap(([name, notes]) => notes.map((note) => `${name}\n${note}`)));
  const was = pairs(before);
  const now = pairs(skills);
  const added = [...now].filter((pair) => !was.has(pair)).length;
  const removed = [...was].filter((pair) => !now.has(pair)).length;
  if (added === 0 && removed === 0 && Object.keys(before).length === Object.keys(skills).length) return undefined;
  const body = {
    note: '技能 → 知识子主题。课堂精练每晚按技能描述与子主题关键词、以及开技能后实际读了哪些篇重算 skills；manual 是手工维护的，原样保留并排在前面。',
    ...(Object.keys(manual).length > 0 ? { manual } : {}),
    skills,
  };
  await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  return { file: SKILL_BINDINGS_FILE, skills: Object.keys(skills).length, added, removed };
}

function stringLists(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [name, notes] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(notes)) out[name] = notes.filter((note): note is string => typeof note === 'string');
  }
  return out;
}
