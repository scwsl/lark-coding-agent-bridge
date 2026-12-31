export type ReplyRule = 'absence' | 'timing-cause' | 'window' | 'cannot' | 'numbers';
export interface ReplyFinding {
  rule: ReplyRule;
  quote: string;
  ask: string;
}
export interface ReplyContext {
  commands: string[];
  numbers: Set<string>;
  failedCalls: number;
}
export function prose(reply: string): string;
export function sourcesQueried(commands: string[]): string[];
export function numbersIn(text: string): Set<string>;
export function contextOf(entries: unknown[]): ReplyContext;
export function checkReply(reply: string, ctx: ReplyContext, off?: string[]): ReplyFinding[];
