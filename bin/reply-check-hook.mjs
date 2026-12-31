#!/usr/bin/env node
// Claude Code Stop hook：收尾检查。一轮要结束时按 reply-check.mjs 的规则核对最终回复，
// 命中就让 agent 重核一次（每轮最多一次）。用法：reply-check-hook.mjs <profile 目录>
// 开关：<profile>/reply-check.json {"mode":"on"|"log"|"off","off":["numbers"]}，缺省 on。
// 日志：<profile>/reply-check.jsonl，每轮一行，用来算命中率和误拦率。
// 出任何问题都放行。
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { checkReply, contextOf } from './reply-check.mjs';

const MAX_TRANSCRIPT_BYTES = 80_000_000;
const profileDir = process.argv[2];

function readConfig() {
  try {
    return JSON.parse(readFileSync(join(profileDir, 'reply-check.json'), 'utf8'));
  } catch {
    return {};
  }
}

/** 云文档评论、会议发言没有卡片，撤不回旧稿。 */
function exempt() {
  try {
    return JSON.parse(readFileSync(process.env.LARK_CHANNEL_RUN_CONTEXT ?? '', 'utf8')).noReplyCheck === true;
  } catch {
    return false;
  }
}

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const cfg = readConfig();
  const reply = event.last_assistant_message;
  // 后台任务还在跑：这一轮的话不是最终回复。
  const waiting = Array.isArray(event.background_tasks) && event.background_tasks.length > 0;
  if (profileDir && cfg.mode !== 'off' && typeof reply === 'string' && !waiting && !exempt() && statSync(event.transcript_path).size <= MAX_TRANSCRIPT_BYTES) {
    const entries = readFileSync(event.transcript_path, 'utf8')
      .split('\n')
      .flatMap((line) => {
        try {
          return line ? [JSON.parse(line)] : [];
        } catch {
          return [];
        }
      });
    const found = checkReply(reply, contextOf(entries), Array.isArray(cfg.off) ? cfg.off : []);
    const block = found.length > 0 && !event.stop_hook_active && cfg.mode !== 'log';
    // 先写判定再写日志：日志写不进去也不影响。
    if (block) {
      const list = found.map((f, i) => `${i + 1}. 「${f.quote.slice(0, 160)}」：${f.ask}`).join('\n');
      process.stdout.write(
        JSON.stringify({
          decision: 'block',
          reason:
            `【收尾检查】刚才的回复先没有发出，有 ${found.length} 处像是以前反复犯过的错：\n${list}\n` +
            '逐条核对（只做只读核对，不扩大任务范围）。要改就把完整回复重写一遍，直接给最终版，不提这次检查；' +
            '核对后确认原文没问题，就只回一行 [[REPLY_OK]]，原文会照发。',
        }),
      );
    }
    appendFileSync(
      join(profileDir, 'reply-check.jsonl'),
      `${JSON.stringify({
        ts: new Date().toISOString(),
        session: event.session_id,
        again: event.stop_hook_active === true,
        block,
        ok: reply.includes('[[REPLY_OK]]'),
        found: found.map((f) => ({ rule: f.rule, quote: f.quote.slice(0, 200) })),
      })}\n`,
      { mode: 0o600 },
    );
  }
} catch {
  // 放行
}
