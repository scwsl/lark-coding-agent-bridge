import { describe, expect, it } from 'vitest';
import { digestView, layerNoteRank, type DigestManifest } from '../../../src/knowledge/digest.js';

describe('layerNoteRank', () => {
  const counts: Record<string, number> = {
    'note:global/ems': 2, // the topic's directory
    'note:global/ems-9': 3, // an older layer's part of the topic
    'note:global-owner/ems': 4, // owner side counts with the public side
    'note:global/ems--pvswitch': 1, // the sub-topic itself
    'note:global/ems--epo': 7, // another sub-topic: not inherited
    'note:global-external/ems': 5, // another scope's topic of the same slug
    'note:oc_x/pv-note': 10, // a raw source
  };
  const reads = (key: string) => counts[key] ?? 0;
  const rank = layerNoteRank(reads, Object.keys(counts), {
    sourcesOf: (name) => (name === 'global/ems--pvswitch' ? ['oc_x/pv-note'] : []),
    subTopics: (topic) => (topic === 'global/ems' ? 3 : 1),
  });

  it('adds a sub-topic its raw sources and its share of the topic’s whole-topic files, both sides together', () => {
    expect(rank('global/ems--pvswitch')).toBe(1 + 10 + (2 + 3 + 4) / 3);
    expect(rank('global-owner/ems--pvswitch-2')).toBe((2 + 3 + 4) / 3);
    expect(rank('global-owner/ems--pvswitch--cases')).toBe((2 + 3 + 4) / 3);
    expect(rank('global-external/ems--x')).toBe(5);
  });

  it('counts a topic’s sub-topics from the manifest, the owner side together with the public one', () => {
    const view = digestView({
      version: 1,
      updatedAt: 0,
      sources: {
        'oc_x/a': { hash: 'h', entries: { a1: 'global/ems--pvswitch', a2: 'global-owner/ems--pvswitch', a3: 'global-owner/ems--epo', a4: null } },
        'external/b': { hash: 'h', entries: { b1: 'global-external/ems--x' } },
      },
    } satisfies DigestManifest);
    expect(view.subTopics?.('global/ems')).toBe(2);
    expect(view.subTopics?.('global-external/ems')).toBe(1);
    expect(view.subTopics?.('global/none')).toBe(0);
  });

  it('leaves whole-topic files and raw notes at their own reads', () => {
    expect(rank('global/ems-9')).toBe(3);
    expect(rank('oc_x/pv-note')).toBe(10);
  });
});
