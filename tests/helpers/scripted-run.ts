import type { AgentEvent, AgentRun, AgentRunOptions } from '../../src/agent/types';

/** An agent process that says and hears exactly what the test wants. */
export class ScriptedRun implements AgentRun {
  readonly runId: string;
  readonly heard: Array<{ prompt: string; preview?: string }> = [];
  listening = true;
  stopped = 0;
  over = false;
  private readonly queue: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private readonly exits: Array<() => void> = [];

  constructor(
    readonly opts: AgentRunOptions,
    readonly account?: string,
    readonly pid?: number,
  ) {
    this.runId = opts.runId;
  }

  say(...events: AgentEvent[]): this {
    this.queue.push(...events);
    this.wake?.();
    return this;
  }

  exit(): void {
    this.over = true;
    this.listening = false;
    this.wake?.();
    for (const done of this.exits.splice(0)) done();
  }

  readonly events: AsyncIterable<AgentEvent> = {
    [Symbol.asyncIterator]: () => this.read(),
  };

  private async *read(): AsyncGenerator<AgentEvent> {
    for (;;) {
      const event = this.queue.shift();
      if (event) yield event;
      else if (this.over) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  async stop(): Promise<void> {
    this.stopped++;
    if (!this.over) this.say({ type: 'done', terminationReason: 'interrupted' }).exit();
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.over) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.exits.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  inject(prompt: string, preview: string): boolean {
    if (this.listening) this.heard.push({ prompt, preview });
    return this.listening;
  }

  send(prompt: string): boolean {
    if (this.listening) this.heard.push({ prompt });
    return this.listening;
  }
}
