import type { AgentEvent } from '../types';

interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface ClaudeRawEvent {
  type?: string;
  subtype?: string;
  /** On a synthetic assistant message: why the API call failed. */
  error?: string;
  rate_limit_info?: {
    status?: string;
    resetsAt?: number;
    rateLimitType?: string;
    /** Every window's fill, e.g. `{ five_hour: { utilization: 0.14, resetsAt: 1792563600 } }`. */
    unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: unknown } | null | undefined>;
  };
  session_id?: string;
  cwd?: string;
  model?: string;
  message?: { content?: ContentBlock[] };
  /** Set on messages from inside a subagent (Agent/Task tool) — the id of the
   * parent's tool_use that spawned it. Absent or null for the main agent. */
  parent_tool_use_id?: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  total_cost_usd?: number;
  num_turns?: number;
  /** `system/background_tasks_changed`: the full list of running background tasks. */
  tasks?: unknown[];
  /** On a subagent's messages: the subagent (task) id. */
  agent_id?: string;
  /** `system/task_notification`: a background task stopped. */
  task_id?: string;
  status?: string;
  summary?: string;
  /** On `result`: the turn ended in an error, whatever the subtype says. */
  is_error?: boolean;
  result?: unknown;
  errors?: unknown;
}

const FAILURE_MAX_CHARS = 300;

/** What a `result` line flagged as failed says went wrong; undefined when it did not fail. */
function failureOf(evt: ClaudeRawEvent): string | undefined {
  if (evt.is_error !== true && (evt.subtype === undefined || evt.subtype === 'success')) return undefined;
  const errors = Array.isArray(evt.errors) ? evt.errors.filter((e) => typeof e === 'string').join('; ') : '';
  const said = (typeof evt.result === 'string' ? evt.result.trim() : '') || errors.trim();
  return (said || evt.subtype || 'error').slice(0, FAILURE_MAX_CHARS);
}

/** How a task's failure summary says the quota refused it. */
const QUOTA_FAILURE = /error type rate_limit|HTTP 429|hit your (?:\w+ )?limit|usage limit/i;

function textOf(content: ContentBlock[] | undefined): string {
  return (content ?? [])
    .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .join('')
    .trim();
}

/** How Claude Code echoes the block of our Stop hook (the reason written in bin/reply-check-hook.mjs). */
const REPLY_CHECK_FEEDBACK = 'Stop hook feedback:\n【收尾检查】';

/** A user message's content is a plain string in some versions. */
function blocksOf(content: ContentBlock[] | string): ContentBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

export function* translateEvent(raw: unknown): Generator<AgentEvent> {
  if (!raw || typeof raw !== 'object') return;
  const evt = raw as ClaudeRawEvent;

  // A subagent's own text, tool calls and results are its working, not the
  // answer: the main agent gets the subagent's report as the Agent tool's
  // result. Rendering them made one review run's card carry five full
  // subagent reports, past Feishu's card size limit (230025) — every update
  // after that was rejected and the card froze mid-run.
  // What it is doing still matters, though: a subagent can work for half an
  // hour while the main agent just waits, and without a sign of life the run
  // looks stuck. So only its activity comes through, never its content.
  if (typeof evt.parent_tool_use_id === 'string' && evt.parent_tool_use_id) {
    if (evt.type !== 'assistant') return;
    // The subagent's request was refused for quota: it stops here, and the
    // account the whole process runs on is spent.
    if (evt.error === 'rate_limit') {
      const message = textOf(evt.message?.content);
      yield {
        type: 'subagent_rate_limited',
        ...(evt.agent_id ? { taskId: evt.agent_id } : {}),
        ...(message ? { message } : {}),
        at: Date.now(),
      };
      return;
    }
    const tool = evt.message?.content?.find((b) => b.type === 'tool_use' && b.name);
    const description = (tool?.input as { description?: unknown } | undefined)?.description;
    yield {
      type: 'subagent_activity',
      parentToolUseId: evt.parent_tool_use_id,
      ...(tool?.name ? { tool: tool.name } : {}),
      ...(typeof description === 'string' && description.trim()
        ? { description: description.trim() }
        : {}),
      at: Date.now(),
    };
    return;
  }

  if (evt.type === 'system' && evt.subtype === 'background_tasks_changed') {
    yield { type: 'background', count: Array.isArray(evt.tasks) ? evt.tasks.length : 0 };
    return;
  }

  // A background task stopped (2.1.309: `{ subtype: "task_notification",
  // task_id, tool_use_id, status, summary }`). A subagent cut off by the quota
  // reports `status: "failed"` with a summary like "Agent … failed: Agent
  // terminated early due to an API error: You've hit your session limit …
  // (error type rate_limit, HTTP 429 …)".
  if (evt.type === 'system' && evt.subtype === 'task_notification') {
    if (evt.status === 'failed' && typeof evt.summary === 'string' && QUOTA_FAILURE.test(evt.summary)) {
      yield {
        type: 'subagent_rate_limited',
        ...(evt.task_id ? { taskId: evt.task_id } : {}),
        message: evt.summary,
        at: Date.now(),
      };
    }
    return;
  }

  if (evt.type === 'system' && evt.subtype === 'init') {
    yield {
      type: 'system',
      sessionId: evt.session_id,
      cwd: evt.cwd,
      model: evt.model,
    };
    return;
  }

  if (evt.type === 'rate_limit_event' && evt.rate_limit_info) {
    const info = evt.rate_limit_info;
    const windows = quotaWindows(info.unifiedWindows);
    yield {
      type: 'rate_limit',
      blocked: info.status === 'rejected',
      ...(info.rateLimitType ? { limitType: info.rateLimitType } : {}),
      // Claude reports epoch seconds.
      ...(typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt * 1000 } : {}),
      ...(windows.length > 0 ? { windows } : {}),
      at: Date.now(),
    };
    return;
  }

  // Claude Code turns a quota refusal into an assistant message flagged
  // `error: "rate_limit"` ("You've hit your limit · resets …"). It is the
  // reason the run stopped, not part of the answer.
  if (evt.type === 'assistant' && evt.error === 'rate_limit') {
    const message = textOf(evt.message?.content);
    yield { type: 'rate_limit', blocked: true, ...(message ? { message } : {}), at: Date.now() };
    return;
  }

  if (evt.type === 'assistant' && evt.message?.content) {
    for (const block of evt.message.content) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text) {
        yield { type: 'text', delta: block.text };
      } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
        yield { type: 'thinking', delta: block.thinking };
      } else if (block.type === 'tool_use' && block.id && block.name) {
        yield { type: 'tool_use', id: block.id, name: block.name, input: block.input };
      }
    }
    return;
  }

  if (evt.type === 'user' && evt.message?.content) {
    if (textOf(blocksOf(evt.message.content)).startsWith(REPLY_CHECK_FEEDBACK)) {
      yield { type: 'reply_withdrawn' };
      return;
    }
    for (const block of evt.message.content) {
      if (block.type === 'tool_result' && block.tool_use_id) {
        const output =
          typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
        yield {
          type: 'tool_result',
          id: block.tool_use_id,
          output,
          isError: block.is_error === true,
        };
      }
    }
    return;
  }

  if (evt.type === 'result') {
    if (evt.usage) {
      // Claude counts cache reads / writes apart from `input_tokens`; the
      // bridge's usage event reports the whole prompt, cached part included
      // (Codex's convention). `total_cost_usd` is cumulative for the process —
      // the adapter turns it into a per-turn figure.
      const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens } = evt.usage;
      const anyInput =
        input_tokens !== undefined || cache_read_input_tokens !== undefined || cache_creation_input_tokens !== undefined;
      yield {
        type: 'usage',
        inputTokens: anyInput
          ? (input_tokens ?? 0) + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0)
          : undefined,
        outputTokens: evt.usage.output_tokens,
        cachedInputTokens: cache_read_input_tokens,
        costUsd: evt.total_cost_usd,
      };
    }
    const failure = failureOf(evt);
    yield {
      type: 'done',
      sessionId: evt.session_id,
      terminationReason: 'normal',
      ...(failure ? { failure } : {}),
    };
  }
}

/** `unifiedWindows` as 0–100 percentages with epoch-ms resets; malformed entries are skipped. */
function quotaWindows(
  raw: NonNullable<ClaudeRawEvent['rate_limit_info']>['unifiedWindows'],
): Array<{ kind: string; usedPercent: number; resetsAt?: number }> {
  if (!raw || typeof raw !== 'object') return [];
  const windows: Array<{ kind: string; usedPercent: number; resetsAt?: number }> = [];
  for (const [kind, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || typeof value.utilization !== 'number') continue;
    if (!Number.isFinite(value.utilization)) continue;
    windows.push({
      kind,
      usedPercent: Math.round(value.utilization * 1000) / 10,
      ...(typeof value.resetsAt === 'number' ? { resetsAt: value.resetsAt * 1000 } : {}),
    });
  }
  return windows;
}
