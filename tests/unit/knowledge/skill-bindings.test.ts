import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PushLogRecord } from '../../../src/knowledge/push-log.js';
import {
  computeSkillBindings,
  ownDescription,
  skillUsage,
  SKILL_BINDINGS_FILE,
  writeSkillBindings,
} from '../../../src/knowledge/skill-bindings.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sub = (name: string, body: string) => ({ note: { name, path: `/k/notes/${name}.md` }, body });

const FILLER = Array.from({ length: 30 }, (_, i) =>
  sub(`global/filler--part-${i}`, `# 杂项 ${i}\n\n## 规则与机制\n\n- [${String(i).padStart(6, '0')}] 部署流程和发布说明，第 ${i} 条。`),
);

const SUBTOPICS = [
  ...FILLER,
  sub('global/tcpdump--capture', '# 抓包 · 远程抓包\n\n关键词：tcpdump、pcap、抓包\n\n## 规则与机制\n\n- [aaaaaa] tcpdump 抓包最长 30 分钟，pcap 下载后解析协议帧。'),
  sub('global-owner/tcpdump--capture', '# 抓包 · 远程抓包\n\n关键词：tcpdump、抓包站点\n\n## 规则与机制\n\n- [bbbbbb] 抓包站点的账号与环境映射。'),
  sub('global/prod-logs--efk', '# 业务日志 · EFK\n\n关键词：业务日志、EFK、Kibana\n\n## 规则与机制\n\n- [cccccc] 查业务日志先看 EFK 的 Kibana。'),
];

const SKILLS = [
  { name: 'antelope:tcpdump', description: '通过 tcpdump.alphaess.com 远程抓包，下载 pcap 并解析协议帧。不要用于查业务日志（用 cilab-prod-diagnose）。全称 /antelope:tcpdump，简称 /tcpdump。' },
  { name: 'antelope:deploy', description: '发布到 staging。' },
  { name: 'antelope:other', description: '别的事。' },
  { name: 'lark-okr', description: 'OKR 管理。' },
];

describe('skill bindings', () => {
  it('drops what a skill says it is not for', () => {
    expect(ownDescription(SKILLS[0]!.description)).not.toContain('业务日志');
    expect(ownDescription(SKILLS[0]!.description)).toContain('抓包');
  });

  it('binds a skill to the sub-topics its name and description match, the owner side in the same slot, used notes first', () => {
    const usage = skillUsage([
      { at: '1', scope: 'a', source: 'prompt', keys: [], query: 'x' },
      { at: '2', scope: 'a', source: 'skill', keys: [], skill: 'antelope-tcpdump' },
      { at: '3', scope: 'a', source: 'read', keys: [], notes: ['global/filler--part-3', 'oc_x/raw-note'] },
      { at: '4', scope: 'a', source: 'read', keys: [], notes: ['global/filler--part-3'] },
      { at: '5', scope: 'b', source: 'prompt', keys: [], query: 'y' },
      { at: '6', scope: 'b', source: 'hook', keys: ['global/tcpdump--capture#aaaaaa'], skill: 'antelope:tcpdump' },
      { at: '7', scope: 'b', source: 'read', keys: [], notes: ['global/filler--part-3'] },
    ] satisfies PushLogRecord[]);
    // Counted once per turn, raw notes left out.
    expect(usage.get('antelope-tcpdump')?.get('global/filler--part-3')).toBe(1);
    expect(usage.get('antelope-tcpdump')?.has('oc_x/raw-note')).toBe(false);
    const bindings = computeSkillBindings({ skills: SKILLS, subtopics: SUBTOPICS, usage });
    expect(bindings['antelope:tcpdump']).toEqual(['global/filler--part-3', 'global/tcpdump--capture', 'global-owner/tcpdump--capture']);
    expect(bindings['lark-okr']).toBeUndefined();
  });

  it('writes the file, keeps the manual section in front, and reports nothing when nothing changed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bindings-'));
    dirs.push(dir);
    await mkdir(join(dir, 'notes', 'global'), { recursive: true });
    const path = join(dir, ...SKILL_BINDINGS_FILE.split('/'));
    await writeFile(path, JSON.stringify({ manual: { 'antelope:tcpdump': ['global/hand--picked'] }, skills: { gone: ['global/x--y'] } }));
    const written = await writeSkillBindings(dir, { 'antelope:tcpdump': ['global/tcpdump--capture'] });
    expect(written).toEqual({ file: SKILL_BINDINGS_FILE, skills: 1, added: 2, removed: 1 });
    const body = JSON.parse(await readFile(path, 'utf8'));
    expect(body.manual).toEqual({ 'antelope:tcpdump': ['global/hand--picked'] });
    expect(body.skills).toEqual({ 'antelope:tcpdump': ['global/hand--picked', 'global/tcpdump--capture'] });
    expect(await writeSkillBindings(dir, { 'antelope:tcpdump': ['global/tcpdump--capture'] })).toBeUndefined();
  });
});
