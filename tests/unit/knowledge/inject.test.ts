import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeSessionHasKnowledge } from '../../../src/agent/claude/session-probe.js';
import { promptSection } from '../../../src/agent/prompt.js';
import { buildKnowledgeContext, knowledgeStub, listedNoteNames } from '../../../src/knowledge/inject.js';
import type { KnowledgeStore } from '../../../src/knowledge/store.js';
import { digestView, type DigestManifest } from '../../../src/knowledge/digest.js';

const NOTES = '/kb/notes';

function fakeStore(
  over: {
    skills?: Array<{ name: string; path: string }>;
    profile?: string[];
    notes?: Record<string, string[]>;
    rank?: Record<string, number>;
    created?: Record<string, number>;
    shown?: Record<string, number>;
    manifest?: DigestManifest;
  } = {},
): KnowledgeStore {
  return {
    ...(over.manifest ? { digestView: async () => digestView(over.manifest!) } : {}),
    listMemories: async (scope: { kind: string }) =>
      scope.kind === 'profile' ? (over.profile ?? ['用中文回复']).map((text, i) => ({ id: `m${i}`, text })) : [],
    listSkills: async () =>
      (over.skills ?? [
        { name: 'occam:coffee', path: '/lib/occam-skills/skills/occam-coffee/SKILL.md' },
        { name: 'antelope:tcpdump', path: '/lib/occam-skills/skills/antelope-tcpdump/SKILL.md' },
      ]).map((s) => ({ ...s, description: `${s.name} 的说明` })),
    rankNotes: <T extends { name: string }>(notes: T[], order: 'desc' | 'asc' = 'desc') =>
      over.rank
        ? [...notes].sort((a, b) => (order === 'asc' ? -1 : 1) * ((over.rank![b.name] ?? 0) - (over.rank![a.name] ?? 0)))
        : [...notes],
    noteExposures: () => (name: string) => over.shown?.[name] ?? 0,
    noteTopicScopes: async (chatId: string) =>
      Object.keys(over.notes ?? {})
        .filter((scope) => scope.startsWith(`${chatId}_omt_`))
        .sort(),
    listNotes: async (scopes: string[]) =>
      [...new Set(scopes.map((scope) => scope.replace(/[^\w.-]+/g, '_')))].flatMap((scope) =>
        (over.notes?.[scope] ?? (scope === 'external' ? ['feishu-card', 'au-timezone'] : [])).map((topic) => ({
          name: `${scope}/${topic}`,
          path: `${NOTES}/${scope}/${topic}.md`,
          ...(over.created?.[`${scope}/${topic}`] !== undefined ? { createdAt: over.created[`${scope}/${topic}`] } : {}),
        })),
      ),
  } as unknown as KnowledgeStore;
}

describe('buildKnowledgeContext', () => {
  it('versions the block by its content, so an unchanged block keeps its version', async () => {
    const a = await buildKnowledgeContext({ store: fakeStore(), scopeId: 'oc_1' });
    const b = await buildKnowledgeContext({ store: fakeStore(), scopeId: 'oc_1' });
    const c = await buildKnowledgeContext({ store: fakeStore({ profile: ['用中文回复', '新记忆'] }), scopeId: 'oc_1' });
    expect(a?.version).toMatch(/^[0-9a-f]{16}$/);
    expect(b?.version).toBe(a?.version);
    expect(c?.version).not.toBe(a?.version);
  });

  it('lists notes by name under one directory instead of one absolute path each', async () => {
    const ctx = await buildKnowledgeContext({ store: fakeStore({ notes: { oc_1: ['a', 'b'] } }), scopeId: 'oc_1' });
    expect(ctx?.notesDir).toBe(NOTES);
    expect(ctx?.notes).toEqual(['oc_1/a', 'oc_1/b']);
  });

  it("lists this chat's own notes, this topic's first, at most ten, and not other bots' raw notes", async () => {
    const many = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(2, '0')}`);
    const ctx = await buildKnowledgeContext({
      store: fakeStore({ notes: { external: many('ext', 65), oc_1: many('group', 3), oc_1_omt_2: many('topic', 2) } }),
      scopeId: 'oc_1:omt_2',
    });
    expect(ctx?.notes).toEqual(['oc_1_omt_2/topic-00', 'oc_1_omt_2/topic-01', 'oc_1/group-00', 'oc_1/group-01', 'oc_1/group-02']);
    expect(ctx?.truncated).toBeUndefined();
    const more = await buildKnowledgeContext({
      store: fakeStore({ notes: { external: many('ext', 100), oc_1: many('group', 30), oc_1_omt_2: many('topic', 2) } }),
      scopeId: 'oc_1:omt_2',
    });
    expect(more?.notes).toHaveLength(10);
    expect(more?.truncated).toBe(true);
  });

  it("lists the chat's other topics' notes after this topic's and the chat's own", async () => {
    const store = fakeStore({ notes: { oc_1: ['group'], oc_1_omt_1: ['first'], oc_1_omt_2: ['mine'], oc_1_omt_3: ['third'], oc_9_omt_1: ['other-chat'] } });
    const topic = await buildKnowledgeContext({ store, scopeId: 'oc_1:omt_2' });
    expect(topic?.notes).toEqual(['oc_1_omt_2/mine', 'oc_1/group', 'oc_1_omt_1/first', 'oc_1_omt_3/third']);
    const chat = await buildKnowledgeContext({ store, scopeId: 'oc_1' });
    expect(chat?.notes).toEqual(['oc_1/group', 'oc_1_omt_1/first', 'oc_1_omt_2/mine', 'oc_1_omt_3/third']);
  });

  it('orders own notes by how often they were read, ties keeping their order', async () => {
    const store = fakeStore({
      notes: { oc_1: ['a', 'b'], oc_1_omt_1: ['x'], oc_1_omt_2: ['y'], external: ['e1', 'e2', 'e3'] },
      rank: { 'oc_1/b': 3, 'oc_1_omt_2/y': 5, 'external/e3': 9, 'external/e2': 1 },
    });
    const ctx = await buildKnowledgeContext({ store, scopeId: 'oc_1' });
    expect(ctx?.notes).toEqual(['oc_1_omt_2/y', 'oc_1/b', 'oc_1/a', 'oc_1_omt_1/x']);
  });

  it('lists the knowledge layer instead of the raw notes it covers, and the topics this chat went into as its own', async () => {
    const manifest: DigestManifest = {
      version: 1,
      updatedAt: 1,
      sources: {
        'oc_1/build': { hash: 'h', entries: { a1a1a1: 'global/build', b2b2b2: null } },
        'oc_9/deploy': { hash: 'h', entries: { c3c3c3: 'global/deploy', d4d4d4: 'global-owner/hosts' } },
        'external/feishu-card': { hash: 'h', entries: { e5e5e5: 'global-external/feishu' } },
      },
    };
    const store = fakeStore({
      manifest,
      notes: {
        oc_1: ['build', 'fresh'],
        oc_9: ['deploy'],
        global: ['build', 'deploy'],
        'global-owner': ['hosts'],
        'global-external': ['feishu'],
        external: ['feishu-card', 'au-timezone'],
      },
    });
    const ctx = await buildKnowledgeContext({ store, scopeId: 'oc_1' });
    // Own: the raw note not folded in yet, then the layer topic its notes went into.
    expect(ctx?.notes).toEqual(['oc_1/fresh', 'global/build']);
    // Only the owner's private chat is shown the owner layer; other chats' raw notes never.
    const owner = await buildKnowledgeContext({ store, scopeId: 'oc_9', ownerPrivate: true });
    expect(owner?.notes).toEqual(['global/deploy', 'global-owner/hosts']);
  });

  it("counts a layer sub-topic's files as one of the ten, listed together and in order", async () => {
    const raw = Array.from({ length: 9 }, (_, i) => `raw-${i}`);
    const manifest: DigestManifest = {
      version: 1,
      updatedAt: 1,
      sources: { 'oc_1/raw-0': { hash: 'h', entries: { a1a1a1: 'global/charger' } } },
    };
    const store = fakeStore({
      manifest,
      notes: { oc_1: ['raw-0', ...raw.slice(1), 'zz-gone'].filter((n) => n !== 'zz-gone'), global: ['charger-3', 'charger', 'charger-2', 'other'], external: [] },
    });
    const ctx = await buildKnowledgeContext({ store, scopeId: 'oc_1' });
    const notes = ctx?.notes ?? [];
    expect(notes.slice(-3)).toEqual(['global/charger', 'global/charger-2', 'global/charger-3']);
    expect(notes).not.toContain('global/other');
    expect(ctx?.truncated).toBeUndefined();
  });

  it('maps every topic directory instead of listing sub-topics, and lists the sub-topic this chat went into with its parts, cases and owner side', async () => {
    const manifest: DigestManifest = {
      version: 1,
      updatedAt: 1,
      sources: { 'oc_1/ems': { hash: 'h', entries: { a1a1a1: 'global/ems--epo' } } },
    };
    const store = fakeStore({
      manifest,
      notes: {
        oc_1: ['ems'],
        global: ['ems', 'ems--epo--cases', 'ems--epo', 'ems--epo-2', 'ems--pv', 'bms', 'bms--heat'],
        'global-owner': ['ems', 'ems--epo'],
        'global-external': ['feishu', 'feishu--card'],
        external: [],
      },
    });
    const ctx = await buildKnowledgeContext({ store, scopeId: 'oc_1', ownerPrivate: true });
    expect(ctx?.notes).toEqual(['global/ems--epo', 'global/ems--epo-2', 'global/ems--epo--cases', 'global-owner/ems--epo']);
    // The directories are not readable here: names only; the owner side folds into the layer's line.
    expect(ctx?.topics).toEqual(['global/bms', 'global/ems', 'global-external/feishu']);
  });

  it('names the notes a block lists, by name or by path', () => {
    expect(listedNoteNames({ notesDir: NOTES, notes: ['oc_1/a', 'external/b'] })).toEqual(['oc_1/a', 'external/b']);
    expect(listedNoteNames({ notes: ['/x/oc_1/a.md', '/y/external/b.md'] })).toEqual(['oc_1/a', 'external/b']);
    expect(listedNoteNames({})).toEqual([]);
  });

  it('leaves out the skills the agent CLI already lists on its own', async () => {
    const ctx = await buildKnowledgeContext({
      store: fakeStore(),
      scopeId: 'oc_1',
      nativeSkillDirs: new Set(['occam-coffee']),
    });
    expect(ctx?.skills).toHaveLength(1);
    expect(ctx?.skills?.[0]).toContain('antelope-tcpdump');
  });

  it('gives a resumed conversation a stub naming the version and a snapshot file', () => {
    expect(knowledgeStub('0123456789abcdef', '/snap/0123456789abcdef.json')).toEqual({
      unchangedSince: '0123456789abcdef',
      snapshot: '/snap/0123456789abcdef.json',
    });
  });
});

describe('claudeSessionHasKnowledge', () => {
  let home: string | undefined;
  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
    home = undefined;
  });

  async function transcript(lines: unknown[]): Promise<{ env: NodeJS.ProcessEnv; cwd: string }> {
    home = await mkdtemp(join(tmpdir(), 'kb-session-'));
    const cwd = '/work/space';
    const dir = join(home, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 's1.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    return { env: { CLAUDE_CONFIG_DIR: home }, cwd };
  }

  const userTurn = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
  const knowledge = (version: string) => promptSection('bridge_knowledge', { version, profileMemory: ['x'] });

  it('is true while the full block of that version sits after the last compaction', async () => {
    const { env, cwd } = await transcript([
      userTurn(`${knowledge('aaaaaaaaaaaaaaaa')}\n<user_input>hi</user_input>`),
      { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } },
      userTurn(`${promptSection('bridge_knowledge', knowledgeStub('aaaaaaaaaaaaaaaa'))}\n<user_input>again</user_input>`),
    ]);
    expect(claudeSessionHasKnowledge('s1', cwd, 'aaaaaaaaaaaaaaaa', env)).toBe(true);
    // Another version, or only a stub naming it: send the block.
    expect(claudeSessionHasKnowledge('s1', cwd, 'bbbbbbbbbbbbbbbb', env)).toBe(false);
  });

  it('is false once the conversation was compacted after the block', async () => {
    const { env, cwd } = await transcript([
      userTurn(`${knowledge('aaaaaaaaaaaaaaaa')}\n<user_input>hi</user_input>`),
      { type: 'system', subtype: 'compact_boundary' },
      userTurn('<user_input>after</user_input>'),
    ]);
    expect(claudeSessionHasKnowledge('s1', cwd, 'aaaaaaaaaaaaaaaa', env)).toBe(false);
  });

  it('is false without a transcript', () => {
    expect(claudeSessionHasKnowledge('missing', '/nowhere', 'aaaaaaaaaaaaaaaa', { CLAUDE_CONFIG_DIR: '/nonexistent' })).toBe(false);
  });
});
