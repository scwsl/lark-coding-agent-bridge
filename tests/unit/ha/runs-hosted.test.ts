import type { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentRunOptions } from '../../../src/agent/types';
import type { HaClock, Moment } from '../../../src/ha/clock';
import { HostedRuns, type HostedRunsDeps } from '../../../src/ha/runs/hosted';
import { RUNS_PROTOCOL, type RunLine } from '../../../src/ha/runs/wire';
import { ScriptedRun } from '../../helpers/scripted-run';

class Clock implements HaClock {
  t = 1_000_000;
  now(): Moment {
    return { wall: this.t, mono: this.t };
  }
}

const all: HostedRuns[] = [];
afterEach(() => {
  for (const hosted of all.splice(0)) hosted.stopTimer();
});

/** The machine that runs them, and a machine on duty that asks as it should unless told otherwise. */
function setup(overrides: Partial<HostedRunsDeps> = {}) {
  const clock = new Clock();
  const spawned: ScriptedRun[] = [];
  const contexts: unknown[] = [];
  const hosted = new HostedRuns({
    spawn: async (opts: AgentRunOptions, account) => {
      const run = new ScriptedRun(opts, account);
      spawned.push(run);
      return run;
    },
    accounts: async () => ['one', 'two'],
    why: () => undefined,
    writeContext: (context) => {
      contexts.push(context);
      return '/tmp/context.json';
    },
    clock,
    times: { tickMs: 5, aliveMs: 20, goneMs: 200 },
    ...overrides,
  });
  all.push(hosted);
  let seq = 0;
  let echo: Moment | undefined;
  const asked = (over: object = {}) => ({ v: RUNS_PROTOCOL, owner: 1, seq: ++seq, ...(echo ? { echo } : {}), ...over });
  const call = async <T = Record<string, unknown>>(route: string, body: object = {}): Promise<T> => {
    const answer = (await hosted.routes[route]!(asked(body))) as T & { stamp?: Moment };
    if (answer.stamp) echo = answer.stamp;
    return answer;
  };
  const start = (id: string, over: object = {}) => call('runs/start', { id, account: 'one', opts: { prompt: 'do it', cwd: '/w' }, ...over });
  const keep = (runs: Record<string, number> = {}, over: object = {}) =>
    call<{ why?: string; runs: string[]; accounts: string[] }>('runs/keep', { runs, ...over });
  return { hosted, clock, spawned, contexts, call, start, keep, next: () => ++seq };
}

async function lines(source: Readable, count: number): Promise<RunLine[]> {
  const out: RunLine[] = [];
  let text = '';
  for await (const chunk of source) {
    text += String(chunk);
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n')) {
      const line = text.slice(0, nl);
      text = text.slice(nl + 1);
      if (line) out.push(JSON.parse(line) as RunLine);
      if (out.length === count) return out;
    }
  }
  return out;
}

const text = (delta: string) => ({ type: 'text' as const, delta });
const soon = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

describe('从机代跑的任务', () => {
  it('starts a process and passes on what it says until it exits', async () => {
    const { hosted, spawned, contexts, start, keep, call } = setup();
    expect(await keep()).toMatchObject({ accounts: ['one', 'two'], runs: [] });
    await start('r1', { context: { scope: 's' } });
    expect(spawned[0]!.opts).toMatchObject({ runId: 'r1', prompt: 'do it', cwd: '/w', runContextFile: '/tmp/context.json' });
    expect(spawned[0]!.account).toBe('one');
    expect(contexts).toEqual([{ scope: 's' }]);
    expect(hosted.count).toBe(1);

    const stream = hosted.routes['runs/events']!({ owner: 1, id: 'r1', from: 0 }) as Readable;
    spawned[0]!.say(text('a'), text('b')).exit();
    expect(await lines(stream, 9)).toEqual([{ n: 1, event: text('a') }, { n: 2, event: text('b') }, { end: 'exit' }]);
    expect((await keep({ r1: 2 })).runs).toEqual([]);
    expect(hosted.count).toBe(0);
    // No longer wanted: forgotten.
    await keep();
    await expect(call('runs/input', { id: 'r1', n: 1, prompt: 'x' })).rejects.toThrow('no such run');
  });

  it('starts nothing twice, however often it is asked', async () => {
    const { spawned, start, keep } = setup();
    await keep();
    await Promise.all([start('r1'), start('r1')]);
    await start('r1');
    expect(spawned).toHaveLength(1);
  });

  it('goes on where the connection broke, and drops what has arrived', async () => {
    const { hosted, spawned, start, keep } = setup();
    await keep();
    await start('r1');
    spawned[0]!.say(text('a'), text('b'), text('c'));
    await soon();
    const events = (from: number) => hosted.routes['runs/events']!({ owner: 1, id: 'r1', from }) as Readable;
    expect(await lines(events(0), 2)).toEqual([{ n: 1, event: text('a') }, { n: 2, event: text('b') }]);
    expect(await lines(events(1), 2)).toEqual([{ n: 2, event: text('b') }, { n: 3, event: text('c') }]);
    await keep({ r1: 2 });
    expect(await lines(events(2), 1)).toEqual([{ n: 3, event: text('c') }]);
    await expect(lines(events(1), 1)).rejects.toThrow('gone');
  });

  it('shows that it is alive while a run has nothing to say', async () => {
    const { hosted, start, keep } = setup();
    await keep();
    await start('r1');
    const stream = hosted.routes['runs/events']!({ owner: 1, id: 'r1', from: 0 }) as Readable;
    for await (const chunk of stream) {
      expect(String(chunk)).toBe('\n');
      break;
    }
  });

  it('hands every message over once and in order, and says when nobody listens any more', async () => {
    const { spawned, contexts, start, keep, call } = setup();
    await keep();
    await start('r1');
    const input = (n: number, prompt: string, preview?: string) => call('runs/input', { id: 'r1', n, prompt, ...(preview ? { preview } : {}), context: { n } });
    expect(await input(1, 'also this', 'this')).toMatchObject({ taken: true });
    expect(await input(1, 'also this', 'this')).toMatchObject({ taken: true });
    await expect(input(3, 'too early')).rejects.toThrow('out of order');
    expect(await input(2, 'next question')).toMatchObject({ taken: true });
    expect(spawned[0]!.heard).toEqual([{ prompt: 'also this', preview: 'this' }, { prompt: 'next question' }]);
    expect(contexts).toHaveLength(4);
    spawned[0]!.listening = false;
    expect(await input(3, 'too late')).toMatchObject({ taken: false });
  });

  it('stops a run when asked to and reports its end', async () => {
    const { hosted, spawned, start, keep, call } = setup();
    await keep();
    await start('r1');
    await call('runs/stop', { id: 'r1' });
    const stream = hosted.routes['runs/events']!({ owner: 1, id: 'r1', from: 0 }) as Readable;
    expect(await lines(stream, 9)).toEqual([{ n: 1, event: { type: 'done', terminationReason: 'interrupted' } }, { end: 'exit' }]);
    expect(spawned[0]!.stopped).toBe(1);
  });

  it('ends what it runs when the other machine has not been heard for two minutes, whatever arrives from there late', async () => {
    const { hosted, clock, spawned, start, keep } = setup();
    await keep();
    await start('r1');
    clock.t += 60_000;
    // Late, and with nothing newer than what was known: asked long ago.
    await hosted.routes['runs/keep']!({ v: RUNS_PROTOCOL, owner: 1, seq: 90, echo: { wall: 1_000_000, mono: 1_000_000 }, runs: { r1: 0 } });
    clock.t += 59_000;
    await soon();
    expect(hosted.count).toBe(1);
    clock.t += 2_000;
    await soon();
    expect(hosted.count).toBe(0);
    expect(spawned[0]!.over).toBe(true);
    const stream = hosted.routes['runs/events']!({ owner: 1, id: 'r1', from: 0 }) as Readable;
    // What it says while it is being ended is not passed on.
    expect(await lines(stream, 9)).toEqual([{ end: 'cut', why: '和主机失去联系' }]);
  });

  it('goes on as long as it is asked to', async () => {
    const { hosted, clock, start, keep } = setup();
    await keep();
    await start('r1');
    for (let i = 0; i < 30; i++) {
      clock.t += 20_000;
      await keep({ r1: 0 });
    }
    await soon();
    expect(hosted.count).toBe(1);
  });

  it('ends what is not wanted any more, but not what was started after that was asked', async () => {
    const { hosted, spawned, start, keep, next } = setup();
    await keep();
    await start('r1');
    const early = next();
    await start('r2');
    await keep({}, { seq: early });
    await soon();
    expect(spawned.map((run) => run.over)).toEqual([true, false]);
    expect(hosted.count).toBe(1);
    // Asked for earlier than it was given up, arriving later.
    const before = next();
    await keep({ r2: 0 });
    await expect(start('r3', { seq: before })).rejects.toThrow('not wanted');
    expect(spawned).toHaveLength(2);
  });

  it('ends the runs of a process that is gone before it answers the next one, and listens to the old one no more', async () => {
    const { spawned, start, keep } = setup();
    await keep();
    await start('r1');
    expect((await keep({}, { owner: 2 })).runs).toEqual([]);
    expect(spawned[0]!.over).toBe(true);
    await expect(keep({ r1: 0 }, { owner: 1 })).rejects.toThrow('superseded');
  });

  it('takes nothing while it cannot, without having been in touch, or from another version', async () => {
    let why: string | undefined = '磁盘满了';
    const { hosted, clock, spawned, start, keep } = setup({ why: () => why });
    await expect(start('r1')).rejects.toThrow('磁盘满了');
    expect((await keep()).why).toBe('磁盘满了');
    why = undefined;
    clock.t += 40_000;
    await expect(start('r1')).rejects.toThrow('out of touch');
    await keep();
    await expect(start('r1', { v: RUNS_PROTOCOL + 1 })).rejects.toThrow('版本');
    await hosted.close('这台要当班了');
    await expect(start('r1')).rejects.toThrow('当班');
    hosted.open();
    await start('r1');
    expect(spawned).toHaveLength(1);
  });

  it('ends everything before it goes on duty itself, even a process that was just being started', async () => {
    let begin: (() => void) | undefined;
    const spawned: ScriptedRun[] = [];
    const { hosted, start, keep } = setup({
      spawn: async (opts) => {
        await new Promise<void>((resolve) => (begin = resolve));
        const run = new ScriptedRun(opts);
        spawned.push(run);
        return run;
      },
    });
    await keep();
    const starting = expect(start('r1')).rejects.toThrow('这台要当班了');
    await soon(5);
    const closing = hosted.close('这台要当班了');
    begin!();
    await Promise.all([closing, starting]);
    expect(spawned[0]!.over).toBe(true);
    expect(hosted.count).toBe(0);
  });

  it('says so when a process could not be started', async () => {
    const { hosted, start, keep } = setup({ spawn: async () => Promise.reject(new Error('没有这个账户')) });
    await keep();
    await expect(start('r1')).rejects.toThrow('没有这个账户');
    expect(hosted.count).toBe(0);
  });
});
