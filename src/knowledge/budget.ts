/**
 * How long a run waits for its notes and skill index before it starts.
 *
 * They normally take well under a second. On 2026-12-29 and 12-30, with two
 * Maven builds on the host, preparing the prompt took 12 to 565 seconds and
 * the message sat there with nobody working on it. Both are thousands of
 * small files, and reference material the agent can still look up itself
 * (`kbq`), so they give way. The conventions and the chat's memory never do.
 */
export const KNOWLEDGE_WAIT_MS = 5_000;

const OUT_OF_TIME = Symbol('out of time');

/** One run's allowance: every step that may give way draws on the same few seconds. */
export class KnowledgeBudget {
  private readonly deadline: number;
  private late = false;

  constructor(ms: number = KNOWLEDGE_WAIT_MS) {
    this.deadline = Date.now() + ms;
  }

  /** Some step ran out of time: the agent was given less than there is. */
  get exceeded(): boolean {
    return this.late;
  }

  /** `work`'s value, or undefined once the allowance is used up (`work` goes on, unobserved). */
  async within<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof OUT_OF_TIME>((resolve) => {
      timer = setTimeout(() => resolve(OUT_OF_TIME), Math.max(0, this.deadline - Date.now()));
    });
    try {
      const value = await Promise.race([work, timeout]);
      if (value !== OUT_OF_TIME) return value;
      this.late = true;
      work.catch(() => undefined);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Tells the agent why less was pushed than usual, and where to look. */
export const KNOWLEDGE_TIMEOUT_INSTRUCTION =
  `主机繁忙，本轮查知识库超过 ${KNOWLEDGE_WAIT_MS / 1000} 秒没等到结果，已先开工：相关笔记没有推来，` +
  '技能索引和知识库地图可能是上一次的，也可能缺失。约定和会话记忆不受影响。涉及没把握的流程或历史结论时，先用 `kbq <关键词>` 自己查。';
