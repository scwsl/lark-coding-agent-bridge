import { describe, expect, it } from 'vitest';
import { KnowledgePushLedger } from '../../../src/knowledge/push-ledger.js';

describe('KnowledgePushLedger', () => {
  it('remembers what one conversation was given', () => {
    const ledger = new KnowledgePushLedger();
    ledger.record('oc_1', 's1', ['global/a#111111']);
    expect([...ledger.given('oc_1', 's1')]).toEqual(['global/a#111111']);
    expect(ledger.given('oc_2', 's1').size).toBe(0);
  });

  it("lets a new conversation's first turn be adopted by the session id it gets", () => {
    const ledger = new KnowledgePushLedger();
    expect(ledger.given('oc_1', undefined).size).toBe(0);
    ledger.record('oc_1', undefined, ['global/a#111111']);
    expect(ledger.given('oc_1', 's1').has('global/a#111111')).toBe(true);
    ledger.record('oc_1', 's1', ['global/a#222222']);
    expect(ledger.given('oc_1', 's1').size).toBe(2);
  });

  it('starts over for another conversation in the same chat (/new, a rotated session)', () => {
    const ledger = new KnowledgePushLedger();
    ledger.record('oc_1', 's1', ['global/a#111111']);
    expect(ledger.given('oc_1', 's2').size).toBe(0);
    ledger.record('oc_1', 's1', ['global/a#111111']);
    expect(ledger.given('oc_1', undefined).size).toBe(0);
  });

  it('forgets a conversation untouched for a day', () => {
    let now = 0;
    const ledger = new KnowledgePushLedger(() => now);
    ledger.record('oc_1', 's1', ['global/a#111111']);
    now = 25 * 60 * 60 * 1000;
    expect(ledger.given('oc_1', 's1').size).toBe(0);
  });

  it('counts the pushes of each turn', () => {
    const ledger = new KnowledgePushLedger();
    ledger.countTurnPush('oc_1', 's1', 'om_1');
    ledger.countTurnPush('oc_1', 's1', 'om_1');
    expect(ledger.turnPushes('oc_1', 'om_1')).toBe(2);
    expect(ledger.turnPushes('oc_1', 'om_2')).toBe(0);
  });
});
