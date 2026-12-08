import type { NormalizedMessage } from '@larksuite/channel';

/**
 * 主人为了把历史会话顶到列表最前面，会发「1」「11」「111」这类占位消息。
 * 这类消息不进 agent（省 token），bridge 直接回一个哈士奇表情表示已处理。
 * 只认这三个精确值：正文去掉开头的 @ 提及和首尾空白后完全相等，且不带图片、
 * 文件等资源，也不是引用回复（引用回复里的「1」可能是在回答选择题）。
 */
const PIN_NOISE_TEXTS = new Set(['1', '11', '111']);

export function isPinNoiseMessage(
  msg: Pick<NormalizedMessage, 'content' | 'rawContentType' | 'resources' | 'mentions' | 'replyToMessageId' | 'rootId' | 'threadId'>,
): boolean {
  if (msg.rawContentType !== 'text' && msg.rawContentType !== 'post') return false;
  if ((msg.resources?.length ?? 0) > 0) return false;
  // 话题里的普通消息 parent_id 就是话题根，那是结构不是引用；只有指向别的消息才算引用回复。
  const topicStructure = Boolean(msg.threadId) && msg.replyToMessageId === msg.rootId;
  if (msg.replyToMessageId && !topicStructure) return false;
  return PIN_NOISE_TEXTS.has(stripLeadingMentions(msg.content, msg.mentions));
}

function stripLeadingMentions(content: string, mentions: NormalizedMessage['mentions']): string {
  let text = (content ?? '').trim();
  const tokens = (mentions ?? []).flatMap((m) => [m.name ? `@${m.name}` : '', m.key]).filter((t) => t.length > 0);
  for (let changed = true; changed; ) {
    changed = false;
    for (const token of tokens) {
      if (text.startsWith(token)) {
        text = text.slice(token.length).trim();
        changed = true;
      }
    }
  }
  return text;
}
