import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseTopic, topicMap } from '../../../src/knowledge/topic-map.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const directory = (title: string, about: string, subs: string[]) =>
  [`# ${title}`, '', '课堂精练全局整合层主题目录。', '', `概要：${about}`, '', '## 子主题', '', ...subs.map((sub) => `- \`${sub}\`：说明（规则 1 条）。关键词：甲、乙`)].join('\n');

describe('topicMap', () => {
  it('gives one line per topic, the layer first, the owner side folded in, other bots last', async () => {
    const root = await mkdtemp(join(tmpdir(), 'topic-map-'));
    dirs.push(root);
    const files: Record<string, string> = {
      'global/ev-charger': directory('充电桩', '代次判断、离线排查', ['ev-charger--generation', 'ev-charger--offline']),
      'global/a-share': directory('A 股短线', '数据源与回测', ['a-share--data']),
      'global-owner/ev-charger': directory('充电桩（主人）', '现场', ['ev-charger--site']),
      'global-owner/hosts': directory('主机', '生产主机清单', ['hosts--prod']),
      'global-external/feishu': directory('飞书', '卡片与消息', ['feishu--card']),
    };
    for (const [name, body] of Object.entries(files)) {
      await mkdir(join(root, name.split('/')[0]!), { recursive: true });
      await writeFile(join(root, `${name}.md`), body);
    }
    const notes = Object.keys(files).map((name) => ({ name, path: join(root, `${name}.md`) }));
    expect(await topicMap(notes)).toEqual([
      'global/a-share：A 股短线——数据源与回测（1 篇）',
      'global/ev-charger：充电桩——代次判断、离线排查（2 篇，主人篇 1 篇）',
      'global-owner/hosts：主机——生产主机清单（1 篇）',
      'global-external/feishu：飞书——卡片与消息（1 篇）',
    ]);
  });

  it('names a topic it cannot read', async () => {
    expect(await topicMap([{ name: 'global/gone', path: '/nowhere/global/gone.md' }])).toEqual(['global/gone']);
  });
});

describe('parseTopic', () => {
  it('reads the title, the summary and the number of sub-topics', () => {
    expect(parseTopic(directory('标题', '概要文字', ['x--a', 'x--b', 'x--c']))).toEqual({ title: '标题', about: '概要文字', subtopics: 3 });
  });
});
