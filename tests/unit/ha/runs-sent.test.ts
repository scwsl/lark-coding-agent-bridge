import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types';
import { AnsweredError } from '../../../src/ha/peer-link';
import { HostedRuns } from '../../../src/ha/runs/hosted';
import { SentRuns, type SentRunsDeps } from '../../../src/ha/runs/sent';
import { askLine } from '../../../src/platform/line-socket';
import { ScriptedRun } from '../../helpers/scripted-run';

const all: Array<() => void> = [];
afterEach(() => {
  for (const end of all.splice(0)) end();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(what: string, cond: () => boolean, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`never: ${what}`);
    await sleep(3);
  }
}

/** Both machines, 500 times as fast; the wire between them can be cut. */
function setup(overrides: Partial<SentRunsDeps> = {}, knowledgeSocket?: string) {
  const link = { up: true, calls: [] as string[] };
  const there: ScriptedRun[] = [];
  const here: ScriptedRun[] = [];
  const pulls: string[] = [];
  const streams = new Set<Readable>();
  const cut = () => {
    link.up = false;
    for (const stream of streams) stream.destroy(new Error('connection lost'));
  };
  const machine = { hosted: undefined as unknown as HostedRuns, full: undefined as string | undefined };
  const boot = () => {
    machine.hosted = new HostedRuns({
      spawn: async (opts, account, _identity, moved) => {
        if (account === 'broken') throw new Error('起不来');
        const run = new ScriptedRun(moved ? { ...opts, prompt: `（在从机上）${opts.prompt}` } : opts, account);
        there.push(run);
        return run;
      },
      accounts: async () => ['one', 'two'],
      why: () => undefined,
      full: () => machine.full,
      writeContext: () => undefined,
      ...(knowledgeSocket ? { knowledgeSocket } : {}),
      times: { hostedMs: 240, freshMs: 100, tickMs: 5, aliveMs: 10, goneMs: 100 },
    });
    const hosted = machine.hosted;
    all.push(() => hosted.stopTimer());
  };
  boot();
  const reach = async (route: string, body: object): Promise<unknown> => {
    await sleep(1);
    if (!link.up) throw new Error('ECONNREFUSED');
    link.calls.push(route);
    // As it arrives there: a copy, and answered with an error if it was turned down.
    const answer = await Promise.resolve()
      .then(() => machine.hosted.routes[route]!(JSON.parse(JSON.stringify(body)) as Record<string, unknown>))
      .catch((err: Error) => {
        throw new AnsweredError(err.message);
      });
    if (!link.up) throw new Error('ECONNRESET');
    return answer;
  };
  let duty = true;
  const sent = new SentRuns({
    note: '取代码的办法',
    call: async (route, body) => (await reach(route, body)) as never,
    stream: async (route, body) => {
      const stream = (await reach(route, body)) as Readable;
      streams.add(stream);
      return stream;
    },
    pull: async (sessionId) => void pulls.push(sessionId),
    onDuty: () => duty,
    dutySettled: async () => duty,
    resumable: () => true,
    readContext: () => undefined,
    times: { keepMs: 20, freshMs: 60, lostMs: 300, retryMs: 5, stopMs: 50 },
    owner: 1,
    ...overrides,
  });
  sent.useAccounts(() => ['default', 'one', 'two']);
  sent.start();
  all.push(() => sent.stop());
  const spawn = (over: Partial<AgentRunOptions> = {}, account = 'one', trip = { moved: false, away: false }) => {
    const place = sent.place(trip);
    const run = place.spawn(
      { runId: 'r', prompt: '问题', cwd: '/w', stopGraceMs: 20, ...over },
      {
        account: { id: account, label: '甲', env: {} },
        identity: undefined,
        local: (opts) => {
          const local = new ScriptedRun(opts, account, 4242);
          here.push(local);
          return local;
        },
      },
    );
    return { place, run, ...follow(run) };
  };
  const ready = () => eventually('in touch', () => sent.why() === undefined);
  return { sent, machine, boot, link, cut, there, here, pulls, spawn, ready, offDuty: () => void (duty = false) };
}

function follow(run: AgentRun): { events: AgentEvent[]; over: () => boolean } {
  const events: AgentEvent[] = [];
  let over = false;
  void (async () => {
    for await (const event of run.events) events.push(event);
    over = true;
  })();
  return { events, over: () => over };
}

const text = (delta: string): AgentEvent => ({ type: 'text', delta });
const system: AgentEvent = { type: 'system', sessionId: 's1', cwd: '/real/w' };
const done: AgentEvent = { type: 'done', sessionId: 's1', terminationReason: 'normal' };
const types = (events: AgentEvent[]) => events.map((e) => e.type);

describe('派到从机的任务', () => {
  it('runs over there as if it ran here', async () => {
    const { sent, there, here, pulls, spawn, ready } = setup();
    expect(sent.why()).toBe('联系不上从机');
    await ready();
    const { place, run, events, over } = spawn();
    expect([...place.without()]).toEqual(['default']);
    expect(place.suffix()).toBe(' · 从机');
    await eventually('started', () => there.length === 1);
    expect(there[0]!.opts).toMatchObject({ prompt: '问题', cwd: '/w' });
    there[0]!.say(system, text('回答'), done).exit();
    await eventually('over', over);
    expect(events).toEqual([{ type: 'system', sessionId: 's1', cwd: '/w' }, text('回答'), done]);
    expect(pulls).toEqual(['s1']);
    expect(await run.waitForExit(1)).toBe(true);
    expect(here).toHaveLength(0);
    expect(sent.count).toBe(0);
  });

  it('survives a broken connection without losing or repeating anything', async () => {
    const { link, cut, there, here, spawn, ready } = setup();
    await ready();
    const { events, over } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system, text('一'));
    await eventually('first', () => events.length === 2);
    cut();
    there[0]!.say(text('二'), text('三'));
    await sleep(100);
    link.up = true;
    await eventually('caught up', () => events.length === 4);
    there[0]!.say(done).exit();
    await eventually('over', over);
    expect(events.slice(1)).toEqual([text('一'), text('二'), text('三'), done]);
    expect(here).toHaveLength(0);
  });

  it('goes on here once the other machine is lost, when nothing can be running there any more', async () => {
    const { cut, there, here, spawn, ready } = setup();
    await ready();
    const { place, run, events, over } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system, text('一'), { type: 'tool_use', id: 't1', name: 'Bash', input: {} });
    await eventually('first', () => events.length === 3);
    expect(run.inject!('还有这个', '这个')).toBe(true);
    await eventually('told', () => there[0]!.heard.length === 1);
    cut();
    await eventually('back here', () => here.length === 1);
    expect(there[0]!.over).toBe(true);
    expect(events[3]).toMatchObject({ type: 'account', label: '甲', note: '从机失联，改由主机接着做' });
    expect(events[4]).toMatchObject({ type: 'tool_result', id: 't1', isError: true });
    expect(here[0]!.opts.sessionId).toBe('s1');
    expect(here[0]!.opts.prompt).toContain('没做完就中断了');
    expect(here[0]!.opts.prompt).toContain('--status-only');
    expect(here[0]!.opts.prompt).toContain('还有这个');
    expect(here[0]!.opts.prompt.endsWith('问题')).toBe(true);
    expect([...place.without()]).toEqual([]);
    expect(place.suffix()).toBe('');
    expect(run.pid).toBe(4242);
    expect(run.inject!('再补充', '再')).toBe(true);
    expect(here[0]!.heard).toEqual([{ prompt: '再补充', preview: '再' }]);
    here[0]!.say(text('接上了'), done).exit();
    await eventually('over', over);
    expect(events.at(-1)).toEqual(done);
  });

  it('says what had been done over there, which the conversation here may not know yet', async () => {
    const { cut, there, here, spawn, ready } = setup();
    await ready();
    const { run, events } = spawn();
    await eventually('started', () => there.length === 1);
    const step = (id: string, input: object, output?: string): AgentEvent[] => [
      { type: 'tool_use', id, name: 'Bash', input },
      ...(output === undefined ? [] : [{ type: 'tool_result' as const, id, output, isError: false }]),
    ];
    there[0]!.say(system, ...step('t0', { command: 'earlier' }, 'x'), { type: 'background', count: 1 }, done);
    await eventually('answered', () => events.length === 5);
    expect(run.send!('下一条')).toBe(true);
    await eventually('told', () => there[0]!.heard.length === 1);
    there[0]!.say(...step('t1', { command: 'git push' }, 'pushed\nok'), ...step('t2', { command: 'send it' }));
    await eventually('heard', () => events.length === 8);
    cut();
    await eventually('back here', () => here.length === 1);
    const { prompt } = here[0]!.opts;
    expect(prompt).toContain('- Bash：git push\n  已做完：pushed ok\n- Bash：send it\n  **做到一半断开');
    // The first turn was over, and all of it is here.
    expect(prompt).not.toContain('earlier');
    expect(prompt).toContain('- 取代码的办法');
    expect(prompt.endsWith('下一条')).toBe(true);
  });

  it('goes on here right away when the bridge over there has restarted', async () => {
    const { machine, boot, there, here, pulls, spawn, ready } = setup();
    await ready();
    const { events } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system);
    await eventually('first', () => events.length === 1);
    await machine.hosted.close('退出');
    boot();
    await eventually('back here', () => here.length === 1, 250);
    expect(pulls).toEqual(['s1']);
  });

  it('starts here, with the question as it was, when the other machine does not take it', async () => {
    const { here, spawn, ready } = setup();
    await ready();
    const { events } = spawn({}, 'broken');
    await eventually('here', () => here.length === 1);
    expect(here[0]!.opts.prompt).toBe('问题');
    expect(events[0]).toMatchObject({ type: 'account', note: '从机这次接不了（起不来），在主机处理' });
  });

  it('tells a conversation once that it is over there, and that it is back if it is not taken', async () => {
    const { there, here, spawn, ready } = setup();
    await ready();
    const { run, events, over } = spawn({ sessionId: 's1' }, 'one', { moved: true, away: false });
    await eventually('started', () => there.length === 1);
    expect(there[0]!.opts.prompt).toBe('（在从机上）问题');
    there[0]!.say(system, text('第一个回答'));
    await eventually('first', () => events.length === 2);
    there[0]!.listening = false;
    expect(run.inject!('补充一句', '补充')).toBe(true);
    there[0]!.say(done).exit();
    await eventually('again', () => there.length === 2);
    expect(there[1]!.opts.prompt).toBe('补充一句');
    there[1]!.say(system, done).exit();
    await eventually('over', over);

    spawn({ sessionId: 's1' }, 'broken', { moved: false, away: true });
    await eventually('here', () => here.length === 1);
    expect(here[0]!.opts.prompt).toMatch(/改在主机上处理[\s\S]*\n问题$/);
  });

  it('has its questions to the knowledge search answered by this machine', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-'));
    all.push(() => rmSync(dir, { recursive: true, force: true }));
    const socket = join(dir, 'kb.sock');
    const asked: string[] = [];
    const { machine, there, events, over, link, cut } = await (async () => {
      const pair = setup({ knowledge: async (line) => (asked.push(line), `answer to ${line}`) }, socket);
      await pair.ready();
      return { ...pair, ...pair.spawn() };
    })();
    await eventually('started', () => there.length === 1);
    expect(await askLine(socket, 'q1', 1_000)).toBe('answer to q1');
    expect(await Promise.all(['q2', 'q3'].map((q) => askLine(socket, q, 1_000)))).toEqual(['answer to q2', 'answer to q3']);
    there[0]!.say(system, text('一'), done).exit();
    await eventually('over', over);
    expect(types(events)).toEqual(['system', 'text', 'done']);
    expect(asked).toEqual(['q1', 'q2', 'q3']);
    expect(link.up).toBe(true);
    await eventually('gone', () => machine.hosted.count === 0);
    expect(JSON.parse(await askLine(socket, 'q4', 1_000))).toMatchObject({ ok: false });
    await machine.hosted.close('从机要当班了');
    expect(existsSync(socket)).toBe(false);
    cut();
  });

  it('is brought back when the agent says that it cannot do it there, after its process has ended', async () => {
    const { there, here, pulls, spawn, ready } = setup();
    await ready();
    const { events } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system, text('查到一半。\n\n[[TO_PRIMARY: 没有 EFK 账号]]'), done);
    await sleep(40);
    expect(here).toHaveLength(0);
    there[0]!.exit();
    await eventually('back here', () => here.length === 1);
    expect(events[1]).toEqual(text('查到一半。'));
    expect(events[2]).toMatchObject({ type: 'account', note: '从机做不了（没有 EFK 账号），改由主机接着做' });
    expect(types(events)).not.toContain('done');
    expect(pulls).toEqual(['s1']);
    expect(here[0]!.opts.prompt).toContain('没有 EFK 账号');
  });

  it.each([
    ['查到一半。\n\n[[TO_PRIMARY: 工作区在主机]]\n[[BRIEF: 冲突转主机解]]', '查到一半。\n[[BRIEF: 冲突转主机解]]'],
    ['查到一半。\n[[BRIEF: 冲突转主机解]]\n[[TO_PRIMARY: 工作区在主机]]\n', '查到一半。\n[[BRIEF: 冲突转主机解]]'],
    ['查到一半。\n[[TO_PRIMARY：工作区在主机]]\n\n[[AT: ou_1 | 看下 [ABC-1](https://x)]]\n[[BRIEF: [ABC-1] 转主机]]', '查到一半。\n\n[[AT: ou_1 | 看下 [ABC-1](https://x)]]\n[[BRIEF: [ABC-1] 转主机]]'],
  ])('…wherever among the other markers it says so: %j', async (said, shown) => {
    const { there, here, spawn, ready } = setup();
    await ready();
    const { events } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system, text(said), done).exit();
    await eventually('back here', () => here.length === 1);
    expect(events[1]).toEqual(text(shown));
    expect(here[0]!.opts.prompt).toContain('它说做不了：工作区在主机。');
  });

  it('…but not when it only talks about it', async () => {
    const { there, here, spawn, ready } = setup();
    await ready();
    const { events, over } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system, text('结尾要写 `[[TO_PRIMARY: 原因]]` 才会转回。'), done).exit();
    await eventually('over', over);
    expect(events[1]).toEqual(text('结尾要写 `[[TO_PRIMARY: 原因]]` 才会转回。'));
    expect(here).toHaveLength(0);
  });

  it('ends without a word here when this machine has lost its duty', async () => {
    const { cut, there, here, spawn, ready, offDuty } = setup();
    await ready();
    const { events, over } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system);
    await eventually('first', () => events.length === 1);
    cut();
    offDuty();
    await eventually('over', over);
    expect(here).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'interrupted' });
  });

  it('stops', async () => {
    const { there, here, spawn, ready } = setup();
    await ready();
    const { run, events, over } = spawn();
    await eventually('started', () => there.length === 1);
    await run.stop();
    expect(there[0]!.over).toBe(true);
    await eventually('over', over);
    expect(events).toEqual([{ type: 'done', terminationReason: 'interrupted' }]);
    expect(here).toHaveLength(0);
  });

  it('stops at once even before it has started', async () => {
    const { sent, there, spawn, ready } = setup();
    await ready();
    const { run, over } = spawn();
    await run.stop();
    await eventually('over', over);
    await eventually('nothing left', () => sent.count === 0 && there.every((r) => r.over));
  });

  it('stops within its time when nobody answers, and starts nothing on the conversation before it must have ended', async () => {
    const { sent, cut, there, here, spawn, ready } = setup();
    await ready();
    const { run, events, over } = spawn({ sessionId: 's1' });
    await eventually('started', () => there.length === 1);
    cut();
    const from = Date.now();
    await run.stop();
    expect(Date.now() - from).toBeLessThan(150);
    await eventually('over', over, 20);
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'interrupted' });
    expect(there[0]!.over).toBe(false);
    await sent.settled('s2');
    expect(there[0]!.over).toBe(false);
    await sent.settled('s1');
    expect(there[0]!.over).toBe(true);
    expect(here).toHaveLength(0);
  });

  it('hands the next message to a process kept for its background work', async () => {
    const { there, spawn, ready } = setup();
    await ready();
    const { run, events } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system, { type: 'background', count: 1 }, done);
    await eventually('answered', () => types(events).includes('done'));
    expect(run.send!('下一个问题')).toBe(true);
    await eventually('heard', () => there[0]!.heard.length === 1);
    there[0]!.say(text('第二个回答'), { type: 'background', count: 0 }, done);
    await eventually('answered', () => types(events).filter((t) => t === 'done').length === 2);
    expect(run.send!('太晚了')).toBe(false);
  });

  it('starts another process for a message that came just too late for the last one', async () => {
    const { there, spawn, ready } = setup();
    await ready();
    const { run, events, over } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system, text('第一个回答'));
    await eventually('first', () => events.length === 2);
    there[0]!.listening = false;
    expect(run.inject!('补充一句', '补充')).toBe(true);
    there[0]!.say(done).exit();
    await eventually('again', () => there.length === 2);
    expect(there[1]!.opts).toMatchObject({ prompt: '补充一句', sessionId: 's1' });
    there[1]!.say(system, text('第二个回答'), done).exit();
    await eventually('over', over);
    expect(types(events)).toEqual(['system', 'text', 'system', 'text', 'done']);
  });

  it('takes up background work that was cut off in a turn of its own, busy until that reports', async () => {
    const { cut, there, here, spawn, ready } = setup();
    await ready();
    const { events } = spawn();
    await eventually('started', () => there.length === 1);
    there[0]!.say(system, { type: 'background', count: 2 }, done);
    await eventually('answered', () => events.length === 3);
    cut();
    await eventually('back here', () => here.length === 1);
    expect(events.slice(3)).toEqual([
      { type: 'account', label: '甲', note: '从机失联，改由主机接着做' },
      { type: 'background', count: 2 },
      done,
    ]);
    expect(here[0]!.opts.prompt).toContain('后台任务没跑完');
    here[0]!.say(text('做完了'), done);
    await eventually('reported', () => events.length === 9);
    expect(events.slice(6)).toEqual([text('做完了'), { type: 'background', count: 0 }, done]);
  });

  it('counts on nothing an earlier process here had started before the other machine has answered', async () => {
    const { sent, link } = setup();
    link.up = false;
    let settled = false;
    void sent.settled('s1').then(() => (settled = true));
    await sleep(50);
    expect(settled).toBe(false);
    link.up = true;
    await eventually('settled', () => settled, 200);
  });

  it('says why nothing can be sent', async () => {
    const { sent, machine, ready, cut } = setup();
    await ready();
    await machine.hosted.close('这台在当班');
    await eventually('refuses', () => sent.why() === '这台在当班');
    machine.hosted.open();
    await ready();
    cut();
    await eventually('out of touch', () => sent.why() === '联系不上从机');
  });

  it('knows that the other machine has no room for more, and still goes on with what is there', async () => {
    const { sent, machine, ready } = setup();
    await ready();
    expect(sent.full()).toBeUndefined();
    machine.full = '磁盘只剩 9 GB';
    await eventually('full', () => sent.full() === '磁盘只剩 9 GB');
    expect(sent.why()).toBeUndefined();
    machine.full = undefined;
    await eventually('room again', () => sent.full() === undefined);
  });
});
