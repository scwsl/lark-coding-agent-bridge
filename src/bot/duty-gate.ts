import type { LarkChannel } from '@larksuite/channel';
import { dutySettled, dutyShared, NotOnDutyError } from '../runtime/duty';
import type { ChannelEventSinks } from './channel-events';

interface RequestConfig {
  method?: string;
  url?: string;
}

interface HttpInstance {
  interceptors?: { request?: { use(fn: (config: RequestConfig) => Promise<RequestConfig>): unknown } };
}

/** The SDK shares one HTTP client between all its instances: one gate is enough, also after a restart. */
const gatedClients = new WeakSet<HttpInstance>();

/**
 * 值班闸门, outbound: with two machines sharing the bot, every request that
 * changes something at Feishu waits until it is clear that this machine is on
 * duty, and fails if it is not. Sits in the SDK's HTTP client, so it covers
 * cards, reactions, uploads and whatever is added later.
 */
export function gateOutbound(channel: LarkChannel): void {
  if (!dutyShared()) return;
  const http = (channel.rawClient as unknown as { httpInstance?: HttpInstance }).httpInstance;
  // Better not to start than to start without the gate.
  if (!http?.interceptors?.request) throw new Error('duty gate: the SDK exposes no request interceptor');
  if (gatedClients.has(http)) return;
  gatedClients.add(http);
  http.interceptors.request.use(async (config) => {
    if (changesSomething(config) && !(await dutySettled())) throw new NotOnDutyError(config.url ?? '?');
    return config;
  });
}

/** Reading, getting a token and opening the event connection are harmless on either machine. */
export function changesSomething({ method = 'get', url = '' }: RequestConfig): boolean {
  if (method.toLowerCase() === 'get') return false;
  return url.includes('/open-apis/') && !url.includes('/open-apis/auth/');
}

/**
 * 值班闸门, inbound: events that arrive while it is unclear who is on duty
 * wait; if the other machine turns out to be, they are dropped here and found
 * by its catch-up (catch-up.ts).
 */
export function gateSinks(sinks: ChannelEventSinks): ChannelEventSinks {
  if (!dutyShared()) return sinks;
  const gated =
    <T>(sink: (event: T) => Promise<void>) =>
    async (event: T): Promise<void> => {
      if (await dutySettled()) await sink(event);
    };
  return {
    message: gated((msg) => sinks.message(msg)),
    cardAction: gated((evt) => sinks.cardAction(evt)),
    comment: gated((evt) => sinks.comment(evt)),
    edit: gated((evt) => sinks.edit(evt)),
    // Only touches what is queued or running here.
    recall: (evt) => sinks.recall(evt),
  };
}
