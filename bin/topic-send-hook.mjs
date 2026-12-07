#!/usr/bin/env node
// Claude Code PreToolUse hook: 话题发送守卫。
// 在话题里，`lark-cli im +messages-send --chat-id <当前会话>` 会把消息发到会话主界面，
// 而不是当前话题。命中时拒绝，并给出 `+messages-reply --reply-in-thread` 的替代命令。
// 读不到 run-context、解析异常等一律放行（只在确定命中时才拦）。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** 按 shell 规则切词：引号、反斜杠、$'..'；管道/分号/&&/||/换行切成独立段。 */
export function splitSegments(command) {
  const segments = [];
  let tokens = [];
  let cur = '';
  let has = false;
  let q = null;
  const endTok = () => {
    if (has) tokens.push(cur);
    cur = '';
    has = false;
  };
  const endSeg = () => {
    endTok();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (q) {
      if (c === q) q = null;
      else if (q === '"' && c === '\\' && i + 1 < command.length && /["\\$`]/.test(command[i + 1])) cur += command[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (c === '\\' && i + 1 < command.length) {
      if (command[i + 1] === '\n') i++;
      else {
        cur += command[++i];
        has = true;
      }
    } else if (c === ' ' || c === '\t') endTok();
    else if (c === '\n' || c === ';' || c === '|' || c === '&') endSeg();
    else if (c === '(' || c === ')') endSeg();
    else {
      cur += c;
      has = true;
    }
  }
  endSeg();
  return segments;
}

function shq(s) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

const TARGET_FLAGS = ['--chat-id', '--user-id'];

/** 一段命令里 lark-cli 发消息调用的位置（返回参数 token 列表），没有则 null。 */
function sendArgs(tokens) {
  const at = tokens.findIndex((t) => /(^|\/)lark-cli$/.test(t));
  if (at < 0) return null;
  const rest = tokens.slice(at + 1);
  const im = rest.indexOf('im');
  if (im < 0) return null;
  const after = rest.slice(im + 1);
  if (after[0] === '+messages-send') return after.slice(1);
  if (after[0] === 'messages' && after[1] === 'create') return after.slice(2);
  return null;
}

function flagValue(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

/**
 * 判定一条 Bash 命令。命中返回 { reason }，否则 null。
 * ctx 即 LARK_CHANNEL_RUN_CONTEXT 指向的 JSON。
 */
export function checkTopicSend(command, ctx, depth = 0) {
  try {
    if (!ctx || ctx.mode !== 'topic' || !ctx.threadId || typeof command !== 'string') return null;
    const anchor = Array.isArray(ctx.messageIds) ? ctx.messageIds[ctx.messageIds.length - 1] : undefined;
    if (!anchor) return null;
    for (const tokens of splitSegments(command)) {
      // bash -c '...' / eval "..." 之类：对含 lark-cli 的长 token 递归
      if (depth < 3 && tokens.some((t) => /(^|\/)(bash|sh|zsh|eval|xargs|env)$/.test(t))) {
        for (const t of tokens) {
          if (/\s/.test(t) && t.includes('lark-cli')) {
            const hit = checkTopicSend(t, ctx, depth + 1);
            if (hit) return hit;
          }
        }
      }
      const args = sendArgs(tokens);
      if (!args) continue;
      const chatId = flagValue(args, '--chat-id');
      const userId = flagValue(args, '--user-id');
      const senders = Array.isArray(ctx.senders) ? ctx.senders : [];
      const toChat = chatId !== undefined && chatId === ctx.chatId;
      // `--user-id <sender>` is this conversation only in a private chat's topic;
      // in a group's topic it is a direct message to that person — let it go
      // (主人 2026-12-07 定). Unknown chat type: treat as a direct message too.
      const toSender =
        ctx.chatType === 'p2p' &&
        chatId === undefined &&
        userId !== undefined &&
        senders.some((s) => s && s.openId === userId && s.type !== 'bot');
      if (!toChat && !toSender) continue;
      const kept = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (TARGET_FLAGS.includes(a)) {
          i++;
          continue;
        }
        if (TARGET_FLAGS.some((f) => a.startsWith(`${f}=`))) continue;
        kept.push(a);
      }
      const hasAs = kept.some((a) => a === '--as' || a.startsWith('--as='));
      const fix = [
        'lark-cli im +messages-reply',
        ...(hasAs ? [] : ['--as bot']),
        `--message-id ${anchor}`,
        '--reply-in-thread',
        ...kept.map(shq),
      ].join(' ');
      return {
        reason:
          '当前在话题里，`+messages-send --chat-id/--user-id` 会把消息发到会话主界面而不是当前话题。' +
          `请改用话题回复，直接照抄重试：\n${fix}`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    input += c;
  });
  process.stdin.on('end', () => {
    try {
      const event = JSON.parse(input);
      const file = process.env.LARK_CHANNEL_RUN_CONTEXT;
      if (event.tool_name !== 'Bash' || !file) return process.exit(0);
      const ctx = JSON.parse(readFileSync(file, 'utf8'));
      const hit = checkTopicSend(String(event.tool_input?.command ?? ''), ctx);
      if (hit) {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: hit.reason,
            },
          }),
        );
      }
    } catch {
      /* 放行 */
    }
    process.exit(0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
