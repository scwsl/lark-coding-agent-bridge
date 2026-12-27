import { log } from '../core/logger';
import type { FeishuApi } from './feishu';

const ATTEMPTS = 4;
const RETRY_MS = 15_000;

/**
 * Tells the owner what the pair is doing, with the pair's own client: the
 * bridge's channel may not be up on this machine, and the gate does not apply.
 */
export class Notices {
  constructor(
    private readonly deps: {
      api: Pick<FeishuApi, 'call'>;
      /** open_id: private chat. */
      owner?: string;
      /** A message whose topic keeps the record. */
      journal?: string;
      retryMs?: number;
    },
  ) {}

  /** Never rejects; a notice is worth a few tries, not more. */
  async send(text: string): Promise<void> {
    const { owner, journal } = this.deps;
    const content = JSON.stringify({ text });
    await Promise.all([
      owner
        ? this.post('/open-apis/im/v1/messages?receive_id_type=open_id', { receive_id: owner, msg_type: 'text', content })
        : undefined,
      journal
        ? this.post(`/open-apis/im/v1/messages/${journal}/reply`, { msg_type: 'text', content, reply_in_thread: true })
        : undefined,
    ]);
  }

  private async post(path: string, body: Record<string, unknown>): Promise<void> {
    // The same key on every attempt: a reply that got lost must not mean two messages.
    const uuid = crypto.randomUUID();
    for (let attempt = 1; ; attempt++) {
      try {
        await this.deps.api.call('POST', path, { ...body, uuid });
        return;
      } catch (err) {
        log.warn('ha', 'notice-failed', { attempt, err: String(err) });
        if (attempt >= ATTEMPTS) return;
        await new Promise((resolve) => setTimeout(resolve, this.deps.retryMs ?? RETRY_MS).unref?.());
      }
    }
  }
}
