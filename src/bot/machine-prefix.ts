import type { RunPlacement } from '../agent/types';

/** With two machines, `/从机 …` and `/主机 …` name the one to use; a rung may come first (`/xhigh /从机 …`). */
const NAMED = /^(\s*(?:\/[A-Za-z][\w-]*\s+)?)\/(从机|主机)(?:\s+|$)/;

/** The text without it: what the message is about. */
export const withoutMachine = (text: string): string => text.replace(NAMED, '$1');

/** What the owner's messages say about where to work on them; the last word counts. */
export function placementOf(texts: readonly string[]): RunPlacement {
  const named = texts.map((text) => NAMED.exec(text)?.[2]).filter((name) => name !== undefined).at(-1);
  return { text: texts.map(withoutMachine).join('\n'), ...(named ? { wanted: named === '从机' ? 'there' : 'here' } : {}) };
}
