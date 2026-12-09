import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { knowledgeHookSettings, mergeHookSettings, topicSendHookSettings } from '../../../src/agent/claude/adapter.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('knowledgeHookSettings', () => {
  it('installs the PostToolUse hook pointing at the profile kb.sock, only while the socket is there', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'kb-hook-settings-'));
    dirs.push(profile);
    await mkdir(join(profile, 'run-context'));
    const runContext = join(profile, 'run-context', 'abc.json');
    expect(knowledgeHookSettings(runContext, '/root', '/node')).toBeUndefined();
    await writeFile(join(profile, 'kb.sock'), '');
    const settings = knowledgeHookSettings(runContext, '/root', '/node');
    expect(settings?.hooks.PostToolUse).toEqual([
      { matcher: 'Bash|Grep|Read|Skill', hooks: [{ type: 'command', command: `"/node" "/root/bin/kb-hook.mjs" "${join(profile, 'kb.sock')}"`, timeout: 5 }] },
    ]);
    // Merged next to the PreToolUse hooks into the one settings file.
    const merged = mergeHookSettings(topicSendHookSettings('/root', '/node'), settings);
    expect(merged?.hooks.PreToolUse).toHaveLength(1);
    expect(merged?.hooks.PostToolUse).toHaveLength(1);
    expect(mergeHookSettings(topicSendHookSettings('/root', '/node'))?.hooks.PostToolUse).toBeUndefined();
  });
});
