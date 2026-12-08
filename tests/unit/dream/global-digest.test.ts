import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyMerged,
  capEvidence,
  checkMergedTopic,
  chunk,
  ownerOnly,
  parseClassify,
  parseLayerFile,
  readLayer,
  renderTopic,
  runDigest,
  writeTopics,
  type LayerTopic,
  type MergeJob,
} from '../../../src/dream/global-digest.js';
import { digestView, layerNoteKey, parseLayerName, parseManifest } from '../../../src/knowledge/digest.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function repo(notes: Record<string, string[]>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'digest-'));
  dirs.push(dir);
  for (const [name, entries] of Object.entries(notes)) {
    const [scope, topic] = name.split('/');
    await mkdir(join(dir, 'notes', scope!), { recursive: true });
    await writeFile(join(dir, 'notes', scope!, `${topic}.md`), `# ${topic}\n\n${entries.join('\n')}\n`, 'utf8');
  }
  return dir;
}

const job = (over: Partial<MergeJob> = {}): MergeJob => ({
  layer: 'internal',
  topic: 'build',
  title: '构建',
  summary: '',
  subs: [{ sub: 'mvnd', title: 'mvnd 构建', keywords: 'mvnd' }],
  current: [],
  incoming: [
    { id: 'aaaaa1', note: 'oc_1/build', text: '用 mvnd 构建【实测】' },
    { id: 'aaaaa2', note: 'oc_2/build', text: '全量构建用 mvnd -T 10【引用，未核实】' },
    { id: 'aaaaa3', note: 'oc_2/build', text: '构建要加锁' },
    { id: 'aaaaa4', note: 'oc_2/build', text: '构建要加全局锁' },
  ],
  ...over,
});

describe('layer names', () => {
  it('reads topics, sub-topics, their parts and cases', () => {
    expect(parseLayerName('antelope-ems-config')).toEqual({ topic: 'antelope-ems-config', cases: false, part: 1 });
    expect(parseLayerName('antelope-ems-config-3')).toEqual({ topic: 'antelope-ems-config', cases: false, part: 3 });
    expect(parseLayerName('antelope-ems-config--pvswitch')).toEqual({ topic: 'antelope-ems-config', sub: 'pvswitch', cases: false, part: 1 });
    expect(parseLayerName('antelope-ems-config--pvswitch-2')).toEqual({ topic: 'antelope-ems-config', sub: 'pvswitch', cases: false, part: 2 });
    expect(parseLayerName('antelope-ems-config--pvswitch--cases')).toEqual({ topic: 'antelope-ems-config', sub: 'pvswitch', cases: true, part: 1 });
    expect(parseLayerName('antelope-ems-config--pvswitch--cases-2')).toEqual({ topic: 'antelope-ems-config', sub: 'pvswitch', cases: true, part: 2 });
    expect(parseLayerName('a--b--c')).toBeUndefined();
    expect(layerNoteKey('global-owner/antelope-ems-config--pvswitch--cases-2')).toBe('global-owner/antelope-ems-config--pvswitch');
    expect(layerNoteKey('oc_1/build-2')).toBe('oc_1/build-2');
  });
});

describe('global digest checks', () => {
  it('accepts a topic that accounts for every entry, files them by sub-topic and kind, and lowers a tag stronger than its sources', () => {
    const merged = checkMergedTopic(
      {
        subs: [{ sub: 'lock', title: '构建锁', keywords: 'lockf、全局锁' }],
        entries: [
          { sub: 'mvnd', kind: 'rule', text: '全量构建用 mvnd -T 10【实测】', from: ['aaaaa1', 'aaaaa2'], owner: false },
          { sub: 'lock', kind: 'case', text: '构建要加全局锁', from: ['aaaaa4'], owner: false },
        ],
        dropped: [{ id: 'aaaaa3', reason: '与 aaaaa4 重复' }],
      },
      job(),
      new Set(),
    );
    if ('error' in merged) throw new Error(merged.error);
    expect(merged.entries[0]).toMatchObject({ sub: 'mvnd', kind: 'rule', text: '全量构建用 mvnd -T 10【引用，未核实】', sources: ['aaaaa1', 'aaaaa2'] });
    expect(merged.entries[1]).toMatchObject({ sub: 'lock', kind: 'case' });
    expect(merged.subs).toEqual([
      { sub: 'mvnd', title: 'mvnd 构建', keywords: 'mvnd' },
      { sub: 'lock', title: '构建锁', keywords: 'lockf、全局锁' },
    ]);
    expect(merged.placed.get('aaaaa4')).toBe(merged.entries[1]!.id);
  });

  it('moves an entry to another topic only when restructuring and the topic is known', () => {
    const answer = {
      subs: [{ topic: 'ci', sub: 'runner', title: 'Runner', keywords: 'runner' }],
      entries: [
        { sub: 'mvnd', text: '用 mvnd', from: ['aaaaa1', 'aaaaa2'] },
        { topic: 'ci', sub: 'runner', text: 'CI 在 runner 上跑', from: ['aaaaa3'] },
        { topic: 'nowhere', sub: 'x', text: '构建锁', from: ['aaaaa4'] },
      ],
    };
    const merged = checkMergedTopic(answer, job({ others: [{ topic: 'ci', title: 'CI' }] }), new Set());
    if ('error' in merged) throw new Error(merged.error);
    expect(merged.entries.map((entry) => entry.text)).toEqual(['用 mvnd', '构建锁']);
    expect(merged.moved).toEqual([{ topic: 'ci', entry: expect.objectContaining({ sub: 'runner', text: 'CI 在 runner 上跑' }), meta: { sub: 'runner', title: 'Runner', keywords: 'runner' } }]);
    expect(merged.placed.get('aaaaa3')).toBe(merged.moved![0]!.entry.id);
    const nightly = checkMergedTopic(answer, job(), new Set());
    if ('error' in nightly) throw new Error(nightly.error);
    expect(nightly.moved).toBeUndefined();
    expect(nightly.entries).toHaveLength(3);
  });

  it('files an entry with no usable sub-topic under the catch-all', () => {
    const merged = checkMergedTopic({ entries: [{ sub: 'Bad Sub', text: 'x', from: ['aaaaa1', 'aaaaa2', 'aaaaa3', 'aaaaa4'] }] }, job(), new Set());
    if ('error' in merged) throw new Error(merged.error);
    expect(merged.entries[0]).toMatchObject({ sub: 'general', kind: 'rule' });
    expect(merged.subs).toEqual([{ sub: 'general', title: '综合', keywords: '' }]);
  });

  it('rejects a topic that loses an entry or drops more than a quarter', () => {
    const lost = checkMergedTopic({ entries: [{ text: 'x', from: ['aaaaa1'] }], dropped: [] }, job(), new Set());
    expect(lost).toEqual({ error: expect.stringContaining('没有交代去向') });
    const tooMany = checkMergedTopic(
      {
        entries: [{ text: 'x', from: ['aaaaa1', 'aaaaa2'] }],
        dropped: [
          { id: 'aaaaa3', reason: '重复' },
          { id: 'aaaaa4', reason: '重复' },
        ],
      },
      job(),
      new Set(),
    );
    expect(tooMany).toEqual({ error: expect.stringContaining('超过四分之一') });
  });

  it('keeps hosts, people and credentials talk for the owner whatever the model says', () => {
    expect(ownerOnly('经 net-debug 中转')).toBe(true);
    expect(ownerOnly('DNS 指向 198.18.0.55')).toBe(true);
    expect(ownerOnly('飞书 open_id ou_1c0dacdbc941de95db7063310b81c792')).toBe(true);
    expect(ownerOnly('Liquibase changeSet 只改表结构')).toBe(false);
    const merged = checkMergedTopic(
      { entries: [{ text: '库在 10.0.0.1', from: ['aaaaa1', 'aaaaa2', 'aaaaa3', 'aaaaa4'], owner: false }] },
      job(),
      new Set(),
    );
    if ('error' in merged) throw new Error(merged.error);
    expect(merged.entries[0]!.owner).toBe(true);
    expect(capEvidence('结论【实测】', ['来源【猜测】'])).toBe('结论【猜测】');
  });

  it('reads the classification entry by entry against the catalog', () => {
    const parsed = parseClassify(
      JSON.stringify({
        assign: [
          { id: 'aaaaa1', topic: 'build', sub: 'mvnd' },
          { id: 'aaaaa2', topic: 'ci', sub: 'runner' },
          { id: 'aaaaa3', topic: 'nowhere', sub: 'x' },
          { id: 'aaaaa4', topic: 'build', sub: 'cases' },
        ],
        topics: [{ topic: 'ci', title: 'CI', summary: '流水线' }, { topic: 'bad-2', title: '坏' }],
        subs: [{ topic: 'ci', sub: 'runner', title: 'Runner', keywords: 'runner' }],
      }),
      {
        items: ['aaaaa1', 'aaaaa2', 'aaaaa3', 'aaaaa4'].map((id) => ({ id, note: 'oc_1/x', text: 'x' })),
        catalog: [{ topic: 'build', title: '构建', summary: '', subs: [] }],
      },
    );
    if ('error' in parsed) throw new Error(parsed.error);
    expect(Object.fromEntries(parsed.assign)).toEqual({ aaaaa1: { topic: 'build', sub: 'mvnd' }, aaaaa2: { topic: 'ci', sub: 'runner' }, aaaaa4: { topic: 'build' } });
    expect(parsed.topics.map((topic) => topic.topic)).toEqual(['ci']);
    expect(parsed.subs).toEqual([{ topic: 'ci', sub: 'runner', title: 'Runner', keywords: 'runner' }]);
  });
});

describe('layer files', () => {
  const entry = (i: number, sub: string, kind: 'rule' | 'case' = 'rule', owner = false, size = 100) => ({
    id: `b0000${i}`,
    sub,
    kind,
    text: '很长的一条事实'.repeat(size),
    sources: [`c0000${i}`],
    owner,
  });
  const topic = (entries: LayerTopic['entries']): LayerTopic => ({
    layer: 'internal',
    topic: 'ems',
    title: 'EMS 配置',
    summary: '设备配置与功能码',
    subs: [
      { sub: 'pvswitch', title: 'PV 开关', keywords: 'PVSwitch、光伏开关' },
      { sub: 'epo', title: 'EPO 与干接点', keywords: 'EPOEN' },
    ],
    entries,
  });

  it('writes one file per sub-topic with a directory, owner entries to global-owner, and reads them back', async () => {
    const t = topic([entry(1, 'pvswitch', 'rule', false, 5), entry(2, 'pvswitch', 'case', false, 5), entry(3, 'epo', 'rule', false, 5), entry(4, 'epo', 'rule', true, 5)]);
    const files = renderTopic(t, false, '2026-12-08');
    expect(files.map((file) => file.file)).toEqual(['notes/global/ems.md', 'notes/global/ems--pvswitch.md', 'notes/global/ems--epo.md']);
    expect(files[0]!.body).toContain('- `ems--pvswitch`：PV 开关（规则 1 条，案例 1 个）。关键词：PVSwitch、光伏开关');
    expect(files[1]!.body).toMatch(/^# EMS 配置 · PV 开关\n/);
    expect(files[1]!.body.indexOf('## 规则与机制')).toBeLessThan(files[1]!.body.indexOf('## 案例'));
    expect(renderTopic(t, true, '2026-12-08').map((file) => file.file)).toEqual(['notes/global-owner/ems.md', 'notes/global-owner/ems--epo.md']);

    const dir = await repo({});
    await mkdir(join(dir, 'notes', 'global'), { recursive: true });
    await writeFile(join(dir, 'notes', 'global', 'ems-2.md'), '# 旧\n\n- [dddddd] 旧条目 ‹eeeeee›\n', 'utf8');
    const written = await writeTopics(dir, [t], '2026-12-08');
    expect(written).toContain('notes/global/ems-2.md');
    expect((await readdir(join(dir, 'notes', 'global'))).sort()).toEqual(['ems--epo.md', 'ems--pvswitch.md', 'ems.md']);
    const [back] = await readLayer(dir);
    expect(back).toMatchObject({ topic: 'ems', title: 'EMS 配置', summary: '设备配置与功能码' });
    expect(back!.subs).toEqual(t.subs);
    expect(back!.entries.map((e) => [e.id, e.sub, e.kind, e.owner])).toEqual([
      ['b00003', 'epo', 'rule', false],
      ['b00001', 'pvswitch', 'rule', false],
      ['b00002', 'pvswitch', 'case', false],
      ['b00004', 'epo', 'rule', true],
    ]);
  });

  it('reads a sub-topic title ending in brackets back as it was, only part and case suffixes taken off', () => {
    expect(parseLayerFile('# EMS 配置 · 慢启动（ANTELOPE-9081）\n').subTitle).toBe('慢启动（ANTELOPE-9081）');
    expect(parseLayerFile('# EMS 配置 · 慢启动（ANTELOPE-9081）（续 2）\n').subTitle).toBe('慢启动（ANTELOPE-9081）');
    expect(parseLayerFile('# EMS 配置 · 慢启动（案例 3）\n').subTitle).toBe('慢启动');
    expect(parseLayerFile('# EMS 配置 · 慢启动（案例）\n').subTitle).toBe('慢启动');
  });

  it('keeps owner-only words out of the public side of shared titles, keywords and summary', () => {
    const t: LayerTopic = {
      ...topic([entry(1, 'pvswitch', 'rule', false, 5), entry(2, 'pvswitch', 'rule', true, 5)]),
      summary: '设备配置、经 net-debug 查库',
      subs: [{ sub: 'pvswitch', title: 'PV 开关', keywords: 'PVSwitch、192.168.8.99:3100、net-debug' }],
    };
    const shown = renderTopic(t, false, '2026-12-08').map((file) => file.body).join('\n');
    expect(shown).toContain('关键词：PVSwitch\n');
    expect(shown).toContain('概要：设备配置\n');
    expect(ownerOnly(shown)).toBe(false);
    const owner = renderTopic(t, true, '2026-12-08').map((file) => file.body).join('\n');
    expect(owner).toContain('关键词：PVSwitch、192.168.8.99:3100、net-debug');
  });

  it('moves cases out of a sub-topic past its size, then cuts it between entries', () => {
    const files = renderTopic(topic([entry(1, 'pvswitch'), entry(2, 'pvswitch'), entry(3, 'pvswitch'), entry(5, 'pvswitch', 'case'), entry(6, 'pvswitch', 'case')]), false, '2026-12-08');
    expect(files.map((file) => file.file)).toEqual([
      'notes/global/ems.md',
      'notes/global/ems--pvswitch.md',
      'notes/global/ems--pvswitch-2.md',
      'notes/global/ems--pvswitch--cases.md',
    ]);
    expect(files[2]!.body).toMatch(/^# EMS 配置 · PV 开关（续 2）\n/);
    expect(files[3]!.body).toMatch(/^# EMS 配置 · PV 开关（案例）\n/);
    expect(files.every((file) => Buffer.byteLength(file.body) <= 6 * 1024)).toBe(true);
    expect(files.some((file) => file.body.includes('（续）（续）'))).toBe(false);
    const parsed = parseLayerFile(files[3]!.body);
    expect(parsed).toMatchObject({ topicTitle: 'EMS 配置', subTitle: 'PV 开关', keywords: 'PVSwitch、光伏开关' });
    expect(parsed.entries[0]).toMatchObject({ id: 'b00005', kind: 'case', sources: ['c00005'] });
    expect(chunk([5, 5, 5], (n) => n, 10)).toEqual([[5, 5], [5]]);
  });

  it('reads an older layer: sections become sub-topics, continued sections join theirs', async () => {
    const dir = await repo({
      'global/old': ['## 甲', '', '- [aaaaa1] 一 ‹bbbbb1›', '## 乙', '', '- [aaaaa2] 二 ‹bbbbb2›'],
      'global/old-2': ['## 甲（续）（续）', '', '- [aaaaa3] 三 ‹bbbbb3›'],
    });
    const [old] = await readLayer(dir);
    expect(old!.subs.map((meta) => meta.title)).toEqual(['甲', '乙']);
    expect(old!.entries.map((entry) => entry.sub)).toEqual([old!.subs[0]!.sub, old!.subs[1]!.sub, old!.subs[0]!.sub]);
  });

  it('applies merged sub-topics over a topic, keeping what no job rewrote', () => {
    const base = topic([entry(1, 'pvswitch', 'rule', false, 1), entry(3, 'epo', 'rule', false, 1)]);
    const j = { ...job({ topic: 'ems', subs: base.subs, current: [base.entries[0]!], incoming: [] }) };
    const next = applyMerged(base, 'internal', 'ems', [
      { job: j, merged: { layer: 'internal', topic: 'ems', title: 'EMS 配置', summary: '新概要', subs: [{ sub: 'pv', title: 'PV', keywords: '' }], entries: [{ ...base.entries[0]!, id: 'ffffff', sub: 'pv' }], dropped: [], placed: new Map() } },
    ]);
    expect(next.entries.map((e) => [e.id, e.sub])).toEqual([['b00003', 'epo'], ['ffffff', 'pv']]);
    expect(next.subs.map((meta) => meta.sub)).toEqual(['epo', 'pv']);
    expect(next.summary).toBe('新概要');
  });
});

describe('runDigest', () => {
  it('folds raw entries of several chats into sub-topics, leaves restricted chats out, and then only folds what is new', async () => {
    const dir = await repo({
      'oc_1/build': ['- [aaaaa1] 用 mvnd 构建'],
      'oc_2_omt_9/build-tips': ['- [aaaaa2] 构建要加全局锁'],
      'oc_bad/secret': ['- [aaaaa3] 受限群的事'],
      'external/feishu': ['- [eeeee1] 卡片长度上限'],
    });
    const prompts: string[] = [];
    const run = async (_key: string, prompt: string) => {
      prompts.push(prompt);
      if (prompt.includes('第一步')) {
        const external = prompt.includes('external/feishu');
        return {
          text: JSON.stringify(
            external
              ? { assign: [{ id: 'eeeee1', topic: 'feishu', sub: 'card' }], topics: [{ topic: 'feishu', title: '飞书', summary: '' }], subs: [{ topic: 'feishu', sub: 'card', title: '卡片' }] }
              : {
                  assign: [
                    { id: 'aaaaa1', topic: 'build', sub: 'mvnd' },
                    { id: 'aaaaa2', topic: 'build', sub: 'lock' },
                  ],
                  topics: [{ topic: 'build', title: '构建', summary: '' }],
                  subs: [
                    { topic: 'build', sub: 'mvnd', title: 'mvnd' },
                    { topic: 'build', sub: 'lock', title: '构建锁' },
                  ],
                },
          ),
        };
      }
      const external = prompt.includes('eeeee1');
      const body = prompt.slice(prompt.indexOf('<topics>'));
      const items = [...body.matchAll(/"id":"([0-9a-f]{6})"(?:,"note":"[^"]*")?,"sub":"([a-z0-9-]+)"/g)].map((m) => ({ id: m[1]!, sub: m[2]! }));
      const subs = [...new Set(items.map((item) => item.sub))];
      return {
        text: JSON.stringify({
          topics: [{ topic: external ? 'feishu' : 'build', entries: subs.map((sub) => ({ sub, kind: 'rule', text: `合并后的 ${sub}`, from: items.filter((item) => item.sub === sub).map((item) => item.id), owner: false })) }],
        }),
      };
    };
    const first = await runDigest({ dir, restricted: new Set(['oc_bad']), run, now: Date.UTC(2026, 10, 5), deadline: Date.now() + 600_000 });
    expect(first.errors).toEqual([]);
    expect(first).toMatchObject({ notes: 3, topics: 2, newTopics: 2, pending: 0 });
    expect(prompts.join('\n')).not.toContain('受限群');
    expect((await readdir(join(dir, 'notes', 'global'))).sort()).toEqual(['_manifest.json', 'build--lock.md', 'build--mvnd.md', 'build.md']);
    expect((await readdir(join(dir, 'notes', 'global-external'))).sort()).toEqual(['feishu--card.md', 'feishu.md']);
    const manifest = parseManifest(await readFile(join(dir, 'notes', 'global', '_manifest.json'), 'utf8'));
    expect(manifest.sources['oc_1/build']!.entries).toEqual({ aaaaa1: 'global/build--mvnd' });
    expect([...digestView(manifest).topicsOf('oc_2')]).toEqual(['global/build--lock']);

    // Nothing new: no turn at all.
    prompts.length = 0;
    const idle = await runDigest({ dir, restricted: new Set(['oc_bad']), run, now: Date.UTC(2026, 10, 6), deadline: Date.now() + 600_000 });
    expect(prompts).toEqual([]);
    expect(idle.files).toEqual([]);

    // A new entry in a folded note goes straight to its sub-topic, merged with only what that sub-topic has.
    await writeFile(join(dir, 'notes', 'oc_1', 'build.md'), '# build\n\n- [aaaaa1] 用 mvnd 构建\n- [aaaaa9] 单模块在模块目录跑\n', 'utf8');
    const grown = await runDigest({ dir, restricted: new Set(['oc_bad']), run, now: Date.UTC(2026, 10, 7), deadline: Date.now() + 600_000 });
    expect(prompts.some((prompt) => prompt.includes('第一步'))).toBe(false);
    expect(grown.errors).toEqual([]);
    expect(grown).toMatchObject({ notes: 1, topics: 1, newTopics: 0 });
    expect(prompts[0]).toContain('aaaaa9');
    expect(prompts[0]).toContain('合并后的 mvnd');
    expect(prompts[0]).not.toContain('合并后的 lock');
    const after = parseManifest(await readFile(join(dir, 'notes', 'global', '_manifest.json'), 'utf8'));
    expect(after.sources['oc_1/build']!.entries.aaaaa9).toBe('global/build--mvnd');
    expect((await readdir(join(dir, 'notes', 'global'))).sort()).toEqual(['_manifest.json', 'build--lock.md', 'build--mvnd.md', 'build.md']);
    expect(await readFile(join(dir, 'notes', 'global', 'build--lock.md'), 'utf8')).toContain('合并后的 lock');
  });
});
