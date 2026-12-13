import { describe, expect, it } from 'vitest';
import { AT_NOTICE_DEFAULT, planAtNotice, planOwnerNotice } from '../../../src/card/owner-notify';
import { stripControlMarkers, initialState, type RunState } from '../../../src/card/run-state';
import { AT_MAX, atTargetsOf, stripAtMarker } from '../../../src/session/at-marker';
import { briefOf, stripBriefMarker } from '../../../src/session/brief-marker';
import { newSessionRequest } from '../../../src/session/smart-session';

describe('[[AT…]] marker', () => {
  it('reads open_ids and an optional note, ignoring names next to them', () => {
    expect(atTargetsOf('报告出来了\n[[AT: ou_a1 旭哥, ou_b2（龙哥） | 报告出来了，请看上面]]')).toEqual({
      openIds: ['ou_a1', 'ou_b2'],
      note: '报告出来了，请看上面',
    });
    expect(atTargetsOf('x\n[[AT：ou_a1]]')).toEqual({ openIds: ['ou_a1'] });
    expect(atTargetsOf('x\n[[AT: 旭哥]]')).toBeUndefined();
    expect(atTargetsOf('no marker ou_a1')).toBeUndefined();
  });

  it('merges several markers, de-duplicates and caps the list', () => {
    expect(atTargetsOf('[[AT: ou_a]]\n[[AT: ou_a, ou_b]]')?.openIds).toEqual(['ou_a', 'ou_b']);
    const many = Array.from({ length: 15 }, (_, i) => `ou_${i}`).join(',');
    expect(atTargetsOf(`[[AT: ${many}]]`)?.openIds).toHaveLength(AT_MAX);
  });

  it('is stripped from the answer, complete or streaming in', () => {
    expect(stripAtMarker('结论\n[[AT: ou_a | 请看]]')).toBe('结论');
    expect(stripAtMarker('结论\n[[AT: ou_', true)).toBe('结论');
    expect(stripAtMarker('结论\n[[A', true)).toBe('结论');
    expect(stripAtMarker('a [b]', true)).toBe('a [b]');
  });

  it('goes with the brief and leaves BRIEF / NEW_SESSION readable', () => {
    const text = '结论\n[[AT: ou_a]]\n[[BRIEF: 已出报告]]\n[[NEW_SESSION: 做完了]]';
    expect(briefOf(text)).toBe('已出报告');
    expect(newSessionRequest(stripBriefMarker(text))).toEqual({ summary: '做完了' });
    expect(stripBriefMarker('结论\n[[NEW_SESSION: x]]\n[[AT: ou_a]]')).toBe('结论\n[[NEW_SESSION: x]]');
    const state: RunState = { ...initialState, terminal: 'done', finalText: '结论\n[[AT: ou_a | 请看]]' };
    expect(stripControlMarkers(state).finalText).toBe('结论');
  });
});

describe('planAtNotice', () => {
  it('@s the named people with the note, or a default line', () => {
    expect(planAtNotice({ terminal: 'done', answerText: '报告\n[[AT: ou_a, ou_b | 报告出来了]]' })).toEqual({
      text: '报告出来了',
      mentions: [
        { key: '', openId: 'ou_a' },
        { key: '', openId: 'ou_b' },
      ],
    });
    expect(planAtNotice({ terminal: 'done', answerText: '报告\n[[AT: ou_a]]' })?.text).toBe(AT_NOTICE_DEFAULT);
  });

  it('leaves bots out and sends nothing when no one is left', () => {
    const notice = planAtNotice({
      terminal: 'done',
      answerText: 'x\n[[AT: ou_self, ou_bot, ou_a]]',
      excludeAt: new Set(['ou_self', 'ou_bot']),
    });
    expect(notice?.mentions.map((m) => m.openId)).toEqual(['ou_a']);
    expect(planAtNotice({ terminal: 'done', answerText: 'x\n[[AT: ou_bot]]', excludeAt: new Set(['ou_bot']) })).toBeUndefined();
  });

  it('sends nothing for runs that did not finish or had no marker', () => {
    expect(planAtNotice({ terminal: 'error', answerText: 'x\n[[AT: ou_a]]' })).toBeUndefined();
    expect(planAtNotice({ terminal: 'interrupted', answerText: 'x\n[[AT: ou_a]]' })).toBeUndefined();
    expect(planAtNotice({ terminal: undefined, answerText: 'x\n[[AT: ou_a]]' })).toBeUndefined();
    expect(planAtNotice({ terminal: 'done', answerText: '没有标记' })).toBeUndefined();
  });

  it('sends nothing when no answer is shown above it: [[NO_REPLY]] or markers only, in either order', () => {
    expect(planAtNotice({ terminal: 'done', answerText: '[[NO_REPLY]]\n[[AT: ou_a]]' })).toBeUndefined();
    expect(planAtNotice({ terminal: 'done', answerText: '[[AT: ou_a | 看一下]]\n[[NO_REPLY]]' })).toBeUndefined();
    expect(planAtNotice({ terminal: 'done', answerText: '[[NO_REPLY]]\n[[AT: ou_a]]\n[[BRIEF: 无事]]' })).toBeUndefined();
    expect(planAtNotice({ terminal: 'done', answerText: '[[AT: ou_a]]' })).toBeUndefined();
  });

  it('rides on the owner notice in owner-notify chats', () => {
    const notice = planOwnerNotice({
      ownerId: 'ou_owner',
      terminal: 'done',
      answerText: '结论\n[[AT: ou_a, ou_owner, ou_bot]]\n[[BRIEF: 已出报告]]',
      excludeAt: new Set(['ou_bot']),
    });
    expect(notice?.text).toBe('✅ 已出报告');
    expect(notice?.mentions.map((m) => m.openId)).toEqual(['ou_owner', 'ou_a']);
  });
});
