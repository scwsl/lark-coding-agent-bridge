import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkGroups, groupsAddedOn, missedTurns, outsideRestricted, SYNONYMS_FILE, tuneRetrieval } from '../../../src/dream/retrieval-tune.js';
import { PushLog, type PushLogRecord } from '../../../src/knowledge/push-log.js';
import { SKILL_BINDINGS_FILE } from '../../../src/knowledge/skill-bindings.js';
import { KnowledgeStore } from '../../../src/knowledge/store.js';

const dirs: string[] = [];
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
beforeEach(async () => {
  // No skills of the real agent CLI in here.
  const empty = await mkdtemp(join(tmpdir(), 'claude-config-'));
  dirs.push(empty);
  process.env.CLAUDE_CONFIG_DIR = empty;
});
afterEach(async () => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const r = (at: string, scope: string, source: PushLogRecord['source'], extra: Partial<PushLogRecord> = {}): PushLogRecord => ({
  at: `2026-12-0${at}T00:00:00Z`,
  scope,
  source,
  keys: [],
  ...extra,
});

describe('missedTurns', () => {
  it('keeps turns where the agent read beyond the push or searched itself, outside restricted chats', () => {
    const misses = missedTurns(
      [
        r('1', 'oc_a', 'prompt', { query: '充电桩代次怎么判断', notes: ['global/ev--generation'], keys: ['global/ev--generation#aaaaaa'] }),
        r('1', 'oc_a', 'read', { notes: ['global/ev--generation'] }),
        r('2', 'oc_b', 'prompt', { query: '桩是一代还是二代' }),
        r('2', 'oc_b', 'grep', { query: '一代桩' }),
        r('2', 'oc_b', 'read', { notes: ['global/ev--generation'] }),
        r('3', 'oc_vip_omt_1', 'prompt', { query: 'vip 的问题' }),
        r('3', 'oc_vip_omt_1', 'grep', { query: 'x' }),
        // The push log keeps a topic's raw scope.
        r('4', 'oc_vip:omt_2', 'prompt', { query: 'vip 话题里的问题' }),
        r('4', 'oc_vip:omt_2', 'grep', { query: 'y' }),
      ],
      new Set(['oc_vip']),
    );
    expect(misses).toEqual([{ query: '桩是一代还是二代', greps: ['一代桩'], read: ['global/ev--generation'] }]);
  });

  it('leaves restricted chats and their topics out of the records the skill bindings are rebuilt from', () => {
    const records = [r('1', 'oc_a', 'skill', { skill: 'antelope:tcpdump' }), r('1', 'oc_vip', 'skill'), r('2', 'oc_vip:omt_2', 'read', { notes: ['global/x--y'] })];
    expect(outsideRestricted(records, new Set(['oc_vip'])).map((item) => item.scope)).toEqual(['oc_a']);
  });
});

describe('checkGroups', () => {
  it('drops general words, private-looking terms, separators, sizes out of range and groups already known', () => {
    expect(
      checkGroups(
        [
          ['充电桩', 'EVC', '数据'],
          ['桩', 'charger'],
          ['ALB001022060555', 'sn'],
          ['a@b.com', 'mail', 'x'],
          ['net-debug', '中转', '跳板'],
          ['口令', '密钥'],
          ['a/b', 'c'],
          ['only'],
          ['1', '2', '3', '4', '5', '6', '7'],
          'not a list',
        ],
        [['桩', 'charger', '充电桩']],
      ),
    ).toEqual([['充电桩', 'evc'], ['mail', 'x'], ['中转', '跳板']]);
  });
});

describe('tuneRetrieval', () => {
  it('rebuilds the skill bindings and appends the synonym groups the review proposes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tune-'));
    dirs.push(root);
    const live = join(root, 'live');
    const checkout = join(root, 'checkout');
    await mkdir(join(live, 'skills', 'antelope-tcpdump'), { recursive: true });
    await writeFile(join(live, 'skills', 'antelope-tcpdump', 'SKILL.md'), '---\nname: antelope:tcpdump\ndescription: 远程抓包 tcpdump，下载 pcap。\n---\n');
    await mkdir(join(checkout, 'notes', 'global'), { recursive: true });
    for (let i = 0; i < 30; i++) {
      await writeFile(join(checkout, 'notes', 'global', `filler--part-${i}.md`), `# 杂项 ${i}\n\n## 规则与机制\n\n- [${String(i).padStart(6, '0')}] 部署说明 ${i}。`);
    }
    await writeFile(join(checkout, 'notes', 'global', 'tcpdump--capture.md'), '# 抓包 · 远程抓包\n\n关键词：tcpdump、pcap、抓包\n\n## 规则与机制\n\n- [aaaaaa] tcpdump 抓包最长 30 分钟。');
    const store = new KnowledgeStore(live);
    const log = new PushLog(join(root, 'kb-push.jsonl'));
    store.setPushTracking(log);
    const now = Date.parse('2026-12-09T00:00:00Z');
    for (const [i, q] of ['抓个包看看', '抓一下报文', '帮我抓包'].entries()) {
      log.append({ at: new Date(now - (i + 1) * 3_600_000).toISOString(), scope: `oc_${i}`, source: 'prompt', keys: [], query: q });
      log.append({ at: new Date(now - (i + 1) * 3_600_000 + 1000).toISOString(), scope: `oc_${i}`, source: 'read', keys: [], notes: ['global/tcpdump--capture'] });
    }
    await log.flush();
    const prompts: string[] = [];
    const result = await tuneRetrieval(
      {
        knowledge: store,
        restricted: new Set(),
        now,
        run: async (_key, prompt) => {
          prompts.push(prompt);
          return { text: '{"groups":[["抓包","tcpdump","报文抓取"],["数据","系统"]]}' };
        },
      },
      checkout,
    );
    expect(result.error).toBeUndefined();
    expect(result.files).toEqual([SKILL_BINDINGS_FILE, SYNONYMS_FILE]);
    expect(result.synonyms).toBe(1);
    expect(prompts[0]).toContain('抓个包看看');
    expect(prompts[0]).toContain('global/tcpdump--capture | 抓包 · 远程抓包 | 关键词：tcpdump、pcap、抓包');
    const bindings = JSON.parse(await readFile(join(checkout, ...SKILL_BINDINGS_FILE.split('/')), 'utf8'));
    expect(bindings.skills['antelope:tcpdump']).toContain('global/tcpdump--capture');
    const synonyms = await readFile(join(checkout, ...SYNONYMS_FILE.split('/')), 'utf8');
    expect(synonyms).toMatch(/^# 检索同义词/);
    expect(synonyms).toContain('# 2026-12-09 课堂精练\n抓包 / tcpdump / 报文抓取\n');
    // Nothing new: no files, no review turn without misses.
    const again = await tuneRetrieval({ knowledge: new KnowledgeStore(live), restricted: new Set(), now, run: async () => ({ error: 'not called' }) }, checkout);
    expect(again).toEqual({ files: [], lines: [] });
    // The quota is the night's, not each dream run's: with 12 groups in today's blocks, no review turn.
    await appendFile(join(checkout, ...SYNONYMS_FILE.split('/')), `\n# 2026-12-09 课堂精练\n${Array.from({ length: 11 }, (_, i) => `词${i} / 同${i}`).join('\n')}\n`);
    const calls: string[] = [];
    const capped = await tuneRetrieval(
      { knowledge: store, restricted: new Set(), now, run: async (key) => (calls.push(key), { text: '{"groups":[["报文","pcap 文件"]]}' }) },
      checkout,
    );
    expect(calls).toEqual([]);
    expect(capped.synonyms).toBeUndefined();
  });

  it('counts the groups of one day\'s blocks only', () => {
    const text = '# 检索同义词\n# 2026-12-08 课堂精练\na / b\n\n# 2026-12-09 课堂精练\nc / d\ne / f\n# 手工\ng / h\n# 2026-12-09 课堂精练\ni / j\n';
    expect(groupsAddedOn(text, '2026-12-09')).toBe(3);
    expect(groupsAddedOn(text, '2026-12-10')).toBe(0);
  });
});
