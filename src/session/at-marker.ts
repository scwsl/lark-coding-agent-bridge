/**
 * `[[AT: ou_a, ou_b | 留言]]` — the people the agent wants to reach with its
 * answer ("旭哥，报告出来了"). The reply card is created when a run starts and
 * updated in place, so a name written in it neither pings anyone nor, as a
 * card edit, pushes at all. The agent names them with this marker instead; the
 * bridge strips it from what is shown and, once the answer is out, sends one
 * short message that really @-mentions them.
 *
 * The marker holds open_ids (`ou_…`); anything else in it (names written next
 * to the ids) is ignored. The text after `|`, when given, is the message.
 */

/** One character of a marker: anything but a line break, and a `]` only when it does not start the closing `]]`. */
const AT_CHAR = String.raw`(?:[^\]\n]|\](?!\](?!\])))`;
const AT_MARKER = new RegExp(String.raw`[ \t]*\[\[AT[:：]\s*(${AT_CHAR}*?)\s*\]\](?!\])[ \t]*\n?`, 'g');
/** A marker still arriving at the end of a stream: `[[A`, `[[AT: ou_…`. */
const AT_PARTIAL = new RegExp(String.raw`\s*\[\[A(?:T(?:[:：]${AT_CHAR}*\]?)?)?$`);
const OPEN_ID = /\bou_[0-9A-Za-z]+\b/g;

/** At most this many people per answer: more than that is a broadcast, not a hand-off. */
export const AT_MAX = 10;
const NOTE_MAX = 120;

export interface AtTargets {
  openIds: string[];
  /** The message to send with the mentions, when the agent wrote one. */
  note?: string;
}

/** The people `text` asks to @ (all markers, de-duplicated, in order), or `undefined` when none. */
export function atTargetsOf(text: string | undefined): AtTargets | undefined {
  if (!text || !text.includes('[[A')) return undefined;
  const seen = new Set<string>();
  const openIds: string[] = [];
  let note: string | undefined;
  for (const m of text.matchAll(AT_MARKER)) {
    const body = m[1] ?? '';
    const bar = body.search(/[|｜]/);
    const ids = bar >= 0 ? body.slice(0, bar) : body;
    const n = bar >= 0 ? body.slice(bar + 1).replace(/\s+/g, ' ').trim() : '';
    if (n) note = n.length > NOTE_MAX ? `${n.slice(0, NOTE_MAX - 1)}…` : n;
    for (const id of ids.match(OPEN_ID) ?? []) {
      if (seen.has(id) || openIds.length >= AT_MAX) continue;
      seen.add(id);
      openIds.push(id);
    }
  }
  if (openIds.length === 0) return undefined;
  return { openIds, ...(note ? { note } : {}) };
}

/** `text` without its `[[AT…]]` markers — complete, or still streaming in when `streaming`. */
export function stripAtMarker(text: string, streaming = false): string {
  const done = text.includes('[[AT') ? text.replace(AT_MARKER, '').replace(/\s+$/, '') : text;
  if (!streaming) return done;
  const m = AT_PARTIAL.exec(done);
  return m ? done.slice(0, m.index) : done;
}
