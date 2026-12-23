import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PushLog } from '../../../src/knowledge/push-log.js';
import { HOOK_MAX_PUSHES, KnowledgeSocketServer } from '../../../src/knowledge/server.js';
import { KnowledgeStore } from '../../../src/knowledge/store.js';

const dirs: string[] = [];
const servers: KnowledgeSocketServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(// A push-log line may still be on its way to the directory.
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })),
  );
});

const FILLER = Object.fromEntries(
  Array.from({ length: 30 }, (_, i) => [
    `global/filler--part-${i}`,
    `# 杂项 ${i}\n\n## 规则与机制\n\n- [${String(i).padStart(6, '0')}] 部署流程和日志查询的一般说明，第 ${i} 条。`,
  ]),
);

const NOTES: Record<string, string> = {
  ...FILLER,
  'global/alphaq--lookup':
    '# AlphaQ · 设备查询\n\n关键词：device_site_lookup、6134、设备不存在\n\n## 规则与机制\n\n- [bab090] 判断 SN 有没有在新平台注册，不能用 device_site_lookup：子租户设备一律返回 code 6134「设备不存在」，会误报未迁移。 ‹2d7a22›\n- [22358a] 改为按区查 EFK 的「Report regen for sysSn」日志，近 3 天出现过就说明已注册。 ‹2d7a22›',
  'global-owner/hosts--prod': '# 主机\n\n## 规则与机制\n\n- [cccccc] 生产主机 6134 设备不存在 device_site_lookup 的主人专属说明。',
  'oc_9/private-topic': '# 别的会话\n\n## 规则与机制\n\n- [dddddd] 生产主机 6134 设备不存在 device_site_lookup 只属于 oc_9 的会话笔记。',
};

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'kb-server-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(NOTES)) {
    await mkdir(join(dir, 'knowledge', 'notes', name.split('/')[0]!), { recursive: true });
    await writeFile(join(dir, 'knowledge', 'notes', `${name}.md`), body);
  }
  const store = new KnowledgeStore(join(dir, 'knowledge'));
  const pushLog = new PushLog(join(dir, 'kb-push.jsonl'));
  const server = new KnowledgeSocketServer(store, join(dir, 'kb.sock'), pushLog);
  store.setPushTracking(pushLog, server);
  servers.push(server);
  return { dir, store, server, pushLog };
}

const hookLine = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    op: 'hook',
    scope: 'oc_1',
    session: 's1',
    messageIds: ['om_1'],
    tool: 'Bash',
    input: { command: 'python3 alphaq.py device_site_lookup ALB001022060555' },
    response: { stdout: '{"code": 6134, "msg": "设备不存在：子租户设备误报未迁移"}' },
    ...over,
  });

describe('KnowledgeSocketServer', () => {
  it('answers a hook call of a registered turn with the entries the tool call turned up, once per conversation', async () => {
    const { store, server, pushLog, dir } = await setup();
    store.registerTurn('oc_1', { ownerPrivate: false, messageIds: ['om_1'] });
    const first = await server.answer(hookLine());
    expect(first.ok).toBe(true);
    const context = first.ok ? (first.context ?? '') : '';
    expect(context).toContain('[global/alphaq--lookup#bab090]');
    expect(context).not.toContain('主人专属');
    const again = await server.answer(hookLine());
    expect(again.ok && again.context?.includes('#bab090')).toBeFalsy();
    await pushLog.flush();
    const lines = (await readFile(join(dir, 'kb-push.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ scope: 'oc_1', source: 'hook', tool: 'Bash' });
  });

  it('refuses a call naming no registered turn, or another turn', async () => {
    const { store, server } = await setup();
    expect(await server.answer(hookLine())).toEqual({ ok: false, reason: 'unknown turn' });
    store.registerTurn('oc_1', { ownerPrivate: true, messageIds: ['om_9'] });
    expect(await server.answer(hookLine())).toEqual({ ok: false, reason: 'unknown turn' });
  });

  it('lets the owner turn see the owner layer, decided by the registration', async () => {
    const { store, server } = await setup();
    store.registerTurn('oc_1', { ownerPrivate: true, messageIds: ['om_1'] });
    const line = hookLine({ response: { stdout: '{"code": 6134, "msg": "设备不存在"} 生产主机' } });
    const answer = await server.answer(line);
    expect(answer.ok ? answer.context : '').toContain('global-owner/hosts--prod');
    // The same call in a chat that is not the owner's private one never sees it.
    store.registerTurn('oc_2', { ownerPrivate: false, messageIds: ['om_2'] });
    const guest = await server.answer(hookLine({ scope: 'oc_2', messageIds: ['om_2'], response: { stdout: '{"code": 6134, "msg": "设备不存在"} 生产主机' } }));
    expect(guest.ok ? (guest.context ?? '') : '').not.toContain('global-owner');
  });

  it(`pushes at most ${HOOK_MAX_PUSHES} times in one turn`, async () => {
    const { store, server } = await setup();
    store.registerTurn('oc_1', { ownerPrivate: false, messageIds: ['om_1'] });
    for (let i = 0; i < HOOK_MAX_PUSHES; i++) store.pushes.countTurnPush('oc_1', 's1', 'om_1');
    expect(await server.answer(hookLine())).toEqual({ ok: false, reason: 'budget' });
  });

  it('logs the agent reading the notes, searching them and opening skills, even past the push budget', async () => {
    const { store, server, pushLog, dir } = await setup();
    store.registerTurn('oc_1', { ownerPrivate: false, messageIds: ['om_1'] });
    for (let i = 0; i < HOOK_MAX_PUSHES; i++) store.pushes.countTurnPush('oc_1', 's1', 'om_1');
    const notes = join(dir, 'knowledge', 'notes');
    expect(await server.answer(hookLine({ tool: 'Read', input: { file_path: `${notes}/global/alphaq--lookup.md` } }))).toEqual({ ok: true });
    expect(await server.answer(hookLine({ tool: 'Grep', input: { pattern: '6134', path: `${notes}/global` } }))).toEqual({ ok: true });
    expect(await server.answer(hookLine({ tool: 'Skill', input: { skill: 'antelope:alphaq' } }))).toEqual({ ok: false, reason: 'budget' });
    await pushLog.flush();
    const lines = (await readFile(join(dir, 'kb-push.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(lines.map((line) => [line.source, line.notes ?? line.query ?? line.skill])).toEqual([
      ['read', ['global/alphaq--lookup']],
      ['grep', '6134'],
      ['skill', 'antelope:alphaq'],
    ]);
  });

  it("shows the best note's closest entries to a kbq search of two words", async () => {
    const { server } = await setup();
    const search = await server.answer(JSON.stringify({ op: 'search', query: 'lookup 6134' }));
    expect(search.ok && search.result?.notes?.[0]).toBe('global/alphaq--lookup');
    expect(search.ok && search.result?.snippets?.map((snippet) => snippet.id)).toEqual(['bab090']);
  });

  it('lets a bare kbq search pick no conversation: neither the owner layer nor another chat by naming it', async () => {
    const { server } = await setup();
    const query = '生产主机 6134 设备不存在 device_site_lookup';
    for (const scope of ['global-owner', 'oc_9']) {
      const search = await server.answer(JSON.stringify({ op: 'search', scope, query }));
      const names = search.ok ? [...(search.result?.notes ?? []), ...(search.result?.snippets ?? []).map((s) => s.note)] : [];
      expect(names.length).toBeGreaterThan(0);
      expect(names.filter((name) => name.startsWith('global-owner/') || name.startsWith('oc_9/'))).toEqual([]);
    }
  });

  it('serves kbq searches, and the hook script over the real socket', async () => {
    const { store, server, dir } = await setup();
    await server.listen();
    const search = await server.answer(JSON.stringify({ op: 'search', query: 'device_site_lookup 6134 设备不存在 子租户' }));
    expect(search.ok && search.result?.snippets?.[0]?.id).toBe('bab090');
    store.registerTurn('oc_1', { ownerPrivate: false, messageIds: ['om_1'] });
    const runContext = join(dir, 'run-context.json');
    await writeFile(runContext, JSON.stringify({ scope: 'oc_1', messageIds: ['om_1'] }));
    const out = await runHook(join(dir, 'kb.sock'), runContext, {
      session_id: 's2',
      tool_name: 'Bash',
      tool_input: { command: 'python3 alphaq.py device_site_lookup ALB001022060555' },
      tool_response: { stdout: '{"code": 6134, "msg": "设备不存在：子租户设备误报未迁移"}' },
    });
    const parsed = JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(parsed.hookSpecificOutput.additionalContext).toContain('#bab090');
    // No bridge: silent.
    expect(await runHook(join(dir, 'gone.sock'), runContext, { tool_name: 'Bash', tool_input: {} })).toBe('');
  });
});

function runHook(socket: string, runContext: string, event: object): Promise<string> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [resolve('bin/kb-hook.mjs'), socket], {
      env: { ...process.env, LARK_CHANNEL_RUN_CONTEXT: runContext },
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.on('close', () => done(out));
    child.stdin.end(JSON.stringify(event));
  });
}
