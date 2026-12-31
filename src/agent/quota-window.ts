// Quota readings and reset times: a leaf both the quota readers and their
// callers import, so `agent/quota` and `agent/claude/quota` do not import
// each other.

/**
 * How full the agent account's subscription windows are, for work the bridge
 * starts on its own (自动整理) and must not let eat into the owner's quota.
 * Read-only: nothing here starts a model turn or consumes a reset credit.
 */
export interface QuotaWindow {
  /** `5 小时窗口`, `本周`… */
  label: string;
  /** 0–100. */
  usedPercent: number;
  /** Reset time as the CLI words it (Claude) or epoch ms (Codex), for display only. */
  resets?: string;
}

export interface QuotaReading {
  windows: QuotaWindow[];
  /** The account is already cut off, whatever the percentages say. */
  blocked?: boolean;
}

export interface QuotaReadOptions {
  /** Where to start the CLI: an empty scratch directory. */
  cwd: string;
  /** The profile's state directory (profile-local CODEX_HOME). */
  profileDir?: string;
  timeoutMs?: number;
  /**
   * With several accounts, which window "most room" is judged by: the fullest
   * one (default) or the weekly one — what a caller that only minds the week
   * (课堂精练's `quotaWindow: week`) needs, or it is shown the wrong account.
   */
  window?: 'any' | 'week';
}

/** The fullest window, or 100% for a blocked account. */
export function fullestQuotaWindow(reading: QuotaReading): QuotaWindow | undefined {
  if (reading.blocked) return { label: '额度已用尽', usedPercent: 100 };
  return [...reading.windows].sort((a, b) => b.usedPercent - a.usedPercent)[0];
}

/**
 * One window line of `claude -p "/usage"`. What stands between the percentage
 * and the reset is wording that changes with the CLI (2.1.358 put `2h of 5h` /
 * `day 3 of 7` there), so any such part is skipped.
 */
export function parseUsageLine(line: string): { scope: string; usedPercent: number; resets?: string } | undefined {
  const match = /^\s*Current ([^:]+?):\s*(\d+(?:\.\d+)?)%\s*used\b(.*)$/.exec(line);
  if (!match) return undefined;
  const resets = /·\s*resets\s+(.+?)\s*$/.exec(match[3]!)?.[1];
  return { scope: match[1]!.trim(), usedPercent: Number(match[2]), ...(resets ? { resets } : {}) };
}

/** `Jan 5, 2027 at 9am` → `Jan 5 at 9am` and 2027: the CLI names the year of a reset in another one. */
export function takeYear(resets: string): { text: string; year?: number } {
  const match = /^([A-Za-z]{3}[a-z]*\.?\s+\d{1,2}),?\s+(\d{4})\b,?/.exec(resets);
  return match ? { text: match[1]! + resets.slice(match[0].length), year: Number(match[2]) } : { text: resets };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * When a window resets, as epoch ms: an ISO time (Codex) or Claude's wording —
 * `Oct 20 at 9am (Asia/Shanghai)`, `Oct 18, 2:59pm (Asia/Shanghai)`,
 * `Jan 5, 2027 at 9am (Asia/Shanghai)`. A year left out is the one that puts it
 * closest after `now`. Undefined when unparseable.
 */
export function quotaResetAt(resets: string | undefined, now: number): number | undefined {
  if (!resets) return undefined;
  const text = resets.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const at = Date.parse(text);
    return Number.isFinite(at) ? at : undefined;
  }
  const { text: dated, year: givenYear } = takeYear(text);
  const match = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?/i.exec(dated);
  if (!match) return undefined;
  const month = MONTHS.indexOf(match[1]!.toLowerCase());
  if (month < 0) return undefined;
  let hour = Number(match[3]) % 12;
  if (match[5]!.toLowerCase() === 'pm') hour += 12;
  const minute = Number(match[4] ?? 0);
  const zone = match[6]?.trim() || 'UTC';
  const year = new Date(now).getUTCFullYear();
  const candidates = (givenYear !== undefined ? [givenYear] : [year - 1, year, year + 1])
    .map((y) => zonedTime(y, month, Number(match[2]), hour, minute, zone))
    .filter((at): at is number => at !== undefined);
  // Resets lie ahead; allow a day of slack for a reading taken just before one.
  return candidates.find((at) => at > now - 86_400_000);
}

/** Epoch ms of a wall-clock time in `zone`. */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, zone: string): number | undefined {
  const guess = Date.UTC(year, month, day, hour, minute);
  const offset = (at: number): number | undefined => {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        hourCycle: 'h23',
      }).formatToParts(new Date(at));
      const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
      return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute')) - at;
    } catch {
      return undefined;
    }
  };
  const first = offset(guess);
  if (first === undefined) return undefined;
  const second = offset(guess - first) ?? first;
  return guess - second;
}
