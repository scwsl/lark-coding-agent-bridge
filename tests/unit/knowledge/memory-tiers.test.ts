import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildKnowledgeContext } from '../../../src/knowledge/inject.js';
import { findRules, rankRules } from '../../../src/knowledge/memory-search.js';
import { MEMORY_TIERS_FILE, readMemoryTiers, splitMemories } from '../../../src/knowledge/memory-tiers.js';
import { findRelevantNotes, pushedKeys } from '../../../src/knowledge/relevance.js';
import { KnowledgeStore } from '../../../src/knowledge/store.js';
import { queryWeights } from '../../../src/knowledge/terms.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const entry = (id: string, text: string) => ({ id, text });
/** Enough other lessons for a word's rarity to mean something. */
const FILLER = Array.from({ length: 40 }, (_, i) => entry(`f${String(i).padStart(5, '0')}`, `【教训】第 ${i} 件不相干的事：日志要看全再下结论。`));

async function storeOf(memory: ReadonlyArray<{ id: string; text: string }>, tiers?: unknown): Promise<KnowledgeStore> {
  const dir = await mkdtemp(join(tmpdir(), 'tiers-'));
  dirs.push(dir);
  await writeFile(join(dir, 'MEMORY.md'), `# 记忆（全局）\n\n${memory.map((item) => `- [${item.id}] ${item.text}`).join('\n')}\n`);
  if (tiers !== undefined) {
    const path = join(dir, ...MEMORY_TIERS_FILE.split('/'));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof tiers === 'string' ? tiers : JSON.stringify(tiers));
  }
  return new KnowledgeStore(dir);
}

describe('splitMemories', () => {
  const entries = [entry('aaaaa1', '一直用中文回复'), entry('aaaaa2', '【教训】先看日志'), entry('aaaaa3', '发布前先跑检测'), entry('aaaaa4', '新加的约定')];

  it('injects residents and what no one has placed yet, and leaves lessons and on-demand conventions to the search', () => {
    const split = splitMemories(entries, { resident: ['aaaaa1'], onDemand: { aaaaa3: ['发布'] } });
    expect(split.resident.map((item) => item.id)).toEqual(['aaaaa1', 'aaaaa4']);
    expect(split.searchable.map((item) => item.id)).toEqual(['aaaaa2', 'aaaaa3']);
    expect(split.overflow).toBe(0);
  });

  it('keeps every entry on one side or the other when residents do not fit, the newest unplaced first', () => {
    const split = splitMemories(entries, { resident: ['aaaaa1', 'aaaaa3'], onDemand: {} }, 12);
    expect(split.resident.map((item) => item.id)).toEqual(['aaaaa1', 'aaaaa4']);
    expect(split.overflow).toBe(1);
    expect([...split.resident, ...split.searchable].map((item) => item.id).sort()).toEqual(entries.map((item) => item.id));
  });

  it('treats a missing or broken tiers file as nothing placed', async () => {
    const none = { resident: [], onDemand: {} };
    expect(await readMemoryTiers((await storeOf(entries)).dir)).toEqual(none);
    expect(await readMemoryTiers((await storeOf(entries, '{oops')).dir)).toEqual(none);
    expect(await readMemoryTiers((await storeOf(entries, { resident: ['aaaaa1', 3, '../x'], onDemand: { aaaaa3: ['画图', 1], '../y': ['z'] } })).dir)).toEqual({
      resident: ['aaaaa1'],
      onDemand: { aaaaa3: ['画图'] },
    });
  });
});

describe('conventions and lessons found by search', () => {
  const release = entry('bbbbb1', '用 /deploy 发布 staging 前先跑适配性检测，对不上就拒绝发起。');
  const lesson = entry('bbbbb2', '【教训】发布 staging 之后没回读 helm revision，误报发布成功；发布后必须回读。');
  const resident = entry('bbbbb3', '所有回复用中文。');
  const memory = [...FILLER, release, lesson, resident];
  const tiers = { resident: ['bbbbb3'], onDemand: { bbbbb1: ['deploy', '发 staging'] } };

  it('hands the rules that bear on the message, never one already injected, each once per conversation', async () => {
    const store = await storeOf(memory, tiers);
    const ask = { store, scopeId: 'oc_1', query: '帮我 /deploy 发布 staging，发布完回读一下 helm revision', rules: { minScore: 5 } };
    const first = await findRelevantNotes(ask);
    expect(first?.rules?.map((rule) => [rule.id, rule.kind])).toEqual([
      ['bbbbb1', '约定'],
      ['bbbbb2', '教训'],
    ]);
    expect(pushedKeys(first).sort()).toEqual(['memory#bbbbb1', 'memory#bbbbb2']);
    expect(first?.notes).toEqual([]);
    expect(await findRelevantNotes({ ...ask, exclude: new Set(pushedKeys(first)) })).toBeUndefined();
    expect(await findRelevantNotes({ ...ask, rules: false })).toBeUndefined();
    const context = await buildKnowledgeContext({ store, scopeId: 'oc_1' });
    expect(context?.profileMemory).toEqual(['所有回复用中文。']);
  });

  it('stays quiet when a message only shares a word or two with a rule', async () => {
    const store = await storeOf(memory, tiers);
    expect(await findRules(store, '今天 staging 天气怎么样', queryWeights('今天 staging 天气怎么样', []))).toEqual([]);
    expect(rankRules(memory, {}, '发布', queryWeights('发布', []))).toEqual([]);
  });

  it('finds a convention by its trigger when it shares no word with the message', () => {
    const diagram = entry('ddddd1', '用 diagram-design 出图时套用品牌样式。');
    const ask = (text: string, words: string[]) => rankRules([...FILLER, diagram], { ddddd1: words }, text, queryWeights(text, [])).map((rule) => rule.id);
    expect(ask('画一张上报链路的架构图', ['架构图'])).toEqual(['ddddd1']);
    expect(ask('画一张上报链路的架构图', ['时序图'])).toEqual([]);
    // A Latin trigger is a word of its own, with or without the slash or the project in front.
    expect(ask('antelope:Deploy sea dev', ['/deploy'])).toEqual(['ddddd1']);
    expect(ask('redeployment 的事', ['deploy'])).toEqual([]);
    // Parts in any order within one sentence; four Chinese characters are two parts.
    expect(ask('把本机 Python 升级一下', ['升级 python'])).toEqual(['ddddd1']);
    expect(ask('发完了，评估下效果', ['效果评估'])).toEqual(['ddddd1']);
    expect(ask('先升级系统。Python 的事再说', ['升级 python'])).toEqual([]);
  });

  it('hands a whole workflow over at once, the more specific match first, and keeps word-only matches to three', () => {
    const many = Array.from({ length: 12 }, (_, i) => entry(`eeee${String(i).padStart(2, '0')}`, `第 ${i} 条发版约定。`));
    const triggers = Object.fromEntries(many.map((item, i) => [item.id, i === 3 ? ['南通发布'] : ['发布']]));
    const query = queryWeights('南通发布一下，按发版约定来', []);
    const ids = rankRules([...FILLER, ...many], triggers, '南通发布一下，按发版约定来', query).map((rule) => rule.id);
    expect(ids).toHaveLength(12);
    expect(ids[0]).toBe('eeee03');
    expect(rankRules([...FILLER, ...many], {}, '南通发布一下，按发版约定来', query, { minScore: 0.1, minTerms: 1 }).filter((rule) => rule.kind === '约定')).toHaveLength(3);
  });

  it('follows an edited entry instead of the words it had before', () => {
    const query = queryWeights('充电桩解绑要清槽位', []);
    const find = (text: string) => rankRules([...FILLER, entry('ccccc1', text)], {}, '充电桩解绑要清槽位', query, { minScore: 3 }).map((rule) => rule.text);
    expect(find('充电桩解绑后要清掉槽位。')).toEqual(['充电桩解绑后要清掉槽位。']);
    expect(find('周报每周五发。')).toEqual([]);
  });
});
