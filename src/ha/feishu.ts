import type { TenantBrand } from '../config/schema';
import { TermRowGoneError, termToken, type Board, type NewTerm, type TermPatch, type TermRecord, type TermStatus } from './board';
import { WITNESS_GONE, type Witness } from './witness';

const ENDPOINTS: Record<TenantBrand, string> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};

/** Well below the retry interval: a hung request must not eat up a lease. */
const TIMEOUT_MS = 8_000;

export class FeishuError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(`feishu ${code}: ${message}`);
    this.name = 'FeishuError';
  }
}

/**
 * The few calls the pair needs, with its own token and none of the channel's
 * machinery: they have to work while the bridge itself is stopped.
 */
export class FeishuApi {
  private token: { value: string; until: number } | undefined;

  constructor(
    private readonly opts: {
      tenant: TenantBrand;
      appId: string;
      /** Resolved per token request, so a changed secret needs no restart. */
      secret: () => Promise<string>;
      fetch?: typeof fetch;
      timeoutMs?: number;
    },
  ) {}

  async call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<Record<string, unknown>> {
    try {
      return await this.once(method, path, body);
    } catch (err) {
      // Token revoked or expired early: once more with a new one.
      if (!(err instanceof FeishuError) || err.code < 99991600 || err.code > 99991699) throw err;
      this.token = undefined;
      return this.once(method, path, body);
    }
  }

  /** Does Feishu answer at all? Any reply counts, also a refusal. */
  async reachable(): Promise<boolean> {
    try {
      await this.http('GET', '/', undefined, {});
      return true;
    } catch {
      return false;
    }
  }

  private async once(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const token = await this.tenantToken();
    return this.json(await this.http(method, path, body, { Authorization: `Bearer ${token}` }));
  }

  private async tenantToken(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const reply = await this.json(
      await this.http(
        'POST',
        '/open-apis/auth/v3/tenant_access_token/internal',
        { app_id: this.opts.appId, app_secret: await this.opts.secret() },
        {},
      ),
      true,
    );
    const value = String(reply.tenant_access_token ?? '');
    if (!value) throw new Error('no tenant token in reply');
    const seconds = typeof reply.expire === 'number' ? reply.expire : 7200;
    this.token = { value, until: Date.now() + Math.max(60, seconds - 300) * 1000 };
    return value;
  }

  private http(method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Response> {
    return (this.opts.fetch ?? fetch)(`${ENDPOINTS[this.opts.tenant]}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? TIMEOUT_MS),
    });
  }

  private async json(res: Response, whole = false): Promise<Record<string, unknown>> {
    const text = await res.text();
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`HTTP ${res.status}, not JSON`);
    }
    if (typeof data.code === 'number' && data.code !== 0) throw new FeishuError(data.code, String(data.msg ?? ''));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return whole ? data : ((data.data as Record<string, unknown> | undefined) ?? {});
  }
}

const COL = {
  epoch: '任期',
  holder: '机器',
  status: '状态',
  startedAt: '开始时间',
  seenAt: '最近报到',
  beat: '报到序号',
  nonce: '抢占标识',
  reason: '原因',
  summary: '摘要',
} as const;

const STATUS_TEXT: Record<TermStatus, string> = { on: '在岗', released: '已交班' };

const ERR_SAME_TOKEN = 1254608;
const ERR_ROW_GONE = 1254043;
/** Enough to show every row anyone could still be renewing. */
const ROWS = 12;

/** 值班表 as a Feishu Base table. */
export class BaseBoard implements Board {
  private readonly path: string;

  constructor(
    private readonly api: FeishuApi,
    private readonly where: { app: string; table: string },
  ) {
    this.path = `/open-apis/bitable/v1/apps/${where.app}/tables/${where.table}/records`;
  }

  async read(): Promise<TermRecord[]> {
    const data = await this.api.call('POST', `${this.path}/search?page_size=${ROWS}`, {
      sort: [{ field_name: COL.epoch, desc: true }],
      automatic_fields: true,
    });
    const items = data.items as Array<{ record_id: string; created_time?: number; fields?: Record<string, unknown> }> | undefined;
    if (!Array.isArray(items)) throw new Error('board: no items in reply');
    return items.flatMap(({ record_id, created_time, fields = {} }) => {
      const epoch = num(fields[COL.epoch]);
      // A blank row added by hand.
      if (!epoch) return [];
      return {
        recordId: record_id,
        epoch,
        holder: text(fields[COL.holder]),
        status: text(fields[COL.status]) === STATUS_TEXT.released ? ('released' as const) : ('on' as const),
        startedAt: num(fields[COL.startedAt]),
        beat: num(fields[COL.beat]),
        nonce: text(fields[COL.nonce]),
        reason: text(fields[COL.reason]),
        summary: text(fields[COL.summary]),
        createdAt: Number(created_time ?? 0),
      };
    });
  }

  async create(term: NewTerm): Promise<'created' | 'taken'> {
    try {
      await this.api.call('POST', `${this.path}?client_token=${termToken(this.where.table, term.epoch)}`, {
        fields: {
          [COL.epoch]: term.epoch,
          [COL.holder]: term.holder,
          [COL.status]: STATUS_TEXT[term.status],
          [COL.startedAt]: term.startedAt,
          [COL.seenAt]: term.startedAt,
          [COL.beat]: term.beat,
          [COL.nonce]: term.nonce,
          [COL.reason]: term.reason,
          [COL.summary]: term.summary,
        },
      });
      return 'created';
    } catch (err) {
      if (err instanceof FeishuError && err.code === ERR_SAME_TOKEN) return 'taken';
      throw err;
    }
  }

  async update(recordId: string, patch: TermPatch): Promise<void> {
    const fields: Record<string, unknown> = {};
    if (patch.status) fields[COL.status] = STATUS_TEXT[patch.status];
    if (patch.beat !== undefined) {
      fields[COL.beat] = patch.beat;
      fields[COL.seenAt] = Date.now();
    }
    if (patch.reason !== undefined) fields[COL.reason] = patch.reason;
    if (patch.summary !== undefined) fields[COL.summary] = patch.summary;
    try {
      await this.api.call('PUT', `${this.path}/${recordId}`, { fields });
    } catch (err) {
      if (err instanceof FeishuError && err.code === ERR_ROW_GONE) throw new TermRowGoneError(recordId);
      throw err;
    }
  }
}

/** Text cells come as a string or as rich-text segments, numbers sometimes as text. */
function text(cell: unknown): string {
  if (typeof cell === 'string') return cell;
  if (Array.isArray(cell)) return cell.map((part) => (part as { text?: string }).text ?? '').join('');
  return cell === undefined || cell === null ? '' : String(cell);
}

function num(cell: unknown): number {
  const value = Number(typeof cell === 'number' ? cell : text(cell));
  return Number.isFinite(value) ? value : 0;
}

const FACES = ['OK', 'THUMBSUP'] as const;
const GONE_CODES = new Set([
  230002, // the bot is not in the chat any more
  230011, // the message was recalled
  230110, // the message was deleted
  231003, // reactions: no such message
]);

/** 备用信号: the bot's own reaction on one fixed message, two faces taking turns. */
export class ReactionWitness implements Witness {
  private readonly path: string;

  constructor(
    private readonly api: FeishuApi,
    messageId: string,
  ) {
    this.path = `/open-apis/im/v1/messages/${messageId}/reactions`;
  }

  async read(): Promise<string> {
    try {
      const all = await this.list();
      return all.map((r) => `${r.reaction_id}@${r.action_time}`).sort().join(',') || 'none';
    } catch (err) {
      if (err instanceof FeishuError && GONE_CODES.has(err.code)) return WITNESS_GONE;
      throw err;
    }
  }

  async touch(): Promise<void> {
    const present = await this.list();
    const shown = present.map((r) => r.reaction_type?.emoji_type);
    const next = shown.includes(FACES[0]) ? FACES[1] : FACES[0];
    // Both there (a removal failed last time): the one to add has to go first.
    for (const old of present.filter((r) => r.reaction_type?.emoji_type === next)) await this.remove(old.reaction_id);
    await this.api.call('POST', this.path, { reaction_type: { emoji_type: next } });
    for (const old of present.filter((r) => r.reaction_type?.emoji_type !== next)) {
      await this.remove(old.reaction_id).catch(() => {});
    }
  }

  private async list(): Promise<Reaction[]> {
    const data = await this.api.call('GET', `${this.path}?page_size=50`);
    const items = (data.items ?? []) as Reaction[];
    // People may react too; that says nothing about the machines.
    return items.filter((r) => r.operator?.operator_type === 'app');
  }

  private async remove(reactionId: string): Promise<void> {
    await this.api.call('DELETE', `${this.path}/${reactionId}`);
  }
}

interface Reaction {
  reaction_id: string;
  action_time?: string;
  operator?: { operator_type?: string };
  reaction_type?: { emoji_type?: string };
}
