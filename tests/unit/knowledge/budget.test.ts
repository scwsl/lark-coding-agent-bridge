import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KnowledgeBudget } from '../../../src/knowledge/budget.js';
import { buildKnowledgeContext } from '../../../src/knowledge/inject.js';
import { findRelevantNotes } from '../../../src/knowledge/relevance.js';
import { KnowledgeStore } from '../../../src/knowledge/store.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A store whose notes and skills can be made to hang, as on a host too busy to read them. */
class SlowStore extends KnowledgeStore {
  hang = false;
  override listNotes(scopes: readonly string[]) {
    return this.hang ? new Promise<never>(() => undefined) : super.listNotes(scopes);
  }
  override listSkills() {
    return this.hang ? new Promise<never>(() => undefined) : super.listSkills();
  }
}

async function slowStore(): Promise<SlowStore> {
  const dir = await mkdtemp(join(tmpdir(), 'budget-'));
  dirs.push(dir);
  await mkdir(join(dir, 'notes', 'oc_1'), { recursive: true });
  await mkdir(join(dir, 'skills', 'deploy'), { recursive: true });
  await writeFile(join(dir, 'notes', 'oc_1', 'ev-charger.md'), '# 充电桩代次\n一代桩被当成二代桩时看 0x15。');
  await writeFile(join(dir, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: 发布 staging\n---\n');
  const store = new SlowStore(dir);
  await store.addMemory({ kind: 'profile' }, '生产库一律只读');
  await store.addMemory({ kind: 'profile' }, '【教训】充电桩代次判断先看型号名，再看 version');
  await store.addMemory({ kind: 'chat', scopeId: 'oc_1' }, '这个群只谈充电桩');
  return store;
}

describe('KnowledgeBudget', () => {
  it('hands the value over in time, and gives up on what comes later', async () => {
    const budget = new KnowledgeBudget(20);
    expect(await budget.within(Promise.resolve('来得及'))).toBe('来得及');
    expect(budget.exceeded).toBe(false);
    expect(await budget.within(new Promise(() => undefined))).toBeUndefined();
    expect(budget.exceeded).toBe(true);
  });

  it('is one allowance for all steps, and passes failures on', async () => {
    const budget = new KnowledgeBudget(20);
    await budget.within(new Promise(() => undefined));
    const startedAt = Date.now();
    await budget.within(new Promise(() => undefined));
    expect(Date.now() - startedAt).toBeLessThan(15);
    await expect(new KnowledgeBudget(20).within(Promise.reject(new Error('坏了')))).rejects.toThrow('坏了');
  });
});

describe('a run that cannot wait for its notes', () => {
  it('still gets every convention and the chat memory, without notes or skills on the first run', async () => {
    const store = await slowStore();
    store.hang = true;
    const budget = new KnowledgeBudget(20);
    const block = await buildKnowledgeContext({ store, scopeId: 'oc_1', budget });
    expect(block?.profileMemory).toContain('生产库一律只读');
    expect(block?.chatMemory).toEqual(['这个群只谈充电桩']);
    expect(block?.notes).toBeUndefined();
    expect(block?.skills).toBeUndefined();
    expect(budget.exceeded).toBe(true);
  });

  it('gets the index it had last time, so a running conversation keeps its version', async () => {
    const store = await slowStore();
    const before = await buildKnowledgeContext({ store, scopeId: 'oc_1', budget: new KnowledgeBudget() });
    expect(before?.notes).toEqual(['oc_1/ev-charger']);
    store.hang = true;
    const during = await buildKnowledgeContext({ store, scopeId: 'oc_1', budget: new KnowledgeBudget(20) });
    expect(during?.version).toBe(before?.version);
  });

  it('is never given another chat\'s notes, nor the owner-only side of its own', async () => {
    const store = await slowStore();
    await buildKnowledgeContext({ store, scopeId: 'oc_1', ownerPrivate: true, budget: new KnowledgeBudget() });
    store.hang = true;
    for (const other of [{ scopeId: 'oc_2', ownerPrivate: true }, { scopeId: 'oc_1', ownerPrivate: false }]) {
      const block = await buildKnowledgeContext({ store, ...other, budget: new KnowledgeBudget(20) });
      expect(block?.notes).toBeUndefined();
    }
  });

  it('is still pushed the conventions and lessons that bear on the message', async () => {
    const store = await slowStore();
    const ask = { store, scopeId: 'oc_1', query: '充电桩代次判断错了，型号名和 version 怎么看', rules: { minScore: 0 } };
    const all = await findRelevantNotes({ ...ask, budget: new KnowledgeBudget() });
    store.hang = true;
    const late = await findRelevantNotes({ ...ask, budget: new KnowledgeBudget(20) });
    expect(all?.rules?.length).toBeGreaterThan(0);
    expect(late?.rules).toEqual(all?.rules);
    expect(late?.notes).toEqual([]);
  });
});
