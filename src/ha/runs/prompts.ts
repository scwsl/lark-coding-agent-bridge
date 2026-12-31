/**
 * What the agent is told when a conversation or a half-done task changes
 * machines (派活). The bridge knows what was lost on the way; the agent has to
 * find out what had already taken effect.
 */

/** Why a run came back from the other machine. */
export type BackReason =
  /** No contact for so long that the run over there has ended itself. */
  | { kind: 'lost' }
  /** The other machine ended it. */
  | { kind: 'cut'; why: string }
  /** The agent itself said that it cannot be done there. */
  | { kind: 'asked'; why: string };

const REASON = String.raw`(?:[^\]]|\](?!\]))*?`;
/** Other markers an answer may end on (card/owner-notify.ts), each told to be the last. */
const OTHERS = String.raw`(?:\s*\[\[(?:BRIEF|AT|NEW_SESSION)${REASON}\]\])*`;
/** The agent's way of handing a task back, at the end of its answer. */
export const TO_PRIMARY_MARKER = new RegExp(String.raw`\n*\[\[TO_PRIMARY[:：]?\s*(${REASON})\s*\]\](?=${OTHERS}\s*$)`);

/** Added to what an agent run for the other machine is told about where it is. */
export const HOSTED_NOTE =
  '这一轮是主机派到从机来代跑的：主机在线，飞书消息由主机收发，你的回答由主机显示。' +
  '上面写着「要等主机恢复」的事，这一轮不用等：' +
  '这里做不了的（没有凭据、连不上、需要主机上的程序或文件）不要绕，也不要请用户换个说法重发，' +
  '把已经做到的部分写清楚，再在回答的最后单独一行写 `[[TO_PRIMARY: 一句话原因]]`，主机会自动接着做。这一行用户看不到；还要写 `[[BRIEF: …]]` 的话，两行谁先谁后都行。';

/** The same for the other machine on its own. */
export const ALONE_NOTE =
  '现在主机不在线，由从机单独当班。这个会话里要是说过可以用 `[[TO_PRIMARY]]` 转回主机，现在不能用：做不了的照实说要等主机恢复。' +
  '要改的分支这里没有工作区，不算做不了：按这台机器说明里「代码」那一条把它接过来做完。';

/** A conversation keeps the system prompt it started with until it is compacted: what has changed is said in the messages. */
const HOME_NOTE = '这个会话里说过的从机限制（包括系统提示里「你现在所在的机器」那一节）和 `[[TO_PRIMARY]]` 都不再适用，按主机平时的做法来。';

const CHECK_FIRST =
  '先核对哪些事已经做过，再从中断的地方接着完成，不要重做：\n' +
  '- 推送、PR、Jira、飞书消息和文档：先查现在的状态，已经有了就不要再发一遍；\n' +
  '- 设备指令：先只查状态（`--status-only`），确认没有下发过才能下发；\n' +
  '- 数据写入：先查目标现在的值；\n' +
  '- 从机上写了但没提交的代码、放在 /tmp 的文件和后台进程，这台上没有。';

const SUBAGENTS = '后台子任务也一起中断了：需要的话用 SendMessage 按原 agentId 恢复它们，不要重新派发。';

export function backNote(reason: BackReason): string {
  if (reason.kind === 'asked') return `从机做不了${reason.why ? `（${reason.why}）` : ''}，改由主机接着做`;
  return reason.kind === 'lost' ? '从机失联，改由主机接着做' : `从机中断了这个任务（${reason.why}），改由主机接着做`;
}

/** Something the agent did over there, as far as this machine has heard. */
export interface Step {
  tool: string;
  input: unknown;
  /** Missing: it was under way when the contact broke off. */
  result?: { output: string; isError: boolean };
}

const STEP_CHARS = 300;

/** The conversation is copied every few seconds, what happens is told at once: the last steps may be missing from it. */
function stepsDone(steps: readonly Step[]): string[] {
  if (steps.length === 0) return [];
  const line = ({ tool, input, result }: Step): string => {
    const { command } = (input ?? {}) as { command?: unknown };
    const what = `${tool}：${brief(typeof command === 'string' ? command : JSON.stringify(input))}`;
    return `- ${what}\n  ${result ? `${result.isError ? '失败' : '已做完'}：${brief(result.output) || '（没有输出）'}` : '**做到一半断开，没收到结果，可能已经生效**'}`;
  };
  return ['', '从机最后做的几步（主机当时实时收到的，上面的对话里不一定有）：', ...steps.map(line)];
}

function brief(text: string | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > STEP_CHARS ? `${flat.slice(0, STEP_CHARS)}…` : flat;
}

/** A turn that was not finished over there, to be finished here. */
export function backPrompt(
  original: string,
  reason: BackReason,
  more: { supplements: readonly string[]; subagents: boolean; steps: readonly Step[]; note?: string | undefined },
): string {
  return [
    `[bridge] 这条消息刚才派给另一台机器（从机）处理，${reason.kind === 'asked' ? `它说做不了：${reason.why || '没有写原因'}` : '没做完就中断了'}。现在由主机接着做，已经做完的部分在上面的对话里${reason.kind === 'asked' ? '' : '（最后一小段可能没有传回来）'}。${HOME_NOTE}`,
    CHECK_FIRST,
    ...(more.note ? [`- ${more.note}`] : []),
    ...(more.subagents ? [SUBAGENTS] : []),
    ...stepsDone(more.steps),
    ...(more.supplements.length > 0 ? ['', '处理期间用户补充过（可能还没有看到）：', ...more.supplements] : []),
    '',
    '用户的原消息如下：',
    '',
    original,
  ].join('\n');
}

/** The user's turn was over; what went on in the background over there was not. */
export function backgroundBackPrompt(reason: BackReason, steps: readonly Step[], note?: string): string {
  return [
    `[bridge] 这个会话在另一台机器（从机）上还有后台任务没跑完，${reason.kind === 'asked' ? `它说做不了：${reason.why || '没有写原因'}` : '那边中断了'}，现在由主机接着做。${HOME_NOTE}`,
    CHECK_FIRST,
    ...(note ? [`- ${note}`] : []),
    SUBAGENTS,
    ...stepsDone(steps),
    '',
    '做完后把结果告诉用户；已经没有要做的事，就用一句话说明。',
  ].join('\n');
}

const LEFT_BEHIND = '后台进程、/tmp 里的文件和没提交的代码改动，这台上不一定有，用到时先确认。';

/** The next message of a conversation that was on the primary until now; `note`: what holds on the standby. */
export function awayPrompt(original: string, note: string): string {
  return [
    `[bridge] 从这条消息起，这个会话改在从机上处理（之前在主机）。对话和常用目录两台是同步的；主机上的${LEFT_BEHIND}这台机器的说明：`,
    '',
    note,
    '',
    '用户的消息如下：',
    '',
    original,
  ].join('\n');
}

/** …and of one that was on the standby; `note`: how to get at what was left there. */
export function homePrompt(original: string, note = ''): string {
  return [
    `[bridge] 从这条消息起，这个会话改在主机上处理（之前在从机）。对话和常用目录两台是同步的；从机上的${LEFT_BEHIND}${note}${HOME_NOTE}`,
    '',
    original,
  ].join('\n');
}

/** …and of one about branches that are checked out on the standby only, now that it is worked on here. */
export function treePrompt(original: string, branches: readonly string[], note = ''): string {
  return [`[bridge] 这条消息涉及的分支 ${branches.join('、')} 在从机上有工作区，主机上没有。先把它接过来再改，不要另外重做一份。${note}`, '', original].join('\n');
}
