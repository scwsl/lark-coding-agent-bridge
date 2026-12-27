/**
 * The part of the Feishu API the pair talks to — one Base table, reactions on
 * one message, sending messages — behind a `fetch`.
 */
export class FakeFeishu {
  readonly rows: Array<{ record_id: string; created_time: number; fields: Record<string, unknown> }> = [];
  readonly reactions: Array<{ reaction_id: string; action_time: string; operator: { operator_type: string }; reaction_type: { emoji_type: string } }> = [];
  readonly sent: Array<{ to: string; text: string; uuid: string }> = [];
  readonly calls: string[] = [];
  tokens = 0;
  /** What a call is answered with instead, once per entry, by the first part of its path that matches. */
  readonly instead: Array<{ path: RegExp; reply: () => Response }> = [];
  private readonly usedTokens = new Set<string>();
  private ids = 0;

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    this.calls.push(`${method} ${url.pathname}`);
    const index = this.instead.findIndex(({ path }) => path.test(url.pathname));
    if (index >= 0) return this.instead.splice(index, 1)[0]!.reply();
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    return this.answer(method, url, body);
  }) as typeof fetch;

  static error(code: number, msg = 'no'): Response {
    return Response.json({ code, msg }, { status: 400 });
  }

  /** The value of a cell in the latest row. */
  top(column: string): unknown {
    return [...this.rows].sort((a, b) => Number(b.fields['任期']) - Number(a.fields['任期']))[0]?.fields[column];
  }

  private answer(method: string, url: URL, body: Record<string, unknown>): Response {
    const ok = (data: unknown = {}) => Response.json({ code: 0, data });
    const path = url.pathname;
    if (path.endsWith('/tenant_access_token/internal')) return Response.json({ code: 0, tenant_access_token: `t-${++this.tokens}`, expire: 7200 });
    const record = /\/records\/(rec\d+)$/.exec(path)?.[1];
    if (record) {
      const row = this.rows.find((r) => r.record_id === record);
      if (!row) return FakeFeishu.error(1254043, 'RecordIdNotFound');
      Object.assign(row.fields, body.fields);
      return ok();
    }
    if (path.endsWith('/records/search') || (method === 'GET' && path.endsWith('/records'))) {
      return ok({ items: [...this.rows].sort((a, b) => Number(b.fields['任期']) - Number(a.fields['任期'])).slice(0, 12) });
    }
    if (path.endsWith('/records')) {
      const token = url.searchParams.get('client_token')!;
      if (this.usedTokens.has(token)) return FakeFeishu.error(1254608, 'same client token');
      this.usedTokens.add(token);
      this.rows.push({ record_id: `rec${++this.ids}`, created_time: Date.now(), fields: { ...(body.fields as Record<string, unknown>) } });
      return ok();
    }
    if (path.includes('/reactions')) {
      const id = /\/reactions\/(\w+)$/.exec(path)?.[1];
      if (method === 'GET') return ok({ items: this.reactions });
      if (id) this.reactions.splice(this.reactions.findIndex((r) => r.reaction_id === id), 1);
      else {
        const { emoji_type } = body.reaction_type as { emoji_type: string };
        this.reactions.push({ reaction_id: `r${++this.ids}`, action_time: String(Date.now()), operator: { operator_type: 'app' }, reaction_type: { emoji_type } });
      }
      return ok();
    }
    if (path.startsWith('/open-apis/im/v1/messages')) {
      const to = /\/messages\/(\w+)\/reply$/.exec(path)?.[1] ?? String(body.receive_id);
      this.sent.push({ to, text: (JSON.parse(String(body.content)) as { text: string }).text, uuid: String(body.uuid) });
      return ok();
    }
    return new Response('not found', { status: 404 });
  }
}
