import { describe, expect, it } from 'vitest';
import { placementOf, withoutMachine } from '../../../src/bot/machine-prefix';

describe('naming the machine', () => {
  it.each([
    ['/从机 跑一下全量测试', 'there', '跑一下全量测试'],
    ['  /主机 查日志', 'here', '  查日志'],
    ['/xhigh /从机 审一下这个 PR', 'there', '/xhigh 审一下这个 PR'],
    ['/从机', 'there', ''],
  ])('%s', (text, wanted, rest) => {
    expect(placementOf([text])).toEqual({ text: rest, wanted });
  });

  it.each(['从机 现在怎么样', '看看 /从机 是什么', '/从机器 x', '/xhigh 帮我看看'])('is not in: %s', (text) => {
    expect(placementOf([text])).toEqual({ text });
    expect(withoutMachine(text)).toBe(text);
  });

  it('of several messages the last that names one counts', () => {
    expect(placementOf(['/从机 做 A', '还有 B', '/主机 都在这边做'])).toEqual({ text: '做 A\n还有 B\n都在这边做', wanted: 'here' });
  });
});
