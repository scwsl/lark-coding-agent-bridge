import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { nativeSkillDirsFor } from '../agent/native-skills';
import type { AgentKind } from '../agent/registry';
import { digestView, emptyManifest, familyOf, GLOBAL_EXTERNAL_SCOPE, GLOBAL_OWNER_SCOPE, GLOBAL_SCOPE, isDigestScope, layerNoteKey, parseLayerName } from './digest';
import { skillIndex } from './skill-index';
import { sanitizeScopeId, type KnowledgeStore, type MemoryEntry, type NoteFile } from './store';
import { topicMap } from './topic-map';

export interface KnowledgeContext {
  /**
   * Hash of everything below. A resumed conversation that still holds the
   * block of this version gets a short stub instead (see {@link knowledgeStub}).
   */
  version?: string;
  /** Notes that apply to every chat in this profile. */
  profileMemory?: string[];
  /** Notes recorded for this chat / topic only. */
  chatMemory?: string[];
  /** Where the shared skill libraries live (see {@link skills}). */
  skillsDir?: string;
  /**
   * Index only — the agent reads a skill's body itself when it needs it:
   * `<库>/<目录>：<说明>`, its body at `<skillsDir>/<库>/skills/<目录>/SKILL.md`.
   */
  skills?: string[];
  /** Where the notes live: note `x/y` is `<notesDir>/x/y.md`. */
  notesDir?: string;
  /**
   * The map of the knowledge base: one line per topic of the layer
   * (`global/<topic>`, its directory), `<name>：<title>——<summary>（N 篇）`.
   */
  topics?: string[];
  /** The notes this chat used most (its own raw notes, the layer sub-topics its knowledge went into), names only. */
  notes?: string[];
  /** Set when notes were dropped to stay inside the budget. */
  truncated?: boolean;
}

export interface BuildKnowledgeContextInput {
  store: KnowledgeStore;
  scopeId: string;
  /** Character budget for the memory notes. Skills are just an index. */
  maxChars?: number;
  /**
   * Skill directory names the agent CLI already lists on its own (Claude
   * Code's `~/.claude/skills`): left out of the index rather than listed twice.
   */
  nativeSkillDirs?: ReadonlySet<string>;
  /**
   * The owner's own private chat: the only one that is shown
   * `notes/global-owner/` (production hosts, people, the owner's affairs).
   */
  ownerPrivate?: boolean;
}

/**
 * Memory budget. Notes past it are dropped oldest first — the oldest are often
 * the standing rules — so it sits above what the profile actually keeps; the
 * block now rides once per conversation, not on every message.
 */
const DEFAULT_MAX_CHARS = 10_000;
/** 课前学习 writes what it learned from other bots under `notes/external/`; every chat may read it. */
const EXTERNAL_NOTES_SCOPE = 'external';
/**
 * The index is a map of every topic of the layer plus the notes this chat
 * used most (主人 2026-12-09, replacing four shares of 120 names): what a
 * message is about is found by `findRelevantNotes`, which pushes the entries
 * themselves; the index says what the knowledge base covers.
 */
const OWN_NOTES = 10;

/**
 * Assemble what the agent should know before answering, or `undefined` when
 * there is nothing to inject.
 *
 * Only the skill *index* goes into the prompt. Bodies stay on disk and are read
 * on demand: a dozen skills would otherwise cost thousands of tokens on every
 * single turn, most of them irrelevant to the message at hand.
 */
export async function buildKnowledgeContext(
  input: BuildKnowledgeContextInput,
): Promise<KnowledgeContext | undefined> {
  // A topic (`oc_xxx:omt_yyy`) also sees its group's memory (`oc_xxx`), so a
  // topic group can keep one shared memory instead of one per topic.
  const groupId = input.scopeId.includes(':') ? input.scopeId.split(':')[0] : undefined;
  const [profile, group, topic, skills, candidates] = await Promise.all([
    input.store.listMemories({ kind: 'profile' }),
    groupId ? input.store.listMemories({ kind: 'chat', scopeId: groupId }) : Promise.resolve([]),
    input.store.listMemories({ kind: 'chat', scopeId: input.scopeId }),
    input.store.listSkills(),
    noteCandidates(input.store, input.scopeId, { ownerPrivate: input.ownerPrivate }),
  ]);
  // This chat's own notes, the most read first: its raw notes not folded in yet, then the layer sub-topics its knowledge went into.
  const ownNotes = [...input.store.rankNotes(candidates.own), ...input.store.rankNotes(candidates.concerned)];
  // A layer sub-topic's files (its parts, its cases, its global-owner side) count as one, listed together.
  const partsOf = topicGroups([...ownNotes, ...candidates.global]);
  const ownGroups = [...new Set(ownNotes.map((note) => partsOf.get(note)!))];
  const keptNotes = ownGroups.slice(0, OWN_NOTES).flat();
  const topics = await topicMap(candidates.topics).catch(() => []);
  const chat = [...group, ...topic];

  const budgeted = applyBudget(profile, chat, input.maxChars ?? DEFAULT_MAX_CHARS);
  const native = input.nativeSkillDirs;
  const ownSkills = native?.size ? skills.filter((skill) => !native.has(basename(dirname(skill.path)))) : skills;
  const index = skillIndex(ownSkills);
  if (
    budgeted.profile.length === 0 &&
    budgeted.chat.length === 0 &&
    index.skills.length === 0 &&
    keptNotes.length === 0 &&
    topics.length === 0
  ) {
    return undefined;
  }

  const body: KnowledgeContext = {
    ...(budgeted.profile.length > 0 ? { profileMemory: budgeted.profile } : {}),
    ...(budgeted.chat.length > 0 ? { chatMemory: budgeted.chat } : {}),
    ...(index.skills.length > 0 ? index : {}),
    ...notesIndex(keptNotes, candidates.topics),
    ...(topics.length > 0 ? { topics } : {}),
    ...(budgeted.truncated || ownGroups.length > OWN_NOTES ? { truncated: true } : {}),
  };
  return { version: knowledgeVersion(body), ...body };
}

/** `buildKnowledgeContext`'s `nativeSkillDirs` for an agent kind (none when it lists no skills). */
export function nativeSkillOption(kind: AgentKind): { nativeSkillDirs?: ReadonlySet<string> } {
  const dirs = nativeSkillDirsFor(kind);
  return dirs?.size ? { nativeSkillDirs: dirs } : {};
}

export interface NoteCandidates {
  /** The layer every chat sees (`global/`), and `global-owner/` in the owner's private chat. */
  global: NoteFile[];
  /** `global-external/`, then the `external/` notes not folded in yet. */
  external: NoteFile[];
  /** This chat's raw notes not folded in yet: this topic's, the chat's, then the chat's other topics'. */
  own: NoteFile[];
  /** The layer notes (among {@link global}) this chat's notes went into. */
  concerned: NoteFile[];
  /** The layer's topic directories (`global/<topic>`, `global-external/<topic>`, `global-owner/<topic>` in the owner's private chat). */
  topics: NoteFile[];
}

/**
 * The notes a chat may be shown: the 全局知识整合层, other bots' knowledge,
 * and its own raw notes (this topic's, the chat's, then the chat's other
 * topics', in that order) the layer does not cover yet.
 */
export async function noteCandidates(
  store: KnowledgeStore,
  scopeId: string,
  options: { ownerPrivate?: boolean } = {},
): Promise<NoteCandidates> {
  // A topic (`oc_xxx:omt_yyy`) also sees its group's notes, and every topic of the chat.
  const groupId = scopeId.includes(':') ? scopeId.split(':')[0] : undefined;
  const siblings = await store.noteTopicScopes(groupId ?? scopeId).catch(() => []);
  const listNotes = (scopes: string[]) => store.listNotes(scopes).catch(() => []);
  const [scopeNotes, groupNotes, siblingNotes, external, layer, layerExternal, digest] = await Promise.all([
    listNotes([scopeId]),
    groupId ? listNotes([groupId]) : Promise.resolve([]),
    listNotes(siblings.filter((scope) => scope !== sanitizeScopeId(scopeId))),
    listNotes([EXTERNAL_NOTES_SCOPE]),
    listNotes(options.ownerPrivate ? [GLOBAL_SCOPE, GLOBAL_OWNER_SCOPE] : [GLOBAL_SCOPE]),
    listNotes([GLOBAL_EXTERNAL_SCOPE]),
    (store.digestView?.() ?? Promise.resolve(digestView(emptyManifest()))).catch(() => digestView(emptyManifest())),
  ]);
  const fresh = (notes: NoteFile[]) => notes.filter((note) => !digest.covered.has(note.name));
  const topics = digest.topicsOf(familyOf(sanitizeScopeId(groupId ?? scopeId)));
  const subTopics = withoutDirectories(layer);
  return {
    global: subTopics,
    external: [...withoutDirectories(layerExternal), ...fresh(external)],
    own: fresh([...scopeNotes, ...groupNotes, ...siblingNotes]),
    concerned: subTopics.filter((note) => topics.has(layerNoteKey(note.name))),
    topics: [...directoriesOf(layer), ...directoriesOf(layerExternal)],
  };
}

/**
 * Layer notes without the topics' directories (`<scope>/<topic>` next to its
 * `<scope>/<topic>--<sub>` files): a directory only lists the sub-topics, each
 * of which is listed on its own. A topic of an older layer (no sub-topic
 * files) stays.
 */
export function withoutDirectories(notes: readonly NoteFile[]): NoteFile[] {
  const split = new Set<string>();
  for (const note of notes) {
    const at = note.name.indexOf('/');
    const parsed = parseLayerName(note.name.slice(at + 1));
    if (parsed?.sub) split.add(`${note.name.slice(0, at)}/${parsed.topic}`);
  }
  return notes.filter((note) => {
    const at = note.name.indexOf('/');
    const parsed = parseLayerName(note.name.slice(at + 1));
    return !(parsed && !parsed.sub && split.has(`${note.name.slice(0, at)}/${parsed.topic}`));
  });
}

/** The topic directories among layer notes: `<scope>/<topic>` next to its `<scope>/<topic>--<sub>` files. */
export function directoriesOf(notes: readonly NoteFile[]): NoteFile[] {
  const kept = new Set(withoutDirectories(notes));
  return notes.filter((note) => !kept.has(note));
}

/** Names of the notes a block lists (`<scope>/<topic>`), whether it lists them by name or by path. */
export function listedNoteNames(ctx: Pick<KnowledgeContext, 'notesDir' | 'notes'>): string[] {
  const notes = ctx.notes ?? [];
  if (ctx.notesDir) return [...notes];
  return notes.map((path) => /([^/]+\/[^/]+)\.md$/.exec(path)?.[1] ?? path);
}

/** Stable short hash of a knowledge block's content. */
export function knowledgeVersion(body: Omit<KnowledgeContext, 'version'>): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
}

/**
 * What a resumed conversation gets instead of the block when it still holds
 * this version in full (after its last compaction): the version it should
 * look back to, and a file with the same content in case it cannot find it.
 */
export function knowledgeStub(version: string, snapshot?: string): { unchangedSince: string; snapshot?: string } {
  return { unchangedSince: version, ...(snapshot ? { snapshot } : {}) };
}

/**
 * Each note → the files of its layer sub-topic, one shared array per
 * sub-topic: `global/x--y`, `global/x--y-2`, `global/x--y--cases`, then
 * `global-owner/x--y`… in that order (an older layer's `x`, `x-2`… the same
 * way); a raw note is a group of its own.
 */
export function topicGroups(notes: readonly NoteFile[]): Map<NoteFile, NoteFile[]> {
  const byTopic = new Map<string, NoteFile[]>();
  const out = new Map<NoteFile, NoteFile[]>();
  const order = (name: string) => {
    const at = name.indexOf('/');
    const parsed = parseLayerName(name.slice(at + 1));
    return [name.slice(0, at) === GLOBAL_OWNER_SCOPE ? 1 : 0, parsed?.cases ? 1 : 0, parsed?.part ?? 1];
  };
  for (const note of notes) {
    const scope = note.name.split('/')[0] ?? '';
    // global-owner/ is the owner's side of the same sub-topic.
    const key = isDigestScope(scope) ? layerNoteKey(note.name).replace(`${GLOBAL_OWNER_SCOPE}/`, `${GLOBAL_SCOPE}/`) : `\0${note.name}`;
    let parts = byTopic.get(key);
    if (!parts) byTopic.set(key, (parts = []));
    if (!parts.includes(note)) parts.push(note);
    out.set(note, parts);
  }
  for (const parts of byTopic.values()) {
    parts.sort((a, b) => {
      const [x, y] = [order(a.name), order(b.name)];
      return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
    });
  }
  return out;
}

/**
 * Notes as names under one directory instead of one absolute path each. The
 * store always lays them out that way; should one ever not fit, every note is
 * listed by its full path instead.
 */
function notesIndex(
  notes: Array<{ name: string; path: string }>,
  topics: Array<{ name: string; path: string }> = [],
): Pick<KnowledgeContext, 'notesDir' | 'notes'> {
  // The map names topics under the same directory: give it even when no note is listed.
  const first = notes[0] ?? topics[0];
  if (!first) return {};
  const suffix = `/${first.name}.md`;
  const dir = first.path.endsWith(suffix) ? first.path.slice(0, -suffix.length) : undefined;
  if (dir && notes.every((note) => note.path === `${dir}/${note.name}.md`)) {
    return { notesDir: dir, ...(notes.length > 0 ? { notes: notes.map((note) => note.name) } : {}) };
  }
  return notes.length > 0 ? { notes: notes.map((note) => note.path) } : {};
}

/**
 * Keep the newest notes when the budget is tight, and give chat notes priority
 * over profile ones: the local context is what the current message is about.
 */
function applyBudget(
  profile: MemoryEntry[],
  chat: MemoryEntry[],
  maxChars: number,
): { profile: string[]; chat: string[]; truncated: boolean } {
  const keptChat: string[] = [];
  const keptProfile: string[] = [];
  let used = 0;
  let truncated = false;

  for (const entry of [...chat].reverse()) {
    if (used + entry.text.length > maxChars) {
      truncated = true;
      break;
    }
    keptChat.unshift(entry.text);
    used += entry.text.length;
  }
  for (const entry of [...profile].reverse()) {
    if (used + entry.text.length > maxChars) {
      truncated = true;
      break;
    }
    keptProfile.unshift(entry.text);
    used += entry.text.length;
  }

  return { profile: keptProfile, chat: keptChat, truncated };
}
