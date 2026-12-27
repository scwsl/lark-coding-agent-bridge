import { beforeEach, describe, expect, it } from 'vitest';
import { TermRowGoneError, type NewTerm } from '../../../src/ha/board';
import { BaseBoard, FeishuApi, ReactionWitness } from '../../../src/ha/feishu';
import { Notices } from '../../../src/ha/notices';
import { WITNESS_GONE } from '../../../src/ha/witness';
import { FakeFeishu } from '../../helpers/fake-feishu';

let feishu: FakeFeishu;
let api: FeishuApi;
beforeEach(() => {
  feishu = new FakeFeishu();
  api = new FeishuApi({ tenant: 'feishu', appId: 'cli_x', secret: async () => 's', fetch: feishu.fetch });
});

const term = (epoch: number, over: Partial<NewTerm> = {}): NewTerm => ({
  epoch, holder: 'main', status: 'on', startedAt: 1_000, beat: 1_000, nonce: `n${epoch}`, reason: '', summary: '', ...over,
});

describe('FeishuApi', () => {
  it('uses one token until it is refused, then gets another and tries once more', async () => {
    await api.call('GET', '/open-apis/bitable/v1/apps/a/tables/t/records');
    await api.call('GET', '/open-apis/bitable/v1/apps/a/tables/t/records');
    expect(feishu.tokens).toBe(1);
    feishu.instead.push({ path: /records/, reply: () => FakeFeishu.error(99991663, 'token expired') });
    await api.call('GET', '/open-apis/bitable/v1/apps/a/tables/t/records');
    expect(feishu.tokens).toBe(2);
  });

  it('passes on what Feishu refused, and does not take a web page for an answer', async () => {
    feishu.instead.push({ path: /records/, reply: () => FakeFeishu.error(1254005, 'busy') });
    await expect(api.call('GET', '/records')).rejects.toMatchObject({ code: 1254005 });
    feishu.instead.push({ path: /records/, reply: () => new Response('<html>log in to the hotel WLAN</html>') });
    await expect(api.call('GET', '/records')).rejects.toThrow(/not JSON/);
  });
});

describe('BaseBoard', () => {
  it('creates a term once, whoever asks', async () => {
    const [mine, other] = [new BaseBoard(api, { app: 'a', table: 't' }), new BaseBoard(api, { app: 'a', table: 't' })];
    expect(await mine.create(term(7))).toBe('created');
    expect(await other.create(term(7, { holder: 'm4' }))).toBe('taken');
    expect(await other.create(term(8, { holder: 'm4' }))).toBe('created');
    expect(await mine.read()).toMatchObject([
      { epoch: 8, holder: 'm4', status: 'on' },
      { epoch: 7, holder: 'main', nonce: 'n7' },
    ]);
  });

  it('changes a row, and says so when it is not there any more', async () => {
    const board = new BaseBoard(api, { app: 'a', table: 't' });
    await board.create(term(1));
    await board.update('rec1', { status: 'released', beat: 5, summary: '{}' });
    expect(await board.read()).toMatchObject([{ status: 'released', beat: 5, summary: '{}', startedAt: 1_000 }]);
    feishu.rows.length = 0;
    await expect(board.update('rec1', { beat: 6 })).rejects.toBeInstanceOf(TermRowGoneError);
  });

  it('reads cells whatever form they come in, and skips rows people left empty', async () => {
    feishu.rows.push(
      { record_id: 'rec9', created_time: 3, fields: {} },
      { record_id: 'rec8', created_time: 2, fields: { 任期: '4', 机器: [{ text: 'ma' }, { text: 'in' }], 状态: '在岗', 报到序号: 17 } },
    );
    expect(await new BaseBoard(api, { app: 'a', table: 't' }).read()).toEqual([
      { recordId: 'rec8', epoch: 4, holder: 'main', status: 'on', startedAt: 0, beat: 17, nonce: '', reason: '', summary: '', createdAt: 2 },
    ]);
  });
});

describe('ReactionWitness', () => {
  it('shows something new each time, and never more than one face for long', async () => {
    const witness = new ReactionWitness(api, 'om_1');
    const seen = new Set([await witness.read()]);
    for (let i = 0; i < 4; i++) {
      await witness.touch();
      expect(feishu.reactions).toHaveLength(1);
      seen.add(await witness.read());
    }
    expect(seen.size).toBe(5);
  });

  it('takes no notice of people, and knows when the message is gone', async () => {
    const witness = new ReactionWitness(api, 'om_1');
    feishu.reactions.push({ reaction_id: 'p', action_time: '1', operator: { operator_type: 'user' }, reaction_type: { emoji_type: 'OK' } });
    expect(await witness.read()).toBe('none');
    feishu.instead.push({ path: /reactions/, reply: () => FakeFeishu.error(230110, 'deleted') });
    expect(await witness.read()).toBe(WITNESS_GONE);
  });
});

describe('Notices', () => {
  it('reach the private chat and the topic, once each, also when a try fails', async () => {
    feishu.instead.push({ path: /im\/v1\/messages$/, reply: () => new Response('', { status: 502 }) });
    await new Notices({ api, owner: 'ou_1', journal: 'om_9', retryMs: 1 }).send('你好');
    expect(feishu.sent.map(({ to, text }) => `${to} ${text}`).sort()).toEqual(['om_9 你好', 'ou_1 你好']);
  });

  it('give up quietly', async () => {
    for (let i = 0; i < 4; i++) feishu.instead.push({ path: /messages/, reply: () => new Response('', { status: 502 }) });
    await new Notices({ api, owner: 'ou_1', retryMs: 1 }).send('你好');
    expect(feishu.sent).toEqual([]);
  });
});
