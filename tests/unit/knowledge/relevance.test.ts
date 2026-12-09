import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { docOf, findRelevantNotes, rankDocs, terms } from '../../../src/knowledge/relevance.js';
import { KnowledgeStore } from '../../../src/knowledge/store.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function storeWith(notes: Record<string, string>): Promise<{ store: KnowledgeStore; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'relevance-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(notes)) {
    await mkdir(join(dir, 'notes', name.split('/')[0]!), { recursive: true });
    await writeFile(join(dir, 'notes', `${name}.md`), body);
  }
  return { store: new KnowledgeStore(dir), dir };
}

const FILLER = Array.from({ length: 12 }, (_, i) => [`external/filler-${i}`, `# 杂项 ${i}\n部署流程和日志查询的一般说明，第 ${i} 篇。`]);

describe('terms', () => {
  it('splits Latin tokens into their parts and Chinese into character pairs, without filler words', () => {
    expect(terms('看一下 antelope:deploy 的 0x05')).toEqual(['antelope:deploy', 'antelope', 'deploy', '0x05']);
    expect(terms('充电桩代次')).toEqual(['充电', '电桩', '桩代', '代次']);
    expect(terms('这个怎么样')).not.toEqual(expect.arrayContaining(['这个', '怎么']));
  });
});

describe('findRelevantNotes', () => {
  it('finds the notes about what is asked, the best match first', async () => {
    const { store, dir } = await storeWith({
      ...Object.fromEntries(FILLER),
      'oc_1/ev-charger-generation': '# 充电桩代次\n一代桩被当成二代桩时，看 0x15 上报的槽位和型号名。充电桩代次判断。',
      'oc_1/ev-charger-unbind': '# 充电桩解绑\n解绑充电桩时要清掉槽位配置。',
      'external/td-slow-sql': '# TDengine 慢查询\n按指纹归一化后排序。',
    });
    const hit = await findRelevantNotes({ store, scopeId: 'oc_1', query: '充电桩一代被当成二代了，帮忙看下 0x15' });
    expect(hit?.notesDir).toBe(join(dir, 'notes'));
    expect(hit?.notes[0]).toBe('oc_1/ev-charger-generation');
    expect(hit?.notes).not.toContain('external/td-slow-sql');
  });

  it('returns nothing for a message with no topic in it', async () => {
    const { store } = await storeWith({ ...Object.fromEntries(FILLER), 'oc_1/ev-charger-generation': '# 充电桩代次\n一代桩。' });
    expect(await findRelevantNotes({ store, scopeId: 'oc_1', query: '好的，谢谢' })).toBeUndefined();
    expect(await findRelevantNotes({ store, scopeId: 'oc_1', query: '' })).toBeUndefined();
  });

  it("only searches the notes the chat may see: its own and other bots', not other chats'", async () => {
    const { store } = await storeWith({
      ...Object.fromEntries(FILLER),
      'oc_9/ev-charger-generation': '# 充电桩代次\n一代桩被当成二代桩。充电桩代次。',
    });
    expect(await findRelevantNotes({ store, scopeId: 'oc_1', query: '充电桩代次' })).toBeUndefined();
  });
});

describe('rankDocs', () => {
  it('weights the words of a note name above the same words in a body', () => {
    const docs = [
      docOf({ name: 'oc_1/kafka-consumption', path: '/n/oc_1/kafka-consumption.md' }, '# 消费\n看 lag。'),
      docOf({ name: 'oc_1/other', path: '/n/oc_1/other.md' }, '# 其他\n顺带提了一句 kafka。'),
      ...FILLER.map(([name, body]) => docOf({ name: name!, path: `/n/${name}.md` }, body!)),
    ];
    expect(rankDocs(docs, ['kafka', '消费']).map((hit) => hit.note.name)[0]).toBe('oc_1/kafka-consumption');
  });
});

describe('findRelevantNotes: entries word for word', () => {
  // Entry scores are BM25 over all entries: a realistic number of other entries keeps word weights realistic.
  const FILLER_ENTRIES = Array.from({ length: 30 }, (_, i) => [
    `global/filler--part-${i}`,
    `# 杂项 ${i}\n\n## 规则与机制\n\n- [${String(i).padStart(6, '0')}] 部署流程和日志查询的一般说明，第 ${i} 条。\n- [${String(i + 100).padStart(6, '0')}] 发布前先看变更记录。`,
  ]);
  const SUBTOPIC = [
    '# 充电桩 · 代次判断',
    '',
    '关键词：一代桩、二代桩、0x15、型号名',
    '',
    '## 规则与机制',
    '',
    '- [a1b2c3] 一代桩被当成二代桩时，先看 0x15 上报的槽位和型号名，再看 version。 ‹0f0f0f›',
    '- [d4e5f6] 解绑充电桩时要清掉槽位配置。 ‹111111›',
  ].join('\n');

  it('pushes the entry that answers the question, with the note it is from', async () => {
    const { store } = await storeWith({ ...Object.fromEntries(FILLER_ENTRIES), 'global/ev-charger--generation': SUBTOPIC });
    const hit = await findRelevantNotes({ store, scopeId: 'oc_1', query: '一代桩被当成二代桩了，帮忙看下 0x15' });
    expect(hit?.snippets?.[0]).toMatchObject({ note: 'global/ev-charger--generation', id: 'a1b2c3', key: 'global/ev-charger--generation#a1b2c3' });
    expect(hit?.snippets?.[0]?.text).not.toContain('‹');
  });

  it('does not push again what the conversation was given, and pushes none when told so', async () => {
    const { store } = await storeWith({ ...Object.fromEntries(FILLER_ENTRIES), 'global/ev-charger--generation': SUBTOPIC });
    const query = '一代桩被当成二代桩了，帮忙看下 0x15';
    const again = await findRelevantNotes({ store, scopeId: 'oc_1', query, exclude: new Set(['global/ev-charger--generation#a1b2c3']) });
    expect(again?.snippets?.map((snippet) => snippet.id) ?? []).not.toContain('a1b2c3');
    const namesOnly = await findRelevantNotes({ store, scopeId: 'oc_1', query, maxSnippets: 0 });
    expect(namesOnly?.snippets).toBeUndefined();
    expect(namesOnly?.notes[0]).toBe('global/ev-charger--generation');
  });

  it("shows the best note's closest entries to an explicit search, even below the bar", async () => {
    const { store } = await storeWith({
      ...Object.fromEntries(FILLER_ENTRIES),
      'global/ev-charger--generation': SUBTOPIC,
      'global/ems--missing-0x04': [
        '# EMS · 0x04 不上报',
        '',
        '## 规则与机制',
        '',
        '- [f0f0f0] 从机电池通讯丢失时设备一直不上报 0x04，重启 EMS 无效。',
        '- [e1e1e1] 判断设备有没有上报 0x04，要看 TD 里的记录。',
        '- [d2d2d2] 并机使能取自 capabilities。',
      ].join('\n'),
    });
    // A bar out of reach stands in for a search of two words against the bar set for whole messages.
    const query = '0x04 不上报';
    const barred = await findRelevantNotes({ store, scopeId: 'oc_1', query, minSnippetScore: 100 });
    expect(barred?.notes[0]).toBe('global/ems--missing-0x04');
    expect(barred?.snippets).toBeUndefined();
    const searched = await findRelevantNotes({ store, scopeId: 'oc_1', query, minSnippetScore: 100, leadNoteSnippets: 2 });
    expect(searched?.snippets?.map((snippet) => snippet.id)).toEqual(['f0f0f0', 'e1e1e1']);
  });

  it("weights a subtopic's keyword line like its title", async () => {
    const { store } = await storeWith({
      ...Object.fromEntries(FILLER),
      'global/x--a': '# 某主题\n\n关键词：削峰、需量控制\n\n## 规则与机制\n\n- [aaaaaa] 一条无关的说明。',
      'global/x--b': '# 另一主题\n\n## 规则与机制\n\n- [bbbbbb] 正文里提了一句削峰。',
    });
    const hit = await findRelevantNotes({ store, scopeId: 'oc_1', query: '削峰和需量控制怎么配' });
    expect(hit?.notes[0]).toBe('global/x--a');
  });

  it('matches through synonyms', async () => {
    const { store } = await storeWith({
      ...Object.fromEntries(FILLER),
      'global/ev-charger--offline': '# 充电桩离线\n\n## 规则与机制\n\n- [cccccc] 充电桩离线时先看储能 0x15 的 EVC 段。',
    });
    const hit = await findRelevantNotes({ store, scopeId: 'oc_1', query: 'EVC offline 了' });
    expect(hit?.notes).toContain('global/ev-charger--offline');
  });
});

describe('findRelevantNotes: words borrowed from before', () => {
  it('finds the topic of a short follow-up through the text searched along with it', async () => {
    const { store } = await storeWith({
      ...Object.fromEntries(FILLER),
      'oc_1/ev-charger-generation': '# 充电桩代次\n一代桩被当成二代桩时，看 0x15 上报的槽位和型号名。充电桩代次判断。',
    });
    expect(await findRelevantNotes({ store, scopeId: 'oc_1', query: '那 EUR 呢' })).toBeUndefined();
    const hit = await findRelevantNotes({
      store,
      scopeId: 'oc_1',
      query: '那 EUR 呢',
      context: [{ text: '充电桩一代被当成二代了，看下 0x15', weight: 0.6 }],
    });
    expect(hit?.notes[0]).toBe('oc_1/ev-charger-generation');
  });
});
