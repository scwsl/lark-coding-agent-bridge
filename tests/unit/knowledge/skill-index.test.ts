import { describe, expect, it } from 'vitest';
import { skillIndex } from '../../../src/knowledge/skill-index.js';

const skill = (dir: string, description: string, source: string | null = 'team', name = dir) => ({
  name,
  description,
  path: source ? `/lib/${source}/skills/${dir}/SKILL.md` : `/own/skills/${dir}/SKILL.md`,
  ...(source ? { source } : {}),
});

describe('skillIndex', () => {
  it('lists every skill whatever the budget, shortening the long descriptions first', () => {
    const skills = [skill('short', '查发布状态'), ...Array.from({ length: 118 }, (_, i) => skill(`s-${i}`, '很长的说明'.repeat(60)))];
    const { skillsDir, skills: lines } = skillIndex(skills, 12_000);
    expect(skillsDir).toBe('/lib');
    expect(lines).toHaveLength(119);
    expect(lines[0]).toBe('team/short：查发布状态');
    expect(lines.join('').length).toBeLessThanOrEqual(12_000);
    expect(lines[1]!.endsWith('…')).toBe(true);
    // Even with no budget at all the names and a few words stay.
    expect(skillIndex(skills, 0).skills).toHaveLength(119);
  });

  it('names a skill its directory does not, and gives the full path of one outside the libraries', () => {
    const { skills } = skillIndex([
      skill('antelope-tcpdump', '远程抓包。全称 /antelope:tcpdump，简称 /tcpdump。', 'team', 'antelope:tcpdump'),
      skill('pack', '打包', 'team', 'release-pack'),
      skill('mine', '自己的', null),
    ]);
    expect(skills).toEqual(['team/antelope-tcpdump：远程抓包。', 'team/pack（release-pack）：打包', '/own/skills/mine/SKILL.md：自己的']);
  });
});
