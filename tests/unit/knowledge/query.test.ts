import { describe, expect, it } from 'vitest';
import { cleanMessage, isShortQuery, linkWords, retrievalQuery } from '../../../src/knowledge/query.js';
import { KnowledgePushLedger } from '../../../src/knowledge/push-ledger.js';

describe('retrievalQuery', () => {
  it('searches a full question with its own words, plus what it quotes', () => {
    const q = retrievalQuery({
      messages: ['充电桩一代被当成二代了，帮忙看下 0x15'],
      quotes: ['ALB001022060555 改设置不生效'],
      recent: ['上一个问题：EMS 升级失败'],
      context: ['群里别的闲聊'],
    });
    expect(q.short).toBe(false);
    expect(q.query).toContain('充电桩');
    expect(q.context).toEqual([{ text: 'ALB001022060555 改设置不生效', weight: 1 }]);
  });

  it('lets a short follow-up borrow the previous questions and the last messages, counted less', () => {
    const q = retrievalQuery({
      messages: ['那 EUR 呢'],
      recent: ['q1', 'prod-sea 的 0x04 不上报怎么查', 'SEA 有几台老电池'],
      context: ['a', 'b', 'c', 'd', '最近一条：老电池 0x04'],
    });
    expect(q.short).toBe(true);
    expect(q.context.filter((part) => part.weight === 0.6).map((part) => part.text)).toEqual([
      'prod-sea 的 0x04 不上报怎么查',
      'SEA 有几台老电池',
    ]);
    expect(q.context.filter((part) => part.weight < 0.6)).toHaveLength(4);
  });

  it('treats a card click as the values it carried, and as a follow-up when they are few', () => {
    const q = retrievalQuery({
      messages: ['[card-click] {"choice":"a","ticket":"ANTELOPE-8827"}'],
      recent: ['8827 跳连修复单方案'],
    });
    expect(q.query).toBe('a ANTELOPE-8827');
    expect(q.short).toBe(true);
    expect(q.context[0]?.text).toBe('8827 跳连修复单方案');
  });
});

describe('cleanMessage', () => {
  it('drops plumbing keys of a card click', () => {
    expect(cleanMessage('[card-click] {"cmd":"cron.run","arg":"5449f0","bridge_token":"x"}')).toBe('5449f0');
  });

  it('keeps the Jira key and readable path words of a link, not the host or a token', () => {
    expect(linkWords('https://alphaess.atlassian.net/browse/ANTELOPE-8827')).toBe('ANTELOPE-8827');
    expect(linkWords('https://github.com/alphaess-developer/antelope/pull/5147')).toBe('alphaess-developer antelope');
    expect(linkWords('https://alphaess.feishu.cn/docx/R2yjbidZEoKyj7xPpBlcJcs3nye')).toBe('');
    expect(cleanMessage('看下 https://alphaess.feishu.cn/docx/R2yjbidZEoKyj7xPpBlcJcs3nye 这个')).toBe('看下 这个');
  });

  it('drops bridge plumbing: speaker labels, empty-message placeholders, mentions, HTML tags, ids and local paths', () => {
    expect(cleanMessage('[王仕龙 (user)]: <p>azure 太不稳定了</p>\n[王仕龙 (user)]: 时长呢')).toBe('azure 太不稳定了 \n时长呢');
    expect(cleanMessage('（对方发来一条没有正文的消息——通常是只 @ 了你的唤醒（ping）。请简短回应。）')).toBe('');
    expect(cleanMessage('@Occam 看下 ou_6dce5acebe068df928d087cb78cda45c 的附件 /Users/user/.lark-channel/profiles/claude/media/a.png')).toBe('看下 的附件');
    expect(cleanMessage('发邮件给 a@b.com')).toBe('发邮件给 a@b.com');
  });
});

describe('isShortQuery', () => {
  it('calls a message with fewer than four words of its own short', () => {
    expect(isShortQuery('继续')).toBe(true);
    expect(isShortQuery('好的，按这个做')).toBe(true);
    expect(isShortQuery('prod-eur 生产库的组织表怎么查')).toBe(false);
  });
});

describe('KnowledgePushLedger.recentQueries', () => {
  it('keeps the last three questions of a chat, without repeats', () => {
    const ledger = new KnowledgePushLedger();
    for (const q of ['a', 'b', 'a', 'c', 'd']) ledger.rememberQuery('oc_1', q);
    expect(ledger.recentQueries('oc_1')).toEqual(['a', 'c', 'd']);
    expect(ledger.recentQueries('oc_2')).toEqual([]);
  });
});
