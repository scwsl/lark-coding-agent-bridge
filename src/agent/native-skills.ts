import { join } from 'node:path';
import { claudeNativeSkillDirs, claudeNativeSkillRoot } from './claude/native-skills';
import type { AgentKind } from './registry';

const NATIVE_SKILL_DIRS: Record<AgentKind, (() => ReadonlySet<string>) | undefined> = {
  claude: () => claudeNativeSkillDirs(),
  // Codex lists no skills of its own.
  codex: undefined,
};

/** Skill directory names the agent CLI lists on its own; undefined when it lists none. */
export function nativeSkillDirsFor(kind: AgentKind): ReadonlySet<string> | undefined {
  return NATIVE_SKILL_DIRS[kind]?.();
}

/** The `SKILL.md` of each skill the agent CLI lists on its own, by directory name. */
export function nativeSkillFilesFor(kind: AgentKind): Array<{ dir: string; path: string }> {
  if (kind !== 'claude') return [];
  const root = claudeNativeSkillRoot();
  return [...claudeNativeSkillDirs()].sort().map((dir) => ({ dir, path: join(root, dir, 'SKILL.md') }));
}
