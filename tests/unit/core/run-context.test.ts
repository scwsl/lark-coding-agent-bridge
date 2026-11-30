import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pruneRunContexts, runContextPath, writeRunContext } from '../../../src/core/run-context';

describe('run context file', () => {
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.LARK_CHANNEL_RUN_CONTEXT_DIR; delete process.env.LARK_CHANNEL_RUN_CONTEXT_DIR; });
  afterEach(() => { if (saved) process.env.LARK_CHANNEL_RUN_CONTEXT_DIR = saved; });
  it('is stable per scope and rewritten with the latest sender', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runctx-'));
    const base = {
      scope: 'oc_a:omt_1', chatId: 'oc_a', mode: 'topic' as const, ownerRun: false, publicDm: false,
      messageIds: ['om_1'], updatedAt: '2026-11-24T00:00:00Z',
    };
    const p1 = writeRunContext(dir, { ...base, senders: [{ openId: 'ou_1', name: 'A' }] });
    const p2 = writeRunContext(dir, { ...base, senders: [{ openId: 'ou_2', name: 'B' }] });
    expect(p1).toBe(p2);
    expect(p1).toBe(runContextPath(dir, 'oc_a:omt_1'));
    expect(p1!.startsWith(join(dir, 'run-context'))).toBe(true);
    expect(JSON.parse(readFileSync(p1!, 'utf8')).senders[0].openId).toBe('ou_2');
    expect(runContextPath(dir, 'oc_b')).not.toBe(p1);
  });

  it('is readable by the owner only: it names the senders and the chat', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runctx-'));
    const p = writeRunContext(dir, {
      scope: 'oc_a', chatId: 'oc_a', mode: 'p2p', ownerRun: false, publicDm: true,
      senders: [{ openId: 'ou_1', name: 'A' }], messageIds: ['om_1'], updatedAt: '2026-11-29T00:00:00Z',
    });
    expect(statSync(p!).mode & 0o777).toBe(0o600);
  });

  it('returns undefined when the file cannot be written', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'runctx-')), 'not-a-dir');
    writeFileSync(file, 'x');
    expect(writeRunContext(file, {
      scope: 'oc_a', chatId: 'oc_a', mode: 'p2p', ownerRun: true, publicDm: false,
      senders: [], messageIds: [], updatedAt: '2026-11-29T00:00:00Z',
    })).toBeUndefined();
  });

  it('lives in the profile directory: <profileDir>/run-context/<16 hex>.json', () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'runctx-'));
    expect(runContextPath(profileDir, 'oc_a')).toMatch(new RegExp(`^${profileDir}/run-context/[0-9a-f]{16}\\.json$`));
  });

  describe('pruneRunContexts', () => {
    const DAY = 86_400_000;
    function seed(profileDir: string): { fresh: string; old: string; oldTmp: string; other: string } {
      const dir = join(profileDir, 'run-context');
      mkdirSync(dir, { recursive: true });
      const at = Date.now();
      const mk = (name: string, ageDays: number): string => {
        const p = join(dir, name);
        writeFileSync(p, '{}');
        utimesSync(p, new Date(at - ageDays * DAY), new Date(at - ageDays * DAY));
        return p;
      };
      return { fresh: mk('aaaaaaaaaaaaaaaa.json', 1), old: mk('bbbbbbbbbbbbbbbb.json', 30), oldTmp: mk('cccccccccccccccc.json.123.tmp', 30), other: mk('notes.txt', 30) };
    }

    it('removes context files and leftover temp files older than the limit, and nothing else', () => {
      const profileDir = mkdtempSync(join(tmpdir(), 'runctx-'));
      const f = seed(profileDir);
      expect(pruneRunContexts(profileDir, { maxAgeDays: 7 })).toBe(2);
      expect(existsSync(f.fresh)).toBe(true);
      expect(existsSync(f.old)).toBe(false);
      expect(existsSync(f.oldTmp)).toBe(false);
      expect(existsSync(f.other)).toBe(true);
    });

    it('is quiet about a directory that is not there', () => {
      expect(pruneRunContexts(join(mkdtempSync(join(tmpdir(), 'runctx-')), 'nope'))).toBe(0);
    });
  });
});
