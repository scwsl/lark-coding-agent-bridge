import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyTiering, checkTriggers, tierMemories, writeMemoryTiers } from '../../../src/dream/memory-tiering.js';
import { MEMORY_TIERS_FILE, readMemoryTiers } from '../../../src/knowledge/memory-tiers.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tiering-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const memory = (rows: Record<string, string>) =>
  writeFile(join(dir, 'MEMORY.md'), `# 记忆（全局）\n\n${Object.entries(rows).map(([id, text]) => `- [${id}] ${text}`).join('\n')}\n`);

describe('tierMemories', () => {
  it('places the conventions no one has placed yet, once, and leaves lessons out', async () => {
    await memory({ aaaaa1: '一律中文回复', aaaaa2: '【教训】先看日志', aaaaa3: '发布前跑检测' });
    const prompts: string[] = [];
    const run = async (_key: string, prompt: string) => (prompts.push(prompt), { text: '{"resident":["aaaaa1"],"onDemand":{"aaaaa3":["Deploy","发 staging","发布"],"aaaaa2":["日志"]}}' });
    expect(await tierMemories({ run }, dir)).toEqual({ file: MEMORY_TIERS_FILE, placed: 2, resident: 1, onDemand: 1, overflow: 0 });
    expect(prompts[0]).not.toContain('先看日志');
    expect(await readMemoryTiers(dir)).toEqual({ resident: ['aaaaa1'], onDemand: { aaaaa3: ['deploy', '发 staging'] } });
    expect(await tierMemories({ run }, dir)).toBeUndefined();
    expect(prompts).toHaveLength(1);
  });

  it('forgets a convention that is gone without asking the model, and reports a failed turn', async () => {
    await memory({ aaaaa1: '一律中文回复' });
    await writeFile(join(dir, 'x'), '');
    const conventions = [{ id: 'aaaaa1', text: '' }, { id: 'aaaaa9', text: '' }];
    await writeMemoryTiers(dir, { resident: ['aaaaa1'], onDemand: { aaaaa9: ['周报'] } }, conventions);
    const run = async () => ({ error: '没额度' });
    expect(await tierMemories({ run }, dir)).toMatchObject({ file: MEMORY_TIERS_FILE, placed: 0, resident: 1 });
    expect(await readMemoryTiers(dir)).toEqual({ resident: ['aaaaa1'], onDemand: {} });
    await memory({ aaaaa1: '一律中文回复', aaaaa2: '新约定' });
    const failed = await tierMemories({ run }, dir);
    expect(failed).toMatchObject({ placed: 0, resident: 2, error: '约定分档：没额度' });
    expect(failed?.file).toBeUndefined();
  });

  it('looks the residents over again once they crowd the budget', async () => {
    await memory({ aaaaa1: 'x'.repeat(9_000), aaaaa2: 'y'.repeat(7_000), aaaaa3: '新约定' });
    await writeMemoryTiers(dir, { resident: ['aaaaa1', 'aaaaa2'], onDemand: {} }, [{ id: 'aaaaa1', text: '' }, { id: 'aaaaa2', text: '' }]);
    const run = async (_key: string, prompt: string) => {
      expect(prompt).toContain('"id":"aaaaa2"');
      return { text: '{"resident":["aaaaa1","aaaaa3"],"onDemand":{"aaaaa2":["周报"]}}' };
    };
    expect(await tierMemories({ run }, dir)).toMatchObject({ placed: 2, resident: 2, onDemand: 1, overflow: 0 });
    expect(JSON.parse(await readFile(join(dir, ...MEMORY_TIERS_FILE.split('/')), 'utf8'))).toEqual({ resident: ['aaaaa1', 'aaaaa3'], onDemand: { aaaaa2: ['周报'] } });
  });

  it('takes only ids it was shown; one named in both tiers stays resident', () => {
    const shown = [{ id: 'aaaaa1', text: '' }, { id: 'aaaaa2', text: '' }];
    const none = { resident: [], onDemand: {} };
    expect(applyTiering('{"resident":["aaaaa1","bbbbb1"],"onDemand":{"aaaaa1":["x1"],"aaaaa2":["画图"],"bbbbb2":["y1"]}}', shown, none)).toEqual({
      resident: ['aaaaa1'],
      onDemand: { aaaaa2: ['画图'] },
    });
    // Moving one to the residents takes it out of the other tier.
    expect(applyTiering('{"resident":["aaaaa2"]}', shown, { resident: [], onDemand: { aaaaa2: ['画图'], ccccc1: ['周报'] } })).toEqual({ resident: ['aaaaa2'], onDemand: { ccccc1: ['周报'] } });
    expect(applyTiering('{"resident":[]}', shown, none)).toEqual({ error: '没有给出任何分档' });
    expect(applyTiering('不行', shown, none)).toHaveProperty('error');
  });

  it('drops triggers that would turn up in any message', () => {
    expect(checkTriggers([' /Deploy ', '发布', 'staging', '/deploy', 'x', 'a@b.com', '架构图', 3])).toEqual(['/deploy', '架构图']);
    // Parts match in any order, so they have to say something together.
    expect(checkTriggers(['出 图', 'pr 合', '发 staging', '升级 python'])).toEqual(['发 staging', '升级 python']);
    expect(checkTriggers('画图')).toEqual([]);
  });
});
