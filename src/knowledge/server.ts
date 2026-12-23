import { existsSync, unlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { log } from '../core/logger';
import { hookQuery, knowledgeUse } from './hook-query';
import type { PushLog } from './push-log';
import { findRelevantNotes, pushedKeys, type RelevantNotes } from './relevance';
import type { KnowledgeStore, KnowledgeTurnInfo } from './store';

/**
 * The bridge's knowledge search, over a Unix socket in the profile directory
 * (`kb.sock`), for what runs outside the bridge process: the PostToolUse hook
 * of a Claude run (`bin/kb-hook.mjs`, pushes entries mid-turn) and `kbq`
 * (the agent searching on purpose). One JSON line in, one JSON line out.
 *
 * The bridge decides what a caller may see, not the caller: a turn is known
 * by the bridge once its prompt is built ({@link registerTurn}), and a hook
 * call is answered only when it names that turn's messages. Whether the
 * owner's private knowledge may match comes from that registration.
 */

/** The agent session the turn resumes (`conversation`), and the ids of its messages as the run context file lists them. */
export type KnowledgeTurn = KnowledgeTurnInfo;

/** Mid-turn pushes per turn, entries per push, and their bytes (主人 2026-12-09: at most 3 pushes, each entry once per conversation). */
export const HOOK_MAX_PUSHES = 3;
const HOOK_MAX_SNIPPETS = 2;
const HOOK_MAX_BYTES = 1_500;
/** A mid-turn push interrupts work in progress: it has to be a clearer match than one sent with the message. */
const HOOK_MIN_SCORE = 15;
const KBQ_MAX_SNIPPETS = 5;
const KBQ_MAX_BYTES = 4_000;
/** `kbq` is asked for: the best note's closest entries always show, even for a search of two words. */
const KBQ_LEAD_SNIPPETS = 2;
/** Conventions and lessons `kbq` lists, and their bar: two or three words score far less than a message. */
const KBQ_RULES = { maxConventions: 5, maxLessons: 3, minScore: 8, minTerms: 2 };
/** A turn registered this long ago is over (its hook calls do not extend it). */
const TURN_TTL_MS = 3 * 60 * 60 * 1000;

interface HookRequest {
  op: 'hook';
  scope?: unknown;
  session?: unknown;
  messageIds?: unknown;
  tool?: unknown;
  input?: unknown;
  response?: unknown;
}

interface SearchRequest {
  op: 'search';
  scope?: unknown;
  messageIds?: unknown;
  session?: unknown;
  query?: unknown;
}

export type KnowledgeAnswer =
  | { ok: true; context?: string; result?: RelevantNotes }
  | { ok: false; reason: string };

export class KnowledgeSocketServer {
  private readonly turns = new Map<string, KnowledgeTurn & { at: number }>();
  private server: Server | undefined;

  constructor(
    private readonly store: KnowledgeStore,
    readonly path: string,
    private readonly pushLog?: PushLog,
    private readonly now: () => number = Date.now,
  ) {}

  async listen(): Promise<void> {
    if (process.platform !== 'win32' && existsSync(this.path)) unlinkSync(this.path);
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        if (buffered.length > 1_000_000) return socket.destroy();
        const nl = buffered.indexOf('\n');
        if (nl === -1) return;
        const line = buffered.slice(0, nl);
        buffered = '';
        void this.answer(line).then((answer) => {
          if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`);
        });
      });
      socket.on('error', () => socket.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
  }

  /** A turn's prompt was built: its hook calls may now be answered. */
  registerTurn(scope: string, turn: KnowledgeTurn): void {
    this.turns.set(scope, { ...turn, at: this.now() });
    if (this.turns.size > 500) {
      for (const [key, value] of this.turns) if (this.now() - value.at > TURN_TTL_MS) this.turns.delete(key);
    }
  }

  /** Answer one request line (exposed for tests). */
  async answer(line: string): Promise<KnowledgeAnswer> {
    try {
      const msg = JSON.parse(line) as HookRequest | SearchRequest;
      if (msg.op === 'hook') return await this.hook(msg);
      if (msg.op === 'search') return await this.search(msg);
      return { ok: false, reason: 'unknown op' };
    } catch (err) {
      log.warn('knowledge', 'socket-request-failed', { err: err instanceof Error ? err.message : String(err) });
      return { ok: false, reason: 'bad request' };
    }
  }

  private turnOf(scope: unknown, messageIds: unknown): (KnowledgeTurn & { at: number }) | undefined {
    if (typeof scope !== 'string' || !Array.isArray(messageIds)) return undefined;
    const turn = this.turns.get(scope);
    if (!turn || this.now() - turn.at > TURN_TTL_MS) return undefined;
    // A supplement merged into the running turn rewrites the run context: any message in common is the same turn.
    return messageIds.some((id) => turn.messageIds.includes(String(id))) ? turn : undefined;
  }

  private async hook(msg: HookRequest): Promise<KnowledgeAnswer> {
    const turn = this.turnOf(msg.scope, msg.messageIds);
    if (!turn) return { ok: false, reason: 'unknown turn' };
    const scope = msg.scope as string;
    const session = typeof msg.session === 'string' && msg.session ? msg.session : turn.conversation;
    const turnKey = turn.messageIds[0] ?? scope;
    const tool = typeof msg.tool === 'string' ? msg.tool : '';
    const input = msg.input && typeof msg.input === 'object' ? (msg.input as Record<string, unknown>) : {};
    // The agent reading the knowledge base itself: logged (did the pushes spare it the search?), nothing to push.
    const use = knowledgeUse(tool, input);
    if (use) {
      if ('read' in use) this.pushLog?.append({ scope, source: 'read', keys: [], notes: use.read, tool });
      else this.pushLog?.append({ scope, source: 'grep', keys: [], tool, query: use.grep });
      return { ok: true };
    }
    const q = hookQuery(tool, input, msg.response);
    if (!q) return { ok: true };
    // Which notes get read after a skill is opened is what binds them to it (课堂精练, `skill-bindings`).
    if (q.skill) this.pushLog?.append({ scope, source: 'skill', keys: [], tool, skill: q.skill });
    if (this.store.pushes.turnPushes(scope, turnKey) >= HOOK_MAX_PUSHES) return { ok: false, reason: 'budget' };
    const skill = q.skill ? await this.skillContext(q.skill) : undefined;
    const result = await findRelevantNotes({
      store: this.store,
      scopeId: scope,
      ownerPrivate: turn.ownerPrivate,
      query: q.query,
      ...(skill?.description ? { context: [{ text: skill.description, weight: 0.6 }] } : {}),
      ...(skill?.bound.size ? { boostNotes: skill.bound } : {}),
      exclude: this.store.pushes.given(scope, session),
      maxSnippets: HOOK_MAX_SNIPPETS,
      maxSnippetBytes: HOOK_MAX_BYTES,
      minSnippetScore: HOOK_MIN_SCORE,
      // Conventions and lessons come with the message; a tool call only adds knowledge.
      rules: false,
    });
    const snippets = result?.snippets ?? [];
    if (snippets.length === 0) return { ok: true };
    const keys = snippets.map((snippet) => snippet.key);
    this.store.pushes.record(scope, session, keys);
    this.store.pushes.countTurnPush(scope, session, turnKey);
    this.pushLog?.append({ scope, source: 'hook', keys, tool, ...(q.skill ? { skill: q.skill } : {}), query: q.query });
    log.info('knowledge', 'hook-push', { scope, tool, keys });
    return { ok: true, context: hookContext(result!) };
  }

  private async search(msg: SearchRequest): Promise<KnowledgeAnswer> {
    const query = typeof msg.query === 'string' ? msg.query.trim() : '';
    if (!query) return { ok: false, reason: 'empty query' };
    const turn = this.turnOf(msg.scope, msg.messageIds);
    // The scope is the caller's word: it picks a conversation's own notes only for a turn the bridge registered,
    // never for a bare search (`global-owner` or another chat's id would read what the guard keeps away).
    const scope = turn ? (msg.scope as string) : 'kbq';
    const result = await findRelevantNotes({
      store: this.store,
      scopeId: scope,
      ownerPrivate: turn?.ownerPrivate ?? false,
      query,
      maxSnippets: KBQ_MAX_SNIPPETS,
      maxSnippetBytes: KBQ_MAX_BYTES,
      leadNoteSnippets: KBQ_LEAD_SNIPPETS,
      rules: KBQ_RULES,
    });
    const keys = pushedKeys(result);
    if (turn && keys.length > 0) {
      const session = typeof msg.session === 'string' && msg.session ? msg.session : turn.conversation;
      this.store.pushes.record(scope, session, keys);
    }
    this.pushLog?.append({ scope, source: 'kbq', keys, notes: result?.notes ?? [], query });
    return { ok: true, ...(result ? { result } : {}) };
  }

  /** The skill's description (searched along) and the notes bound to it (see `skill-bindings`). */
  private async skillContext(name: string): Promise<{ description?: string; bound: ReadonlySet<string> }> {
    const bare = name.replace(/^.*:/, '');
    const skills = await this.store.listSkills().catch(() => []);
    const skill = skills.find((item) => item.name === name || item.name.endsWith(`:${bare}`) || item.path.includes(`/${name}/`));
    const bound = await this.store.skillBindings(skill?.name ?? name).catch(() => new Set<string>());
    return { ...(skill?.description ? { description: skill.description } : {}), bound };
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== 'win32' && existsSync(this.path)) {
      try {
        unlinkSync(this.path);
      } catch {
        // already gone
      }
    }
  }
}

/** What the hook hands the agent: the entries, and where to read on. */
export function hookContext(result: RelevantNotes): string {
  const lines = (result.snippets ?? []).map((snippet) => `- [${snippet.note}#${snippet.id}] ${snippet.text}`);
  return [
    '<relevant_knowledge source="tool">',
    'bridge 按刚才这一步检索到的知识条目原文（同一会话不重复推送）：',
    ...lines,
    `和手上的事相关就直接参考；要看同篇的其他条目，读 ${result.notesDir ?? '<notesDir>'}/<篇名>.md；不相关就忽略。`,
    '</relevant_knowledge>',
  ].join('\n');
}
