import { describe, expect, it } from 'vitest';
import { clipBytes, parseEntries, pickSnippets, rankEntries } from '../../../src/knowledge/snippets.js';
import { parseSynonyms, queryWeights } from '../../../src/knowledge/terms.js';

const note = (name: string) => ({ name, path: `/n/${name}.md` });

const SUBTOPIC = [
  '# 充电桩 · 代次判断',
  '',
  '关键词：一代桩、二代桩、0x15',
  '',
  '## 规则与机制',
  '',
  '- [a1b2c3] 一代桩被当成二代桩时，先看 0x15 上报的槽位和型号名。 ‹0f0f0f›',
  '- [d4e5f6] 改成二代时把槽位 charging_pile_id 置空。 ‹111111›',
  '',
  '## 案例',
  '',
  '- [0a0b0c] 2026-10-23 一台一代桩被记成二代，改设置不生效。 ‹222222›',
].join('\n');

const FILLER = Array.from({ length: 30 }, (_, i) =>
  parseEntries(note(`global/filler-${i}`), `- [${String(i).padStart(6, '0')}] 部署流程和日志查询的一般说明，第 ${i} 条，和发布有关。`),
).flat();

describe('parseEntries', () => {
  it('reads each entry with its section, without the trailing source ids', () => {
    const entries = parseEntries(note('global/ev--gen'), SUBTOPIC);
    expect(entries.map((entry) => [entry.id, entry.section])).toEqual([
      ['a1b2c3', 'rule'],
      ['d4e5f6', 'rule'],
      ['0a0b0c', 'case'],
    ]);
    expect(entries[0]!.text).toBe('一代桩被当成二代桩时，先看 0x15 上报的槽位和型号名。');
  });

  it('reads raw notes, which have no sections', () => {
    const entries = parseEntries(note('oc_1/x'), '# x\n- [abcdef] 某条事实。');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.section).toBe('other');
  });
});

describe('rankEntries', () => {
  it('ranks the entry that answers the question first, and drops the ones sharing a word or two', () => {
    const entries = [...parseEntries(note('global/ev--gen'), SUBTOPIC), ...FILLER];
    const hits = rankEntries(entries, queryWeights('一代桩被当成二代了，看下 0x15'), (name) => (name === 'global/ev--gen' ? 1 : 0));
    expect(hits[0]!.entry.id).toBe('a1b2c3');
    expect(hits.map((hit) => hit.entry.note.name)).not.toContain('global/filler-1');
  });

  it('finds nothing for a message with no topic in it', () => {
    const entries = [...parseEntries(note('global/ev--gen'), SUBTOPIC), ...FILLER];
    expect(rankEntries(entries, queryWeights('好的，谢谢'))).toEqual([]);
  });

  it('keeps entries sharing a single word when told to', () => {
    const entries = [...parseEntries(note('global/ev--gen'), SUBTOPIC), ...FILLER];
    const query = queryWeights('槽位');
    expect(rankEntries(entries, query, () => 1, 0)).toEqual([]);
    expect(rankEntries(entries, query, () => 1, 0, { minTerms: 1, minShareOfBest: 0 }).map((hit) => hit.entry.id)).toContain('a1b2c3');
  });
});

describe('pickSnippets', () => {
  const entries = [...parseEntries(note('global/a'), SUBTOPIC), ...parseEntries(note('global/b'), SUBTOPIC.replace('a1b2c3', 'b1b2c3').replace('d4e5f6', 'b4e5f6').replace('0a0b0c', 'b0b0b0'))];
  const ranked = entries.map((entry, i) => ({ entry, score: 20 - i }));

  it('takes at most three, at most two from one note', () => {
    const picked = pickSnippets(ranked);
    expect(picked.map((snippet) => snippet.key)).toEqual(['global/a#a1b2c3', 'global/a#d4e5f6', 'global/b#b1b2c3']);
  });

  it('skips the entries the conversation was already given', () => {
    const picked = pickSnippets(ranked, { exclude: new Set(['global/a#a1b2c3']) });
    expect(picked.map((snippet) => snippet.key)).not.toContain('global/a#a1b2c3');
    expect(picked[0]!.key).toBe('global/a#d4e5f6');
  });

  it('keeps the texts within the byte budget', () => {
    const long = parseEntries(note('global/long'), `- [abcabc] ${'很长的规则'.repeat(200)}`);
    const picked = pickSnippets([...long, ...entries].map((entry, i) => ({ entry, score: 30 - i })), { maxBytes: 1_200 });
    const bytes = picked.reduce((sum, snippet) => sum + Buffer.byteLength(snippet.text), 0);
    expect(bytes).toBeLessThanOrEqual(1_200);
    expect(picked[0]!.text.endsWith('…')).toBe(true);
  });

  it('pushes nothing when told to push none', () => {
    expect(pickSnippets(ranked, { max: 0 })).toEqual([]);
  });
});

describe('clipBytes', () => {
  it('cuts at a character boundary', () => {
    expect(clipBytes('一二三四五', 10)).toBe('一二…');
    expect(clipBytes('短', 10)).toBe('短');
  });
});

describe('queryWeights', () => {
  it('brings in the other words of a synonym group, counted less', () => {
    const weights = queryWeights('EVC 一直离线');
    expect(weights.get('evc')).toBe(1);
    expect(weights.get('电桩')).toBeLessThan(1);
    expect(weights.get('offline')).toBeLessThan(1);
  });

  it('reads 「04 帧」 as 0x04', () => {
    expect(queryWeights('设备 04 帧不报了').get('0x04')).toBe(1);
  });

  it('matches Latin synonyms as whole words only', () => {
    expect(queryWeights('items list').has('电池')).toBe(false);
  });

  it('reads the knowledge base synonym file format', () => {
    expect(parseSynonyms('# 注释\n桩 / EVC / charger\n单独一个\n削峰、peak shaving')).toEqual([
      ['桩', 'evc', 'charger'],
      ['削峰', 'peak shaving'],
    ]);
  });
});
