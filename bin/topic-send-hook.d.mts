export interface TopicSendContext {
  mode?: string;
  chatType?: string;
  threadId?: string;
  chatId?: string;
  senders?: { openId: string; name?: string; type?: string }[];
  messageIds?: string[];
}
export function splitSegments(command: string): string[][];
export function checkTopicSend(command: string, ctx: TopicSendContext | null | undefined, depth?: number): { reason: string } | null;
export function checkHtmlFileSend(command: string, depth?: number, whole?: string): { reason: string } | null;
export function checkProcessMatch(command: string, depth?: number): { reason: string } | null;
