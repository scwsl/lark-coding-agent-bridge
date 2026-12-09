import { terms } from './terms';

/**
 * What to search the knowledge base with for one turn. The message alone is
 * often too thin to find anything: a third of the messages are a short
 * follow-up (「继续」「那 EUR 呢」), a card click, or a bare link. Those borrow
 * the words of what came before — the quoted message, this chat's previous
 * questions, the last few messages around — counted less than the message's own.
 */

/** Extra text searched along with the message, counted `weight` (below 1) times. */
export interface QueryPart {
  text: string;
  weight: number;
}

export interface RetrievalQueryInput {
  /** The texts of the messages of this turn. */
  messages: readonly string[];
  /** Messages the user quoted: what they point at. */
  quotes?: readonly string[];
  /** This chat's previous questions, oldest first. */
  recent?: readonly string[];
  /** The chat's last messages, oldest first. */
  context?: readonly string[];
}

export interface RetrievalQuery {
  /** The message's own words, cleaned (card payload values, the words of a link). */
  query: string;
  context: QueryPart[];
  /** Too few words of its own to search with alone. */
  short: boolean;
}

/** Fewer distinct words than this and a message is a follow-up to what came before. */
const SHORT_TERMS = 4;
const QUOTE_WEIGHT = 1;
const RECENT_WEIGHT = 0.6;
const CONTEXT_WEIGHT = 0.35;
const RECENT_KEPT = 2;
const CONTEXT_KEPT = 4;
const MAX_PART_CHARS = 1_500;
const MAX_CONTEXT_CHARS = 500;

export function retrievalQuery(input: RetrievalQueryInput): RetrievalQuery {
  const query = input.messages.map(cleanMessage).filter(Boolean).join('\n');
  const short = isShortQuery(query);
  const context: QueryPart[] = [];
  for (const quote of input.quotes ?? []) {
    const text = cleanMessage(quote).slice(0, MAX_PART_CHARS);
    if (text) context.push({ text, weight: QUOTE_WEIGHT });
  }
  if (short) {
    for (const text of (input.recent ?? []).slice(-RECENT_KEPT)) {
      if (text) context.push({ text: text.slice(0, MAX_PART_CHARS), weight: RECENT_WEIGHT });
    }
    for (const message of (input.context ?? []).slice(-CONTEXT_KEPT)) {
      const text = cleanMessage(message).slice(0, MAX_CONTEXT_CHARS);
      if (text) context.push({ text, weight: CONTEXT_WEIGHT });
    }
  }
  return { query, context, short };
}

/** Whether `text` has too few words of its own to search with. */
export function isShortQuery(text: string): boolean {
  return new Set(terms(text)).size < SHORT_TERMS;
}

/** Keys of a card click payload that are plumbing, not what was chosen. */
const CARD_PLUMBING = new Set(['__bridge_cb', 'bridge_token', 'cmd', 'action', 'type', 'tag']);

/**
 * A message's searchable words: a card click becomes the values it carried; a
 * link becomes its Jira key and the readable words of its path (not the host,
 * not a document token).
 */
export function cleanMessage(text: string): string {
  const card = /^\s*\[card-click\]\s*(\{[\s\S]*\})\s*$/.exec(text);
  if (card) {
    try {
      return cardValues(JSON.parse(card[1]!)).join(' ');
    } catch {
      return '';
    }
  }
  return text
    // Bridge plumbing in a message: speaker labels of a merged batch, a placeholder for a message without text, HTML tags, ids.
    .replace(/^\[[^\]\n]{1,40} \((?:user|bot)\)\]:[ \t]*/gm, '')
    .replace(/^（.*(?:消息|唤醒).*）$/gm, ' ')
    .replace(/<\/?[a-z_][^>\n]{0,200}>/gi, ' ')
    .replace(/\b(?:ou|oc|om|on)_[0-9a-f]{8,}\b/g, ' ')
    .replace(/https?:\/\/[^\s<>()（）「」"']+/g, (url) => linkWords(url))
    // Who is addressed (`@Occam`, `@_user_1`) and local file paths (attachments) say nothing about the question.
    .replace(/(?<![\w.])@[^\s@，。,:：]{1,32}/g, ' ')
    .replace(/(?:~|\/Users|\/home|\/tmp|\/var|\/private)\/[^\s"'，。]+/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function cardValues(value: unknown, key?: string): string[] {
  if (key && CARD_PLUMBING.has(key)) return [];
  if (typeof value === 'string') return value.length <= 200 ? [value] : [value.slice(0, 200)];
  if (typeof value === 'number') return [String(value)];
  if (Array.isArray(value)) return value.flatMap((item) => cardValues(item));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => cardValues(v, k));
  }
  return [];
}

/** The words of a link worth searching: Jira keys, and path segments that read as words. */
export function linkWords(url: string): string {
  const keys = url.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? [];
  let path = '';
  try {
    path = new URL(url).pathname;
  } catch {
    return keys.join(' ');
  }
  const words = path
    .split('/')
    .map((segment) => decodeURIComponentSafe(segment))
    .filter((segment) => /^[a-z][a-z-]{2,40}$/i.test(segment) || /[㐀-鿿]/.test(segment))
    .filter((segment) => !LINK_NOISE.has(segment.toLowerCase()));
  return [...new Set([...keys, ...words])].join(' ');
}

/** Path words every link of a kind has: they say nothing about what it is about. */
const LINK_NOISE = new Set([
  'browse', 'docx', 'docs', 'wiki', 'file', 'sheets', 'base', 'drive', 'folder', 'pull', 'pulls', 'issues', 'blob', 'tree',
  'commit', 'commits', 'app', 'discover', 'view', 'edit', 'share', 'jira', 'software', 'projects', 'boards',
]);

function decodeURIComponentSafe(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
