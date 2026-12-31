#!/usr/bin/env node
// Claude Code PreToolUse hook: 话题发送守卫。
// 在话题里，`lark-cli im +messages-send --chat-id <当前会话>` 会把消息发到会话主界面，
// 而不是当前话题。命中时拒绝，并给出 `+messages-reply --reply-in-thread` 的替代命令。
// 读不到 run-context、解析异常等一律放行（只在确定命中时才拦）。
// 另含 HTML 发送守卫（主人 2026-12-22 定）：不论谁发起、发到哪里，都不把 .html 当文件发，
// 改用 occam-html-publish 发成在线文档、回复里贴链接。这一条不需要 run-context。
// 外部群附件守卫（主人 2026-12-31 定）：含外部成员的会话里不发文件、图片、音视频，谁发起都一样；
// 查不到会话是不是外部群时也不发。只在命令确实带附件时才查一次群信息。
// 还有按名字结束进程的守卫（主人 2026-12-27 定）：macOS 的 pkill / pgrep / killall 遇到第一个
// 匹配词就不再认选项，写在后面的选项会被当成又一个匹配词，误杀一大片无关进程。
import { spawnSync } from 'node:child_process';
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

const HTML_FILE = /\.html?$/i;
const FILE_FLAGS = ['--file', '--attachment', '--attachments'];

/** 展开命令里直接赋值的变量（X=a.html、for X in a.html b.csv），返回可能的取值；没有变量就是原值。 */
function possibleValues(value, command) {
  const m = /\$\{?([A-Za-z_]\w*)\}?/.exec(value);
  if (!m) return [value];
  const found = [];
  const assign = new RegExp(`(?:^|[\\s;&|(])${m[1]}=("[^"]*"|'[^']*'|[^\\s;&|]+)`, 'g');
  const loop = new RegExp(`\\bfor\\s+${m[1]}\\s+in\\s+([^;\\n]+)`, 'g');
  for (const hit of command.matchAll(assign)) found.push(hit[1].replace(/^["']|["']$/g, ''));
  for (const hit of command.matchAll(loop)) found.push(...hit[1].trim().split(/\s+/).map((v) => v.replace(/^["']|["']$/g, '')));
  return [value, ...found.map((v) => value.replace(m[0], v))];
}

/** 判定命令是否把 .html 当文件发到飞书消息里。命中返回 { reason }，否则 null。 */
export function checkHtmlFileSend(command, depth = 0, whole = command) {
  try {
    if (typeof command !== 'string' || !/\.html?/i.test(whole)) return null;
    for (const tokens of splitSegments(command)) {
      if (depth < 3 && tokens.some((t) => /(^|\/)(bash|sh|zsh|eval|xargs|env)$/.test(t))) {
        for (const t of tokens) {
          if (/\s/.test(t) && t.includes('lark-cli')) {
            const hit = checkHtmlFileSend(t, depth + 1, whole);
            if (hit) return hit;
          }
        }
      }
      const at = tokens.findIndex((t) => /(^|\/)lark-cli$/.test(t));
      if (at < 0) continue;
      const args = tokens.slice(at + 1);
      const im = args.indexOf('im');
      if (im < 0) continue;
      const [sub, verb] = args.slice(im + 1);
      if (!['+messages-send', '+messages-reply'].includes(sub) && !(sub === 'files' && verb === 'create')) continue;
      for (const flag of FILE_FLAGS) {
        const value = flagValue(args, flag);
        const file = value && possibleValues(value, whole).find((v) => HTML_FILE.test(v.trim()));
        if (!file) continue;
        return {
          reason:
            '不能把 HTML 当文件发（主人 2026-12-22 定，对所有人和定时任务都生效）。先发成在线文档：\n' +
            `occam-html-publish publish --category <meeting|patrol|triage|dev|report|kb|tmp> --file ${shq(file)} --title "<标题>" --update\n` +
            '再把输出里的 link 字段（[文件名](url)）贴进回复，要另发消息时用 --markdown。非主人发起的任务也能用这个命令；' +
            '发布失败就照实说明，不要换个写法再发文件。',
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

const ATTACH_FLAGS = ['--file', '--image', '--video', '--audio'];
const ATTACH_TYPES = /^(?:file|image|media|audio|video|folder)$/;

/** 变量展开后的确定取值；还带着变量或命令替换的不算。 */
function literalValues(value, command) {
  return possibleValues(value, command).filter((v) => v && !/[$`]/.test(v));
}

/** 命令里所有「往会话发附件」的目标：{ chat } / { message }，写成变量又展开不了的是 { unknown: true }。 */
export function attachmentTargets(command, depth = 0, whole = command) {
  const out = [];
  if (typeof command !== 'string' || !command.includes('lark-cli')) return out;
  for (const tokens of splitSegments(command)) {
    if (depth < 3 && tokens.some((t) => /(^|\/)(bash|sh|zsh|eval|xargs|env)$/.test(t))) {
      for (const t of tokens) if (/\s/.test(t) && t.includes('lark-cli')) out.push(...attachmentTargets(t, depth + 1, whole));
    }
    const at = tokens.findIndex((t) => /(^|\/)lark-cli$/.test(t));
    if (at < 0) continue;
    const args = tokens.slice(at + 1);
    const im = args.indexOf('im');
    if (im < 0 || !['+messages-send', '+messages-reply'].includes(args[im + 1])) continue;
    const attached =
      ATTACH_FLAGS.some((f) => flagValue(args, f) !== undefined) || ATTACH_TYPES.test(flagValue(args, '--msg-type') ?? '');
    if (!attached || args.includes('--dry-run')) continue;
    for (const [flag, key] of [['--chat-id', 'chat'], ['--message-id', 'message']]) {
      const value = flagValue(args, flag);
      if (value === undefined) continue;
      const ids = literalValues(value, whole);
      out.push(...(ids.length ? ids.map((id) => ({ [key]: id })) : [{ unknown: true }]));
    }
  }
  return out;
}

function larkGet(path) {
  const r = spawnSync('lark-cli', ['api', 'GET', path, '--as', 'bot'], { encoding: 'utf8', timeout: 4000 });
  const text = r.stdout ?? '';
  const body = JSON.parse(text.slice(text.indexOf('{')));
  return body.data ?? body;
}

/** 会话是否含外部成员：true / false，查不到返回 undefined。 */
export function isExternalChat(chatId, get = larkGet) {
  try {
    const { external } = get(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    return typeof external === 'boolean' ? external : undefined;
  } catch {
    return undefined;
  }
}

function chatOfMessage(messageId, ctx, get) {
  if (ctx?.chatId && Array.isArray(ctx.messageIds) && ctx.messageIds.includes(messageId)) return ctx.chatId;
  try {
    return get(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`).items?.[0]?.chat_id;
  } catch {
    return undefined;
  }
}

/** 判定命令是否往外部会话发附件。命中（或核实不了）返回 { reason }，否则 null。 */
export function checkExternalAttachment(command, ctx, get = larkGet) {
  const seen = new Map();
  for (const t of attachmentTargets(command)) {
    const chat = t.unknown ? undefined : (t.chat ?? chatOfMessage(t.message, ctx, get));
    if (chat && !seen.has(chat)) seen.set(chat, isExternalChat(chat, get));
    const external = chat ? seen.get(chat) : undefined;
    if (external === false) continue;
    return {
      reason: external
        ? '目标会话是外部群（含公司外成员），不能往里发文件、图片或音视频（主人 2026-12-31 定，谁发起都一样）。' +
          '内部资料的正文和在线文档链接也不要贴进去。不要换个写法再发：告诉对方本群有外部成员、资料不能发在这里，要资料的内部同事请私聊我。'
        : '核实不了目标会话是不是外部群，附件先不发（主人 2026-12-31 定）。会话或消息 id 用变量写的，改成直接写 id 再试一次；' +
          '仍查不到就照实说明没发出去。',
    };
  }
  return null;
}

const BY_NAME = /^(?:\/usr)?(?:\/bin\/)?(pkill|pgrep|killall)$/;
/** 后面还要跟一个取值的单字母选项。 */
const VALUE_LETTERS = { pkill: 'FGPUdgtu', pgrep: 'FGPUdgtu', killall: 'utc' };
/** 出现在命令名前面、不改变「这一段是在执行它」的词。 */
const LEADING = /^(?:sudo|command|exec|nohup|time|timeout|env|xargs|setsid|caffeinate|if|then|elif|else|while|until|do|!|\{|-.*|\d+[smh]?|[A-Za-z_]\w*=.*|(?:\/\S*)?\/(?:sudo|env|xargs|timeout|nohup))$/;
/** 会把参数当命令执行的程序：里面带空格的整段参数要递归检查。 */
const RUNS_ARGS = /(?:^|\/)(?:bash|sh|zsh|dash|ksh|eval|xargs|env|ssh|sudo|su|timeout|nohup|lockf|script|osascript)$|\.sh$/;

/** 判定 pkill / pgrep / killall 的选项是否写在了匹配词后面。命中返回 { reason }，否则 null。 */
export function checkProcessMatch(command, depth = 0) {
  try {
    if (typeof command !== 'string' || !/pkill|pgrep|killall/.test(command)) return null;
    for (const tokens of splitSegments(command)) {
      if (depth < 3 && tokens.some((t) => RUNS_ARGS.test(t))) {
        for (const t of tokens) {
          const hit = /\s/.test(t) ? checkProcessMatch(t, depth + 1) : null;
          if (hit) return hit;
        }
      }
      const at = tokens.findIndex((t) => BY_NAME.test(t));
      if (at < 0 || !tokens.slice(0, at).every((t) => LEADING.test(t))) continue;
      const tool = BY_NAME.exec(tokens[at])[1];
      const args = tokens.slice(at + 1);
      let i = 0;
      for (; i < args.length && /^-./.test(args[i]) && args[i] !== '--'; i++) {
        const last = args[i].at(-1);
        // -f、-u root、-fu root：最后一个字母要取值就把下一个词也跳过；-9 / -TERM 是信号。
        if (/^-[A-Za-z]{1,3}$/.test(args[i]) && VALUE_LETTERS[tool].includes(last)) i++;
      }
      if (args[i] === '--') continue;
      const late = args.slice(i + 1).filter((t) => /^-[A-Za-z0-9]+$/.test(t));
      if (!late.length) continue;
      const rest = args.slice(i).filter((t) => !late.includes(t));
      const fixed = [tool, ...args.slice(0, i), ...late, ...rest.map(shq)].join(' ');
      return {
        reason:
          `这条 ${tool} 把选项 ${late.join(' ')} 写在了匹配词后面。macOS 遇到第一个匹配词就不再认选项，` +
          '后面的选项会被当成又一个匹配词，命中一大片无关进程（2026-12-26 因此误杀了主人的飞书和 IDEA）。' +
          `先只列不杀，看清楚名单再按 PID 结束：\n${fixed.replace(/^(?:pkill|killall)(?: -(?:\d+|SIG[A-Z]+|KILL|TERM|HUP|INT|STOP|CONT))?/, 'pgrep -l')}\n` +
          '然后对要结束的那几个写 kill <PID>。',
      };
    }
    return null;
  } catch {
    return null;
  }
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }),
  );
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
      if (event.tool_name !== 'Bash') return process.exit(0);
      const command = String(event.tool_input?.command ?? '');
      const always = checkHtmlFileSend(command) ?? checkProcessMatch(command);
      const file = process.env.LARK_CHANNEL_RUN_CONTEXT;
      let ctx = null;
      try {
        if (file) ctx = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        /* 没有 run-context：话题守卫放行，外部群照查 */
      }
      const hit = always ?? checkTopicSend(command, ctx) ?? checkExternalAttachment(command, ctx);
      if (hit) deny(hit.reason);
    } catch {
      /* 放行 */
    }
    process.exit(0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
