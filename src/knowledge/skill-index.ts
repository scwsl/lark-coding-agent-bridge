import { basename, dirname } from 'node:path';
import type { SkillSummary } from './store';

/**
 * The skill index of a knowledge block: one line per skill, every skill.
 *
 * It used to stop at the budget, in name order, which left 77 of 119 skills
 * unseen (主人 2026-12-23). A skill the agent has never heard of cannot be
 * used, a short description still can: so names are never dropped, and the
 * budget is shared out among the descriptions instead.
 */
export interface SkillIndex {
  /** `<skillsDir>/<库>/skills/<目录>/SKILL.md` is the body of the line `<库>/<目录>：…`. */
  skillsDir?: string;
  /** `<库>/<目录>：<说明>`; a skill laid out any other way starts with its full path. */
  skills: string[];
}

export const SKILL_INDEX_MAX_CHARS = 16_000;
/** One sentence is enough to decide whether to open the body. */
const MAX_DESCRIPTION_CHARS = 240;
/** What a description is cut to at the very least, however many skills there are. */
const MIN_DESCRIPTION_CHARS = 24;
/** 「全称 /antelope:x，简称 /x。」 at the end of our own skills says nothing the name does not. */
const NAME_BOILERPLATE = /\s*全称\s*[`]?\/[^\s，,。]+[`]?\s*[，,]\s*简称\s*[`]?\/[^\s，,。]+[`]?\s*[。.]?/g;

export function skillIndex(skills: readonly SkillSummary[], maxChars: number = SKILL_INDEX_MAX_CHARS): SkillIndex {
  const root = skills.map(libraryRoot).find((dir) => dir !== undefined);
  const rows = skills.map((skill) => ({ head: headOf(skill, root), description: skill.description.replace(NAME_BOILERPLATE, '').replace(/\s+/g, ' ').trim() }));
  const heads = rows.reduce((sum, row) => sum + row.head.length + 1, 0);
  const cap = descriptionCap(rows.map((row) => row.description.length), maxChars - heads);
  return {
    ...(root ? { skillsDir: root } : {}),
    skills: rows.map(({ head, description }) => (description ? `${head}：${clip(description, cap)}` : head)),
  };
}

/** The directory the libraries sit in, when the skill is at `<root>/<source>/skills/<dir>/SKILL.md`. */
function libraryRoot(skill: SkillSummary): string | undefined {
  if (!skill.source) return undefined;
  const tail = `/${skill.source}/skills/${basename(dirname(skill.path))}/SKILL.md`;
  return skill.path.endsWith(tail) ? skill.path.slice(0, -tail.length) : undefined;
}

function headOf(skill: SkillSummary, root: string | undefined): string {
  const dir = basename(dirname(skill.path));
  const head = root !== undefined && libraryRoot(skill) === root ? `${skill.source}/${dir}` : skill.path;
  // `antelope:tcpdump` lives in `antelope-tcpdump`: name it only when the directory does not say it.
  return skill.name.replace(/:/g, '-') === dir ? head : `${head}（${skill.name}）`;
}

/** The longest cap under which all descriptions together fit: short ones leave their share to the long ones. */
function descriptionCap(lengths: readonly number[], budget: number): number {
  let low = MIN_DESCRIPTION_CHARS;
  let high = MAX_DESCRIPTION_CHARS;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (lengths.reduce((sum, length) => sum + Math.min(length, mid), 0) <= budget) low = mid;
    else high = mid - 1;
  }
  return low;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
