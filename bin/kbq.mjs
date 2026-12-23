#!/usr/bin/env node
// kbq: search the bridge's knowledge base (课堂精练 notes) from a shell.
//   kbq <words…>      conventions and lessons, best entries word for word, then the notes worth reading
// Talks to the running bridge over kb.sock, so it sees what the current chat
// may see (inside a bridge run) and counts as having shown those entries.
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';

const query = process.argv.slice(2).join(' ').trim();
if (!query || query === '-h' || query === '--help') {
  console.log('用法：kbq <关键词…>    检索知识库：先列相关的约定和教训，再列条目原文，最后是值得读的篇名');
  process.exit(query ? 0 : 1);
}

let ctx = {};
try {
  ctx = JSON.parse(readFileSync(process.env.LARK_CHANNEL_RUN_CONTEXT ?? '', 'utf8'));
} catch {
  ctx = {};
}
const profileDir = process.env.LARK_CHANNEL_RUN_CONTEXT
  ? dirname(dirname(process.env.LARK_CHANNEL_RUN_CONTEXT))
  : join(process.env.LARK_CHANNEL_HOME ?? join(process.env.HOME ?? '', '.lark-channel'), 'profiles', process.env.LARK_CHANNEL_PROFILE ?? 'claude');
const socketPath = process.env.KB_SOCKET ?? join(profileDir, 'kb.sock');

const socket = createConnection(socketPath);
let reply = '';
const timer = setTimeout(() => fail('检索服务 5 秒没有回应'), 5000);
function fail(reason) {
  console.error(`kbq：${reason}。可以改用 grep -ril <关键词> <notesDir>/global <notesDir>/global-external <notesDir>/external`);
  process.exit(2);
}
socket.setEncoding('utf8');
socket.on('connect', () =>
  socket.write(`${JSON.stringify({ op: 'search', query, scope: ctx.scope, messageIds: ctx.messageIds ?? [] })}\n`),
);
socket.on('data', (chunk) => {
  reply += chunk;
  const nl = reply.indexOf('\n');
  if (nl === -1) return;
  clearTimeout(timer);
  let answer;
  try {
    answer = JSON.parse(reply.slice(0, nl));
  } catch {
    fail('检索服务的回复读不懂');
  }
  if (!answer.ok) fail(`检索失败（${answer.reason}）`);
  const result = answer.result;
  if (!result || [result.rules, result.snippets, result.notes].every((list) => (list ?? []).length === 0)) {
    console.log('没有相关的知识条目。换几个关键词再试，或按地图打开主题目录。');
    process.exit(0);
  }
  if (result.notesDir) console.log(`notesDir: ${result.notesDir}\n`);
  for (const r of result.rules ?? []) console.log(`[${r.kind} ${r.id}] ${r.text}\n`);
  for (const s of result.snippets ?? []) console.log(`[${s.note}#${s.id}] ${s.text}\n`);
  if ((result.notes ?? []).length > 0) console.log(`可能相关的篇：\n${result.notes.map((n) => `  ${n}`).join('\n')}`);
  process.exit(0);
});
socket.on('error', (err) => fail(`连不上检索服务（${err.code ?? err.message}），bridge 可能没在运行`));
