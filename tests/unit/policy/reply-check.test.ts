import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkReply, contextOf, type ReplyContext } from '../../../bin/reply-check.mjs';
import { translateEvent } from '../../../src/agent/claude/stream-json.js';
import { replyCheckHookSettings } from '../../../src/agent/claude/adapter.js';
import { finalAnswerState, initialState, reduce, type RunState } from '../../../src/card/run-state.js';
import type { AgentEvent } from '../../../src/agent/types.js';

const DB = ['Bash prodq.sh prod-eur mysql'];
const LOGS = ['Bash curl efk-prod-eur.alphaess.com'];
const ctx = (commands: string[] = [], failedCalls = 0, numbers: string[] = []): ReplyContext => ({ commands, failedCalls, numbers: new Set(numbers) });
const rules = (reply: string, c: ReplyContext) => checkReply(reply, c).map((f) => f.rule);

describe('收尾检查规则', () => {
  it.each([
    ['absence', '全平台都没有连过任何系统，两个模块从未登录。', ctx(DB)],
    ['absence', '近 7 天没发过注销验证码，用户应该没有触发成功。', ctx(LOGS)],
    ['cannot', '老平台的故障表查不了，Yearning 只接 MySQL。', ctx(LOGS, 1)],
    ['cannot', 'dev runner 机我登不上去验证，也没有这台机器的登录权限。', ctx(LOGS)],
    ['timing-cause', '超时和 11:14 的发布时间吻合，所以是发布导致的。', ctx(LOGS)],
    ['window', '发布后 internal-api 的 p99 从 120 涨到 310 ms，比发布前明显变慢。', ctx(LOGS)],
    ['numbers', '192.168.3.x 段一共 27 台机器，按用途分三组如下所示。', ctx(LOGS, 0, ['26'])],
  ])('拦：%s「%s」', (rule, reply, c) => expect(rules(reply, c)).toContain(rule));

  it.each([
    ['查过老平台', '全平台都没有连过任何系统，两个模块从未登录。', ctx([...DB, 'Bash yq.py EU select 1'])],
    ['写明了范围', '新平台从未登录过这个账号，南通未查，需要的话再补。', ctx(DB)],
    ['标了猜测', '超时和发布时间吻合，可能是发布导致的【猜测】。', ctx(LOGS)],
    ['对齐了时段', '发布后 p99 从 120 涨到 310 ms，前一天同一时段是 118 ms。', ctx(LOGS)],
    ['试过两个入口', '老平台的故障表查不了，两个入口都报错。', ctx(LOGS, 2)],
    ['权限规则', '这部分没对外开放，我没有权限给你看这份代码。', ctx(LOGS)],
    ['数字有出处', 'EUR 1,234 台，AUS 100 台，合计 1,334 台设备受影响。', ctx(DB, 0, ['1234', '100'])],
    ['引用别人的话', '> 全平台都没有连过任何系统\n这句话是对方的说法，我来核对一下。', ctx(DB)],
    ['不回复', '[[NO_REPLY]]', ctx(DB)],
  ])('放：%s', (_why, reply, c) => expect(rules(reply, c)).toEqual([]));

  it('依据取自整个会话，失败次数只算最后一条用户消息之后的', () => {
    const got = contextOf([
      { type: 'user', message: { content: '查 26 台' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'yq.py EU' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'permission denied 1,234', is_error: true }] } },
      { type: 'user', message: { content: [{ type: 'text', text: '继续' }] } },
    ]);
    expect(got.failedCalls).toBe(0);
    expect(got.commands).toHaveLength(1);
    expect([...got.numbers]).toEqual(expect.arrayContaining(['26', '1234']));
  });
});

describe('被拦下的回复', () => {
  const ORIGINAL = '原来的完整回复。'.repeat(20);
  const run = (events: AgentEvent[]): string => {
    let s: RunState = initialState;
    for (const e of events) s = reduce(s, e);
    return finalAnswerState(s).blocks.map((b) => (b.kind === 'text' ? b.content : '')).join('');
  };
  const text = (delta: string): AgentEvent => ({ type: 'text', delta });
  const tool: AgentEvent[] = [
    { type: 'tool_use', id: 't', name: 'Bash', input: {} },
    { type: 'tool_result', id: 't', output: '', isError: false },
  ];
  const withdrawn: AgentEvent = { type: 'reply_withdrawn' };
  const done = { type: 'done' } as AgentEvent;

  it('认得钩子的回显，别的 Stop 钩子不认', () => {
    const echo = (t: string) => [...translateEvent({ type: 'user', message: { content: [{ type: 'text', text: t }] } })];
    expect(echo('Stop hook feedback:\n【收尾检查】刚才的回复')).toEqual([withdrawn]);
    expect(echo('Stop hook feedback:\nother')).toEqual([]);
  });
  it('重写了：只留新的一版，中间查过东西也一样', () => {
    const rewritten = '改过的完整回复。'.repeat(20);
    expect(run([text(ORIGINAL), withdrawn, text(rewritten), done])).toBe(rewritten);
    expect(run([...tool, text(ORIGINAL), withdrawn, text('先核对。'), ...tool, text(rewritten), done])).toBe(rewritten);
  });
  it('不用改、什么都没说、中途出错：原文照发', () => {
    expect(run([text(ORIGINAL), withdrawn, text('[[REPLY_OK]]'), done])).toBe(ORIGINAL);
    expect(run([text(ORIGINAL), withdrawn, ...tool, text('核对过了 [[REPLY_OK]]'), done])).toBe(ORIGINAL);
    expect(run([text(ORIGINAL), withdrawn, ...tool, done])).toBe(ORIGINAL);
    expect(run([text(ORIGINAL), withdrawn, { type: 'error', message: 'x' } as AgentEvent])).toBe(ORIGINAL);
  });
  it('只补一句更正：原文和更正都在', () => {
    expect(run([text(ORIGINAL), withdrawn, text('更正：是 26 台。'), done])).toBe(`${ORIGINAL}\n\n更正：是 26 台。`);
  });
  it('钩子指向 profile 目录', () => {
    expect(JSON.stringify(replyCheckHookSettings('/p/run-context/a.json', '/root', '/node'))).toContain('reply-check-hook.mjs\\" \\"/p\\"');
  });
});

describe('reply-check-hook.mjs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reply-check-'));
  writeFileSync(join(dir, 't.jsonl'), '');
  const hook = (event: object, context: object = {}) => {
    writeFileSync(join(dir, 'ctx.json'), JSON.stringify(context));
    return spawnSync(process.execPath, [resolve('bin/reply-check-hook.mjs'), dir], {
      input: JSON.stringify({ transcript_path: join(dir, 't.jsonl'), last_assistant_message: 'dev runner 机我登不上去验证，也没有这台机器的登录权限。', ...event }),
      env: { ...process.env, LARK_CHANNEL_RUN_CONTEXT: join(dir, 'ctx.json') },
      encoding: 'utf8',
    }).stdout;
  };
  it('首次命中才拦；重核过、后台任务没完、不走卡片的都放行', () => {
    expect(JSON.parse(hook({})).decision).toBe('block');
    expect(hook({ stop_hook_active: true })).toBe('');
    expect(hook({ background_tasks: [{}] })).toBe('');
    expect(hook({}, { noReplyCheck: true })).toBe('');
    expect(hook({ transcript_path: '/no/such/file' })).toBe('');
    expect(existsSync(join(dir, 'reply-check.jsonl'))).toBe(true);
  });
  it('开关即时生效', () => {
    writeFileSync(join(dir, 'reply-check.json'), JSON.stringify({ mode: 'log' }));
    expect(hook({})).toBe('');
    writeFileSync(join(dir, 'reply-check.json'), JSON.stringify({ off: ['cannot'] }));
    expect(hook({})).toBe('');
  });
});
