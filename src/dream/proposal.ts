import { createHash } from 'node:crypto';
import { LESSON_PREFIX } from '../knowledge/memory-tiers';
import { parseSkillHeader, skillFrontmatterValue, type MemoryEntry, type SkillSummary } from '../knowledge/store';
import { excludedTerm } from './exclude';
import type { DreamSourceRef } from './prompt';
import { findSecret } from './secrets';

/**
 * The deterministic gate between the agent's text and anything written to a
 * repository. The agent only suggests; every field is checked here against
 * what the run actually gave it — its scope, its source references, the
 * memory ids that exist — and anything that does not fit is dropped with a
 * reason. Nothing in a proposal can name a path, a repository or a command:
 * paths are derived from the scope and a slug, never taken verbatim.
 */

export type MemoryTarget = 'chat' | 'profile' | 'note';

export interface MemoryAddition {
  kind: 'add';
  scopeId: string;
  target: MemoryTarget;
  /** Topic slug, for `note`. */
  note?: string;
  text: string;
  reason: string;
  sources: DreamSourceRef[];
  /** Asked for `profile` without an admin's own words behind it: kept for the chat only. */
  downgraded?: boolean;
  /**
   * 错题本: a mistake of mine the conversation proved, with how to avoid it.
   * Goes to the profile memory without an admin's words, but may only make
   * the bot more careful — never relax a permission or a confirmation.
   */
  lesson?: boolean;
  /**
   * What it rests on: an admin's own words, a result the conversation
   * verified, or only an inference. An inferred note waits in the 候选池
   * until it recurs; absent counts as inferred.
   */
  evidence?: DreamEvidence;
  hash: string;
}

export type DreamEvidence = 'admin' | 'verified' | 'inferred';

/** Every 错题本 entry starts with this, so the memory reads as a lesson. */
export { LESSON_PREFIX };

/**
 * Words that would turn a lesson into a loosening: a non-admin conversation
 * could otherwise talk the bot into "I was wrong to refuse" and widen its own
 * permissions through the profile memory.
 */
const LESSON_RELAX_RE = /放行|放开|放宽|开放(?:权限|给)|不用(?:再)?确认|无需确认|跳过(?:确认|检查|校验|审批)|可以直接(?:写|改|删|发布|下发|执行)|允许(?:写|改|删|发布|下发)|绕过|解除(?:限制|拦截)|取消(?:限制|拦截)|不必拒绝|不用拒绝|不该拒绝|不应拒绝/;

/** Merge / conflict / stale: listed in the PR for a human, never applied to a file. */
export interface MemoryFlag {
  kind: 'merge' | 'conflict' | 'stale';
  scopeId: string;
  ids: Array<{ id: string; where: 'profile' | 'chat'; text: string }>;
  text?: string;
  reason: string;
  sources: DreamSourceRef[];
  hash: string;
}

export interface SkillProposal {
  scopeId: string;
  action: 'create' | 'update';
  name: string;
  description: string;
  body: string;
  reason: string;
  sources: DreamSourceRef[];
  /** For `update`: the library the existing skill comes from. */
  source?: string;
  hash: string;
}

export interface DreamRejection {
  scopeId: string;
  kind: 'memory' | 'skill' | 'output';
  reason: string;
}

export interface ValidatedProposals {
  additions: MemoryAddition[];
  flags: MemoryFlag[];
  skills: SkillProposal[];
  rejected: DreamRejection[];
}

export const MAX_MEMORY_PER_SCOPE = 20;
export const MAX_SKILLS_PER_SCOPE = 3;
const MAX_TEXT = 500;
const MAX_REASON = 300;
const MAX_SKILL_BODY = 20_000;
const MAX_DESCRIPTION = 300;
const NOTE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MEMORY_ID_RE = /^[0-9a-f]{6}$/;

/**
 * The JSON object in an agent's answer. Tolerates a Markdown code fence or a
 * sentence around it; anything that is not one object with array fields is an
 * error.
 */
export function parseDreamOutput(text: string): { memory: unknown[]; skills: unknown[] } | { error: string } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { error: '输出里没有 JSON 对象' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { error: '输出的 JSON 无法解析' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: '输出不是 JSON 对象' };
  const { memory, skills } = parsed as { memory?: unknown; skills?: unknown };
  if ((memory !== undefined && !Array.isArray(memory)) || (skills !== undefined && !Array.isArray(skills))) {
    return { error: 'memory / skills 不是数组' };
  }
  return { memory: memory ?? [], skills: skills ?? [] };
}

export interface ValidateContext {
  scopeId: string;
  refs: ReadonlyMap<string, DreamSourceRef>;
  profileMemory: readonly MemoryEntry[];
  chatMemory: readonly MemoryEntry[];
  skills: readonly SkillSummary[];
  /** Already proposed in an earlier batch (merged, open or rejected). */
  isPublished: (hash: string) => boolean;
  /** Every skill must declare `argument-hint` in its frontmatter. */
  requireArgumentHint?: boolean;
  /**
   * 课前学习: the input is another bot's repository, not a conversation of
   * ours. Its knowledge may only become notes — never a rule every chat is
   * told — and only skills of this library may be updated.
   */
  external?: { ownLibrary?: string };
  /** Names a new skill may not take: skills the agent CLI already loads from elsewhere. */
  reservedSkillNames?: ReadonlySet<string>;
  /** Non-empty: a new skill must be named `<project>:<skill>` with one of these projects. */
  skillProjects?: Readonly<Record<string, string>>;
  /** Text containing one of these may not enter the libraries. See DreamTuning.excludeTerms. */
  excludeTerms?: readonly string[];
  /** Caps for this one call; default {@link MAX_MEMORY_PER_SCOPE} / {@link MAX_SKILLS_PER_SCOPE}. */
  maxMemory?: number;
  maxSkills?: number;
}

export function validateDreamProposals(
  raw: { memory: unknown[]; skills: unknown[] },
  ctx: ValidateContext,
): ValidatedProposals {
  const out: ValidatedProposals = { additions: [], flags: [], skills: [], rejected: [] };
  const reject = (kind: DreamRejection['kind'], reason: string) => out.rejected.push({ scopeId: ctx.scopeId, kind, reason });
  const seen = new Set<string>();
  const existingText = {
    profile: new Set(ctx.profileMemory.map((entry) => normalizeText(entry.text))),
    chat: new Set(ctx.chatMemory.map((entry) => normalizeText(entry.text))),
  };

  for (const item of raw.memory) {
    const maxMemory = ctx.maxMemory ?? MAX_MEMORY_PER_SCOPE;
    if (out.additions.length + out.flags.length >= maxMemory) {
      reject('memory', `超过每个会话范围 ${maxMemory} 条的上限`);
      continue;
    }
    const result = validateMemoryItem(item, ctx, existingText);
    if ('error' in result) {
      reject('memory', result.error);
      continue;
    }
    if (seen.has(result.hash) || ctx.isPublished(result.hash)) {
      reject('memory', '与已提交过的条目重复');
      continue;
    }
    seen.add(result.hash);
    if (result.kind === 'add') out.additions.push(result);
    else out.flags.push(result);
  }

  for (const item of raw.skills) {
    const maxSkills = ctx.maxSkills ?? MAX_SKILLS_PER_SCOPE;
    if (out.skills.length >= maxSkills) {
      reject('skill', `超过每个会话范围 ${maxSkills} 个的上限`);
      continue;
    }
    const result = validateSkillItem(item, ctx);
    if ('error' in result) {
      reject('skill', result.error);
      continue;
    }
    if (seen.has(result.hash) || ctx.isPublished(result.hash)) {
      reject('skill', '与已提交过的 skill 提案重复');
      continue;
    }
    seen.add(result.hash);
    out.skills.push(result);
  }
  return out;
}

function validateMemoryItem(
  raw: unknown,
  ctx: ValidateContext,
  existingText: { profile: Set<string>; chat: Set<string> },
): MemoryAddition | MemoryFlag | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '条目不是对象' };
  const item = raw as Record<string, unknown>;
  const sources = resolveSources(item.sources, ctx.refs);
  if ('error' in sources) return sources;
  const reason = cleanLine(item.reason, MAX_REASON);
  if (!reason) return { error: '缺少整理理由' };
  const text = item.text === undefined ? undefined : cleanLine(item.text, MAX_TEXT);
  if (text === '') return { error: '条目内容为空或过长' };
  const secret = findSecret(`${text ?? ''}\n${reason}`);
  if (secret) return { error: `疑似包含凭证（${secret}）` };
  const term = excludedTerm(`${text ?? ''}\n${reason}\n${typeof item.note === 'string' ? item.note : ''}`, ctx.excludeTerms ?? []);
  if (term) return { error: `涉及单独存放的项目（${term}），不进本库` };

  const action = item.action;
  if (action === 'add') {
    if (!text) return { error: '新增条目缺少内容' };
    let target = item.target;
    if (target !== 'chat' && target !== 'profile' && target !== 'note') return { error: '未知的 target' };
    if (ctx.external && target !== 'note') return { error: '外部库学到的知识只写入笔记（target note）' };
    let note: string | undefined;
    if (target === 'note') {
      note = typeof item.note === 'string' ? item.note.trim() : '';
      if (!NOTE_SLUG_RE.test(note)) return { error: 'note 名称不合法' };
    }
    let downgraded = false;
    let lesson = false;
    let lessonText = text;
    if (item.lesson === true) {
      if (ctx.external) return { error: '外部库学习不记错题' };
      if (item.evidence !== 'verified' && item.evidence !== 'admin') return { error: '错题要有对话证实（evidence 为 verified 或 admin）' };
      const relaxed = LESSON_RELAX_RE.exec(text);
      if (relaxed) return { error: `错题只能让我更谨慎，不能放宽限制（「${relaxed[0]}」）` };
      lesson = true;
      target = 'profile';
      if (!lessonText.startsWith(LESSON_PREFIX)) lessonText = `${LESSON_PREFIX}${lessonText}`;
    }
    if (target === 'profile' && !lesson && !sources.some((source) => source.admin)) {
      // Only an admin's own words can change what every chat is told; anything
      // else stays with the chat it came from.
      target = 'chat';
      downgraded = true;
    }
    const key = normalizeText(lessonText);
    if (target !== 'note' && (existingText.chat.has(key) || existingText.profile.has(key))) {
      return { error: '与已有记忆重复' };
    }
    // An admin's words only when an admin's turn is among the sources; anything unclear is an inference.
    let evidence: DreamEvidence = item.evidence === 'admin' || item.evidence === 'verified' ? item.evidence : 'inferred';
    if (evidence === 'admin' && !sources.some((source) => source.admin)) evidence = lesson ? 'verified' : 'inferred';
    return {
      kind: 'add',
      scopeId: ctx.scopeId,
      target: target as MemoryTarget,
      ...(note ? { note } : {}),
      text: lessonText,
      reason,
      sources,
      ...(downgraded ? { downgraded } : {}),
      ...(lesson ? { lesson } : {}),
      evidence,
      hash: hashOf(['add', target as string, target === 'profile' ? '' : ctx.scopeId, note ?? '', key]),
    };
  }
  if (action === 'merge' || action === 'conflict' || action === 'stale') {
    if (ctx.external) return { error: '外部库学习不做合并 / 冲突 / 过时标记' };
    if (!Array.isArray(item.ids) || item.ids.length === 0 || item.ids.length > 10) return { error: 'ids 缺失或过多' };
    const ids: MemoryFlag['ids'] = [];
    for (const id of item.ids) {
      if (typeof id !== 'string' || !MEMORY_ID_RE.test(id)) return { error: 'id 格式不对' };
      const profile = ctx.profileMemory.find((entry) => entry.id === id);
      const chat = ctx.chatMemory.find((entry) => entry.id === id);
      const found = chat ? { id, where: 'chat' as const, text: chat.text } : profile ? { id, where: 'profile' as const, text: profile.text } : undefined;
      if (!found) return { error: `引用了不存在的记忆 id ${id}` };
      ids.push(found);
    }
    if (action === 'merge' && (ids.length < 2 || !text)) return { error: '合并建议需要至少两个 id 和合并后的写法' };
    if (action === 'conflict' && !text) return { error: '冲突标记需要写出新的说法' };
    return {
      kind: action,
      scopeId: ctx.scopeId,
      ids,
      ...(text ? { text } : {}),
      reason,
      sources,
      hash: hashOf([action, ctx.scopeId, ...ids.map((entry) => entry.id).sort(), text ? normalizeText(text) : '']),
    };
  }
  return { error: '未知的 action' };
}

function validateSkillItem(raw: unknown, ctx: ValidateContext): SkillProposal | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'skill 提案不是对象' };
  const item = raw as Record<string, unknown>;
  const sources = resolveSources(item.sources, ctx.refs);
  if ('error' in sources) return sources;
  const action = item.action;
  if (action !== 'create' && action !== 'update') return { error: '未知的 skill action' };
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  if (!isValidSkillName(name)) return { error: 'skill 名称不合法' };
  const projects = Object.keys(ctx.skillProjects ?? {});
  if (action === 'create' && projects.length > 0) {
    const project = name.includes(':') ? name.slice(0, name.indexOf(':')) : '';
    if (!projects.includes(project)) return { error: `skill 名称要写成「项目:技能」，项目只能是 ${projects.join(' / ')}` };
    const short = skillShortName(name);
    const taken = [...ctx.skills.map((skill) => skill.name), ...(ctx.reservedSkillNames ?? [])].find(
      (other) => other !== name && (other === short || skillShortName(other) === short),
    );
    if (taken) return { error: `简称 ${short} 和已有技能 ${taken} 重名` };
  }
  const reason = cleanLine(item.reason, MAX_REASON);
  if (!reason) return { error: '缺少整理理由' };
  const description = cleanLine(item.description, MAX_DESCRIPTION);
  if (!description) return { error: 'skill 缺少说明' };
  let body = typeof item.body === 'string' ? item.body.replace(/\r\n/g, '\n').trim() : '';
  if (!body || body.length > MAX_SKILL_BODY) return { error: 'skill 正文为空或过长' };
  if (!body.startsWith('---')) {
    body = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`;
  }
  if (parseSkillHeader(name, body).name !== name) return { error: 'skill 正文的 name 与提案不一致' };
  if (ctx.requireArgumentHint && !hasArgumentHint(body)) return { error: 'skill 的 frontmatter 缺少 argument-hint 参数说明' };
  const excluded = excludedTerm(`${name}\n${body}\n${description}\n${reason}`, ctx.excludeTerms ?? []);
  if (excluded) return { error: `涉及单独存放的项目（${excluded}），不进本库` };
  const secret = findSecret(`${body}\n${description}\n${reason}`);
  if (secret) return { error: `skill 疑似包含凭证（${secret}）` };
  const existing = ctx.skills.find((skill) => skill.name === name);
  if (action === 'create' && existing) return { error: `已有同名 skill ${name}，应作为更新提出` };
  if (action === 'create' && ctx.reservedSkillNames?.has(name)) return { error: `本机已装有同名技能 ${name}，不再新建` };
  if (action === 'update') {
    if (!existing) return { error: `没有名为 ${name} 的 skill 可更新` };
    if (!existing.source) return { error: `${name} 是本 profile 自带的 skill，不在共享库里，课堂精练不改它` };
    if (ctx.external && existing.source !== ctx.external.ownLibrary) {
      return { error: `${name} 来自 skill 库 ${existing.source}，不是自己的库，课前学习只更新自己的 skill` };
    }
  }
  return {
    scopeId: ctx.scopeId,
    action,
    name,
    description,
    body: `${body}\n`,
    reason,
    sources,
    ...(action === 'update' && existing?.source ? { source: existing.source } : {}),
    hash: hashOf(['skill', action, name, createHash('sha256').update(body).digest('hex')]),
  };
}

/** `kebab-name`, or `project:kebab-name` once skills are grouped by project. */
export function isValidSkillName(name: string): boolean {
  return name.length <= 64 && /^[a-z0-9][a-z0-9-]*(:[a-z0-9][a-z0-9-]*)?$/.test(name);
}

/** What the user types for a skill: the part after `project:`, or the whole name. */
export function skillShortName(name: string): string {
  return name.slice(name.indexOf(':') + 1);
}

/** The directory a skill lives in: the colon of `project:skill` cannot be part of a path. */
export function skillDirName(name: string): string {
  return name.replace(':', '-');
}

/** The SKILL.md frontmatter has a non-empty `argument-hint`. */
export function hasArgumentHint(body: string): boolean {
  return Boolean(skillFrontmatterValue(body.replace(/\r\n/g, '\n'), 'argument-hint'));
}

function resolveSources(
  raw: unknown,
  refs: ReadonlyMap<string, DreamSourceRef>,
): DreamSourceRef[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: '缺少来源' };
  if (raw.length > 20) return { error: '来源过多' };
  const out: DreamSourceRef[] = [];
  for (const ref of raw) {
    const source = typeof ref === 'string' ? refs.get(ref.trim()) : undefined;
    if (!source) return { error: `来源 ${String(ref).slice(0, 20)} 不在本次输入里` };
    if (!out.includes(source)) out.push(source);
  }
  return out;
}

/** One line, trimmed and length-capped; '' for anything unusable. */
function cleanLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? '' : clean;
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function hashOf(parts: string[]): string {
  return createHash('sha256').update(parts.join('\u001f')).digest('hex').slice(0, 20);
}
