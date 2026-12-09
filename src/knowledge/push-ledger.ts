/**
 * Which knowledge entries each conversation was already handed word for word
 * (with a message, or mid-turn by the tool hook), so the same rule is not
 * pushed twice into one conversation.
 *
 * Kept in memory: a restart forgets, and the cost of forgetting is one repeat.
 * A conversation is a scope plus the agent's session handle; the handle of a
 * new conversation is only known after its first turn, so entries recorded
 * before it are adopted by the first handle that shows up.
 */

interface ScopeEntry {
  session?: string;
  keys: Set<string>;
  touched: number;
  /** Pushes per turn (the hook's budget), keyed by the turn's id. */
  turns: Map<string, number>;
}

const MAX_SCOPES = 500;
/** Questions kept per chat, for follow-ups that borrow their words. */
const RECENT_QUERIES = 3;
const STALE_MS = 24 * 60 * 60 * 1000;
const MAX_TURNS_KEPT = 20;

export class KnowledgePushLedger {
  private readonly scopes = new Map<string, ScopeEntry>();
  private readonly queries = new Map<string, string[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Entries the conversation `scope` / `session` was given. `session`
   * undefined means a new conversation is starting: it was given nothing.
   */
  given(scope: string, session: string | undefined): ReadonlySet<string> {
    const entry = this.current(scope, session);
    if (!entry) return new Set();
    return entry.keys;
  }

  /** The conversation was just given these entries. */
  record(scope: string, session: string | undefined, keys: Iterable<string>): void {
    let entry = this.current(scope, session);
    if (!entry) {
      entry = { keys: new Set(), touched: this.now(), turns: new Map() };
      if (session !== undefined) entry.session = session;
      this.scopes.set(scope, entry);
    }
    for (const key of keys) entry.keys.add(key);
    entry.touched = this.now();
    this.prune();
  }

  /** How many pushes the turn `turn` of `scope` has had. */
  turnPushes(scope: string, turn: string): number {
    return this.scopes.get(scope)?.turns.get(turn) ?? 0;
  }

  /** One more push in turn `turn`. */
  countTurnPush(scope: string, session: string | undefined, turn: string): void {
    let entry = this.current(scope, session);
    if (!entry) {
      entry = { keys: new Set(), touched: this.now(), turns: new Map() };
      if (session !== undefined) entry.session = session;
      this.scopes.set(scope, entry);
    }
    entry.turns.set(turn, (entry.turns.get(turn) ?? 0) + 1);
    while (entry.turns.size > MAX_TURNS_KEPT) entry.turns.delete(entry.turns.keys().next().value!);
    entry.touched = this.now();
  }

  /** This chat's last questions (with enough words of their own), oldest first. */
  recentQueries(scope: string): readonly string[] {
    return this.queries.get(scope) ?? [];
  }

  /** Remember a question of this chat for the follow-ups after it. */
  rememberQuery(scope: string, text: string): void {
    const kept = (this.queries.get(scope) ?? []).filter((item) => item !== text);
    kept.push(text);
    this.queries.delete(scope);
    this.queries.set(scope, kept.slice(-RECENT_QUERIES));
    while (this.queries.size > MAX_SCOPES) this.queries.delete(this.queries.keys().next().value!);
  }

  /** The scope's record if it belongs to this conversation; a stale or other conversation's record is dropped. */
  private current(scope: string, session: string | undefined): ScopeEntry | undefined {
    const entry = this.scopes.get(scope);
    if (!entry) return undefined;
    const stale = this.now() - entry.touched > STALE_MS;
    const otherConversation = session === undefined || (entry.session !== undefined && entry.session !== session);
    if (stale || otherConversation) {
      this.scopes.delete(scope);
      return undefined;
    }
    if (entry.session === undefined) entry.session = session;
    return entry;
  }

  private prune(): void {
    if (this.scopes.size <= MAX_SCOPES) return;
    const oldest = [...this.scopes.entries()].sort((a, b) => a[1].touched - b[1].touched);
    for (const [scope] of oldest.slice(0, this.scopes.size - MAX_SCOPES)) this.scopes.delete(scope);
  }
}
