import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classify, resolveAutoEffort } from '../../src/agent/auto-effort';
import { log } from '../../src/core/logger';

const settings = resolveAutoEffort({ enabled: true, classifierModel: 'opus' })!;
const input = { text: '机密内容：帮我查一下设备', chatType: 'p2p' as const };
const good = JSON.stringify({ result: '{"level":"xhigh","reason":"多系统"}' });

describe.skipIf(process.platform === 'win32')('classify', () => {
  let dir: string;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'classify-'));
    warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A `claude` whose n-th call does the n-th thing (the last one repeats). */
  function fakeClaude(...calls: Array<{ out?: string; err?: string; code?: number; hangMs?: number }>): string {
    const bin = join(dir, 'claude');
    writeFileSync(
      bin,
      `#!${process.execPath}
const fs = require('node:fs');
const counter = ${JSON.stringify(join(dir, 'calls'))};
let n = 0;
try { n = Number(fs.readFileSync(counter, 'utf8')); } catch {}
fs.writeFileSync(counter, String(n + 1));
const calls = ${JSON.stringify(calls)};
const c = calls[Math.min(n, calls.length - 1)];
setTimeout(() => {
  if (c.err) process.stderr.write(c.err);
  if (c.out) process.stdout.write(c.out);
  process.exitCode = c.code ?? 0;
}, c.hangMs ?? 0);
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }
  const calls = (): number => Number(readFileSync(join(dir, 'calls'), 'utf8'));
  const failures = (): Array<Record<string, unknown>> =>
    warn.mock.calls.filter((c) => c[1] === 'rating-failed').map((c) => c[2] as Record<string, unknown>);

  it('answers on the first try without a word in the log', async () => {
    const binary = fakeClaude({ out: good });
    await expect(classify(settings, input, { cwd: dir, binary })).resolves.toMatchObject({ rung: 2, reason: '多系统' });
    expect(calls()).toBe(1);
    expect(failures()).toEqual([]);
  });

  it('tries once more after a failure, and logs why it failed', async () => {
    const binary = fakeClaude({ out: JSON.stringify({ is_error: true, result: 'API Error: 529 overloaded' }), code: 1 }, { out: good });
    const env = vi.fn(() => ({}));
    await expect(classify(settings, input, { cwd: dir, binary, env, scope: 'p2p:x' })).resolves.toMatchObject({ rung: 2 });
    expect(calls()).toBe(2);
    // The account is picked again for the second try.
    expect(env).toHaveBeenCalledTimes(2);
    expect(failures()).toEqual([
      expect.objectContaining({ scope: 'p2p:x', attempt: 1, why: 'exit', detail: 'code 1: API Error: 529 overloaded', retry: true }),
    ]);
  });

  it('gives up after the second failure; an off-format answer is logged by length only', async () => {
    const binary = fakeClaude({ out: JSON.stringify({ result: '机密内容：我觉得是 high' }) }, { out: 'not json' });
    await expect(classify(settings, input, { cwd: dir, binary })).resolves.toBeUndefined();
    expect(calls()).toBe(2);
    expect(failures().map((f) => [f.why, f.retry])).toEqual([
      ['answer', true],
      ['output', false],
    ]);
    expect(JSON.stringify(failures())).not.toContain('机密内容');
  });

  it('does not retry once the time is up', async () => {
    const binary = fakeClaude({ hangMs: 5_000, out: good });
    await expect(classify({ ...settings, timeoutMs: 300 }, input, { cwd: dir, binary })).resolves.toBeUndefined();
    expect(failures()).toEqual([expect.objectContaining({ why: 'timeout', retry: false })]);
  });

  it('reports a binary that is not there', async () => {
    await expect(classify(settings, input, { cwd: dir, binary: join(dir, 'missing') })).resolves.toBeUndefined();
    expect(failures()[0]).toMatchObject({ why: 'spawn', detail: 'ENOENT' });
  });
});
