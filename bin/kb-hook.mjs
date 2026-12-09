#!/usr/bin/env node
// Claude Code PostToolUse hook installed by lark-channel-bridge on its runs:
// after a tool call, asks the bridge's knowledge search (kb.sock) whether the
// call turned up something the knowledge base has a rule for — a device SN, a
// frame, an error the tool returned, the skill being opened — and hands the
// agent those entries as additional context. Usage: kb-hook.mjs <socketPath>
//
// Fails silent: no run context, no bridge, no match, a slow answer — nothing
// is printed and the tool call goes on as if the hook were not there.
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';

const socketPath = process.argv[2];
const TIMEOUT_MS = 1500;
const MAX_TEXT = 8000;

const quit = () => process.exit(0);
setTimeout(quit, TIMEOUT_MS).unref();

function clip(value) {
  if (typeof value === 'string') return value.slice(0, MAX_TEXT);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of ['stdout', 'stderr', 'error', 'content']) {
      if (typeof value[key] === 'string') out[key] = value[key].slice(0, MAX_TEXT);
    }
    return out;
  }
  return undefined;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', () => {
  let event;
  let ctx;
  try {
    event = JSON.parse(input);
    ctx = JSON.parse(readFileSync(process.env.LARK_CHANNEL_RUN_CONTEXT ?? '', 'utf8'));
  } catch {
    return quit();
  }
  if (!socketPath || !ctx?.scope || !Array.isArray(ctx.messageIds)) return quit();
  const request = {
    op: 'hook',
    scope: ctx.scope,
    messageIds: ctx.messageIds,
    session: event.session_id,
    tool: event.tool_name,
    input: event.tool_input ?? {},
    response: clip(event.tool_response),
  };
  const socket = createConnection(socketPath);
  let reply = '';
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
  socket.on('data', (chunk) => {
    reply += chunk;
    const nl = reply.indexOf('\n');
    if (nl === -1) return;
    try {
      const answer = JSON.parse(reply.slice(0, nl));
      if (answer?.ok && typeof answer.context === 'string' && answer.context) {
        process.stdout.write(
          JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: answer.context } }),
        );
      }
    } catch {
      // nothing to add
    }
    quit();
  });
  socket.on('error', quit);
  socket.on('close', quit);
});
