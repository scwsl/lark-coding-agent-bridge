import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readLayer } from '../../../src/dream/global-digest.js';
import { parseTaxonomy, runRestructure } from '../../../src/dream/global-restructure.js';
import { parseManifest } from '../../../src/knowledge/digest.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function oldLayer(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'restructure-'));
  dirs.push(dir);
  await mkdir(join(dir, 'notes', 'global'), { recursive: true });
  await mkdir(join(dir, 'notes', 'global-owner'), { recursive: true });
  await writeFile(join(dir, 'notes', 'global', 'ems-a.md'), '# 排查 A\n\n## EPO\n\n- [aaaaa1] EPO 干接点要 EPOEN=1 ‹f00001›\n- [aaaaa2] 2026-11-02 某台 EPO 误触发 ‹f00002›\n', 'utf8');
  await writeFile(join(dir, 'notes', 'global', 'ems-a-2.md'), '# 排查 A（续）\n\n## PV（续）\n\n- [aaaaa3] PVSwitch 关掉后 0x14 不再下发 ‹f00003›\n', 'utf8');
  await writeFile(join(dir, 'notes', 'global', 'ems-b.md'), '# 排查 B\n\n## 干接点\n\n- [bbbbb1] EPOEN=1 才会响应 EPO ‹f00004›\n', 'utf8');
  await writeFile(join(dir, 'notes', 'global-owner', 'ems-b.md'), '# 排查 B\n\n## 主机\n\n- [bbbbb2] 库在 10.0.0.1 ‹f00005›\n', 'utf8');
  await writeFile(
    join(dir, 'notes', 'global', '_manifest.json'),
    JSON.stringify({
      version: 1,
      updatedAt: 0,
      sources: {
        'oc_1/ems': { hash: 'h1', entries: { f00001: 'global/ems-a', f00002: 'global/ems-a', f00003: 'global/ems-a', f00009: null } },
        'oc_2/ems': { hash: 'h2', entries: { f00004: 'global/ems-b', f00005: 'global-owner/ems-b' } },
      },
    }),
    'utf8',
  );
  return dir;
}

describe('runRestructure', () => {
  it('lays the layer out again by topic and sub-topic, merges duplicates across old topics, and points the manifest at the new files', async () => {
    const dir = await oldLayer();
    const cache = new Map<string, string>();
    const keys: string[] = [];
    const run = async (key: string, prompt: string) => {
      keys.push(key);
      if (key.startsWith('taxonomy')) {
        expect(prompt).toContain('排查 A');
        return { text: JSON.stringify({ topics: [{ topic: 'ems', title: 'EMS 配置', summary: '配置', subs: [{ sub: 'epo', title: 'EPO', keywords: 'EPOEN' }, { sub: 'pvswitch', title: 'PV 开关', keywords: 'PVSwitch' }] }] }) };
      }
      if (key.startsWith('assign')) {
        return {
          text: JSON.stringify({
            assign: [
              { id: 'aaaaa1', topic: 'ems', sub: 'epo' },
              { id: 'aaaaa2', topic: 'ems', sub: 'epo' },
              { id: 'aaaaa3', topic: 'ems', sub: 'pvswitch' },
              { id: 'bbbbb1', topic: 'ems', sub: 'epo' },
              { id: 'bbbbb2', topic: 'ems', sub: 'hosts' },
            ],
            subs: [{ topic: 'ems', sub: 'hosts', title: '主机', keywords: '' }],
          }),
        };
      }
      return {
        text: JSON.stringify({
          topics: [
            {
              topic: 'ems',
              entries: [
                { sub: 'epo', kind: 'rule', text: 'EPO 要 EPOEN=1 才响应', from: ['aaaaa1', 'bbbbb1'], owner: false },
                { sub: 'epo', kind: 'case', text: '2026-11-02 某台 EPO 误触发', from: ['aaaaa2'], owner: false },
                { sub: 'pvswitch', kind: 'rule', text: 'PVSwitch 关掉后 0x14 不再下发', from: ['aaaaa3'], owner: false },
                { sub: 'hosts', kind: 'rule', text: '库在 10.0.0.1', from: ['bbbbb2'], owner: false },
              ],
            },
          ],
        }),
      };
    };
    const result = await runRestructure({
      dir,
      run,
      now: Date.UTC(2026, 11, 8),
      layers: ['internal'],
      cache: { get: async (key) => cache.get(key), set: async (key, text) => void cache.set(key, text) },
    });
    expect(result.errors).toEqual([]);
    expect(result.reports[0]).toMatchObject({ entriesBefore: 5, entriesAfter: 4, topicsAfter: 1, subsAfter: 3, rules: 3, cases: 1, owner: 1, unassigned: 0 });
    expect((await readdir(join(dir, 'notes', 'global'))).sort()).toEqual(['_manifest.json', 'ems--epo.md', 'ems--pvswitch.md', 'ems.md']);
    expect((await readdir(join(dir, 'notes', 'global-owner'))).sort()).toEqual(['ems--hosts.md', 'ems.md']);
    const epo = await readFile(join(dir, 'notes', 'global', 'ems--epo.md'), 'utf8');
    expect(epo).toContain('‹f00001,f00004›');
    expect(epo.indexOf('## 规则与机制')).toBeLessThan(epo.indexOf('## 案例'));
    const manifest = parseManifest(await readFile(join(dir, 'notes', 'global', '_manifest.json'), 'utf8'));
    expect(manifest.sources['oc_1/ems']!.entries).toEqual({ f00001: 'global/ems--epo', f00002: 'global/ems--epo', f00003: 'global/ems--pvswitch', f00009: null });
    expect(manifest.sources['oc_2/ems']!.entries).toEqual({ f00004: 'global/ems--epo', f00005: 'global-owner/ems--hosts' });
    const [layer] = await readLayer(dir);
    expect(layer!.entries).toHaveLength(4);

    // Run again from the cache: no turn at all.
    keys.length = 0;
    const dir2 = await oldLayer();
    await runRestructure({ dir: dir2, run, now: Date.UTC(2026, 11, 8), layers: ['internal'], cache: { get: async (key) => cache.get(key), set: async () => undefined } });
    expect(keys).toEqual([]);
  });

  it('keeps a topic as it was when its merge keeps failing', async () => {
    const dir = await oldLayer();
    const run = async (key: string) => {
      if (key.startsWith('taxonomy')) return { text: JSON.stringify({ topics: [{ topic: 'ems', title: 'EMS', subs: [{ sub: 'epo', title: 'EPO' }] }] }) };
      if (key.startsWith('assign')) return { text: JSON.stringify({ assign: ['aaaaa1', 'aaaaa2', 'aaaaa3', 'bbbbb1', 'bbbbb2'].map((id) => ({ id, topic: 'ems', sub: 'epo' })) }) };
      return { text: '不是 JSON' };
    };
    const result = await runRestructure({ dir, run, now: Date.UTC(2026, 11, 8), layers: ['internal'] });
    expect(result.reports[0]).toMatchObject({ entriesAfter: 5, kept: [{ topic: 'ems', entries: 5 }] });
    expect(result.errors[0]).toContain('原样保留 5 条');
    expect(await readFile(join(dir, 'notes', 'global-owner', 'ems--epo.md'), 'utf8')).toContain('10.0.0.1');
  });

  it('reads a taxonomy, leaving out unusable slugs', () => {
    expect(parseTaxonomy(JSON.stringify({ topics: [{ topic: 'x-2', subs: [{ sub: 'a' }] }, { topic: 'ok', subs: [{ sub: 'cases' }, { sub: 'b', title: 'B' }] }] }))).toEqual([
      { topic: 'ok', title: 'ok', summary: '', subs: [{ sub: 'b', title: 'B', keywords: '' }] },
    ]);
  });
});
