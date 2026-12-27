import { log } from '../../core/logger';
import { serveLines, type LineServer } from '../../platform/line-socket';

/** `kbq` gives up after five seconds, the tool hook sooner. */
const ANSWER_MS = 5_000;

/**
 * The knowledge search of a run on the machine that is not on duty. What a
 * turn may see, and what it has been shown, is known to the bridge that built
 * its prompt: questions are passed on to that one, answers handed back.
 */
export class KnowledgeRelay {
  private opening: Promise<LineServer | undefined> | undefined;
  private readonly pending = new Map<number, (answer: string) => void>();
  private asked = 0;

  /** `ask` returns false when there is nobody to pass a question on to. */
  constructor(
    private readonly path: string,
    private readonly ask: (n: number, line: string) => boolean,
  ) {}

  /** A run does without, rather than not start. */
  async open(): Promise<void> {
    this.opening ??= serveLines(this.path, (line) => this.passOn(line)).catch((err: unknown) => {
      log.warn('ha', 'knowledge-relay-failed', { err: String(err) });
      this.opening = undefined;
      return undefined;
    });
    await this.opening;
  }

  /** The bridge of this machine listens there itself when it is on duty: this one must be gone by then. */
  async close(): Promise<void> {
    const opening = this.opening;
    this.opening = undefined;
    for (const answer of this.pending.values()) answer(refused('closed'));
    await (await opening)?.close();
  }

  answer(n: number, text: string): void {
    this.pending.get(n)?.(text);
  }

  private passOn(line: string): Promise<string> {
    const n = ++this.asked;
    return new Promise((resolve) => {
      const settle = (text: string): void => {
        clearTimeout(timer);
        this.pending.delete(n);
        resolve(text);
      };
      const timer = setTimeout(() => settle(refused('no answer from the other machine')), ANSWER_MS);
      this.pending.set(n, settle);
      if (!this.ask(n, line)) settle(refused('no run'));
    });
  }
}

export const refused = (reason: string): string => JSON.stringify({ ok: false, reason });
