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
export type AttachmentTarget = { chat: string } | { message: string } | { unknown: true };
export type LarkGet = (path: string) => { external?: unknown; items?: { chat_id?: string }[] };
export function attachmentTargets(command: string, depth?: number, whole?: string): AttachmentTarget[];
export function isExternalChat(chatId: string, get?: LarkGet): boolean | undefined;
export function checkExternalAttachment(command: string, ctx: TopicSendContext | null | undefined, get?: LarkGet): { reason: string } | null;
