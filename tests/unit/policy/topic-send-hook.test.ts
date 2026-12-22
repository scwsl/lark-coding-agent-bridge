import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkHtmlFileSend, checkTopicSend } from '../../../bin/topic-send-hook.mjs';
import { topicSendHookSettings } from '../../../src/agent/claude/adapter';

const ctx = {
  mode: 'topic',
  threadId: 'omt_1',
  chatId: 'oc_cur',
  senders: [{ openId: 'ou_me', type: 'user' }, { openId: 'ou_bot', type: 'bot' }],
  messageIds: ['om_a', 'om_last'],
};

describe('话题发送守卫 checkTopicSend', () => {
  it('命中：send 到当前会话，给出可抄的 reply 命令', () => {
    const hit = checkTopicSend('lark-cli im +messages-send --as bot --chat-id oc_cur --image ./x.png', ctx);
    expect(hit?.reason).toContain('lark-cli im +messages-reply --message-id om_last --reply-in-thread --as bot --image ./x.png');
  });

  it('命中且没带 --as 时补 --as bot；--chat-id=xxx 写法', () => {
    const hit = checkTopicSend('lark-cli im +messages-send --chat-id=oc_cur --text hi', ctx);
    expect(hit?.reason).toContain('lark-cli im +messages-reply --as bot --message-id om_last --reply-in-thread --text hi');
    expect(hit?.reason).not.toContain('oc_cur');
  });

  it('带引号、空格、换行的内容原样保留（重新加引号）', () => {
    const cmd = `lark-cli im +messages-send --as bot --chat-id "oc_cur" --text "第一行\n it's a & b | c"`;
    const hit = checkTopicSend(cmd, ctx);
    expect(hit).not.toBeNull();
    expect(hit!.reason).toContain(`--text '第一行\n it'\\''s a & b | c'`);
  });

  it('管道、&&、分号后的命令也识别；前面无关命令不影响', () => {
    expect(checkTopicSend('cd /tmp && ls | cat; lark-cli im +messages-send --chat-id oc_cur --file ./a.csv', ctx)).not.toBeNull();
    expect(checkTopicSend('echo hi\nlark-cli im +messages-send --chat-id oc_cur --text x', ctx)).not.toBeNull();
  });

  it('绝对路径 lark-cli、bash -c 包裹、原生 messages create', () => {
    expect(checkTopicSend('/opt/homebrew/bin/lark-cli im +messages-send --chat-id oc_cur --text x', ctx)).not.toBeNull();
    expect(checkTopicSend(`bash -c 'lark-cli im +messages-send --chat-id oc_cur --text x'`, ctx)).not.toBeNull();
    expect(checkTopicSend('lark-cli im messages create --chat-id oc_cur --text x', ctx)).not.toBeNull();
  });

  it('p2p 话题：--user-id 指向当前发送者命中，指向 bot 或别人不拦', () => {
    const p2p = { ...ctx, chatType: 'p2p' };
    expect(checkTopicSend('lark-cli im +messages-send --user-id ou_me --text x', p2p)).not.toBeNull();
    expect(checkTopicSend('lark-cli im +messages-send --user-id ou_other --text x', p2p)).toBeNull();
    expect(checkTopicSend('lark-cli im +messages-send --user-id ou_bot --text x', p2p)).toBeNull();
  });

  it('群话题里私信发起人（--user-id）不拦：那是私信，不是当前会话；会话类型未知也放行（W49 D4）', () => {
    expect(checkTopicSend('lark-cli im +messages-send --as bot --user-id ou_me --text x', { ...ctx, chatType: 'group' })).toBeNull();
    expect(checkTopicSend('lark-cli im +messages-send --as bot --user-id ou_me --text x', ctx)).toBeNull();
    // 群话题里 --chat-id 当前群仍拦
    expect(checkTopicSend('lark-cli im +messages-send --chat-id oc_cur --text x', { ...ctx, chatType: 'group' })).not.toBeNull();
  });

  it('不命中：别的 chat、reply、其他子命令', () => {
    expect(checkTopicSend('lark-cli im +messages-send --chat-id oc_other --text x', ctx)).toBeNull();
    expect(checkTopicSend('lark-cli im +messages-reply --message-id om_a --reply-in-thread --text x', ctx)).toBeNull();
    expect(checkTopicSend('lark-cli im +chat-messages-list --chat-id oc_cur', ctx)).toBeNull();
    expect(checkTopicSend('echo "lark-cli im +messages-send --chat-id oc_cur"', ctx)).toBeNull();
  });

  it('不命中：非话题模式', () => {
    const cmd = 'lark-cli im +messages-send --chat-id oc_cur --text x';
    expect(checkTopicSend(cmd, { ...ctx, mode: 'group', threadId: undefined })).toBeNull();
    expect(checkTopicSend(cmd, { ...ctx, mode: 'p2p' })).toBeNull();
  });

  it('异常放行：缺 messageIds、空 ctx、非字符串命令', () => {
    const cmd = 'lark-cli im +messages-send --chat-id oc_cur --text x';
    expect(checkTopicSend(cmd, { ...ctx, messageIds: [] })).toBeNull();
    expect(checkTopicSend(cmd, null)).toBeNull();
    expect(checkTopicSend(undefined as unknown as string, ctx)).toBeNull();
  });
});

describe('HTML 发送守卫 checkHtmlFileSend', () => {
  it.each([
    'lark-cli im +messages-reply --as bot --message-id om_a --reply-in-thread --file ./report.html',
    'lark-cli im +messages-send --chat-id oc_x --file="./API-773 方案.html"',
    'cd out && /opt/homebrew/bin/lark-cli im +messages-send --user-id ou_x --file a.HTM',
    `bash -c 'lark-cli im +messages-reply --message-id om_a --file r.html'`,
    'F=日报.html; lark-cli im +messages-reply --message-id om_a --file "./$F"',
    'for f in a.xlsx b.html; do lark-cli im +messages-reply --message-id om_a --file "$f"; done',
    'lark-cli im files create --as bot --file r.html',
  ])('拦：%s', (cmd) => {
    expect(checkHtmlFileSend(cmd)?.reason).toContain('occam-html-publish publish');
  });

  it.each([
    'occam-html-publish publish --category dev --file r.html --title x --update',
    'lark-cli im +messages-reply --message-id om_a --file ./data.csv',
    'lark-cli im +messages-reply --message-id om_a --markdown "[报告.html](https://x/file/y)"',
    'lark-cli drive +upload --as bot --file r.html --folder-token f',
    'python3 build.py > r.html; F=a.csv; lark-cli im +messages-reply --message-id om_a --file "$F"',
    'echo "lark-cli im +messages-send --file r.html"',
  ])('不拦：%s', (cmd) => {
    expect(checkHtmlFileSend(cmd)).toBeNull();
  });
});

describe('话题发送守卫：钩子进程与 settings', () => {
  const run = (env: Record<string, string>, command: string) =>
    spawnSync(process.execPath, ['bin/topic-send-hook.mjs'], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });

  it('命中时输出 deny；读不到 run-context 时无输出（放行）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'topic-hook-'));
    const file = join(dir, 'c.json');
    writeFileSync(file, JSON.stringify(ctx));
    const cmd = 'lark-cli im +messages-send --chat-id oc_cur --text x';
    const hit = run({ LARK_CHANNEL_RUN_CONTEXT: file }, cmd);
    expect(JSON.parse(hit.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(run({ LARK_CHANNEL_RUN_CONTEXT: join(dir, 'missing.json') }, cmd).stdout).toBe('');
    expect(run({ LARK_CHANNEL_RUN_CONTEXT: '' }, cmd).stdout).toBe('');
  });

  it('HTML 发送守卫不依赖 run-context', () => {
    const out = run({ LARK_CHANNEL_RUN_CONTEXT: '' }, 'lark-cli im +messages-reply --message-id om_a --file r.html');
    expect(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('settings 只挂在 Bash 上', () => {
    const s = topicSendHookSettings('/r', '/n');
    expect(s.hooks.PreToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: '"/n" "/r/bin/topic-send-hook.mjs"', timeout: 10 }] },
    ]);
  });
});
