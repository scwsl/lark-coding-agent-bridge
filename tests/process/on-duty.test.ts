import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = resolve('bin/on-duty');
let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'on-duty-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const seconds = (offset = 0): number => Math.floor(Date.now() / 1000) + offset;
const duty = (state: string, until: number, asOf = seconds()) => writeFileSync(join(dir, 'ha-duty'), `${state} ${until} ${asOf} main ${asOf}\n`);
const env = (label = 'com.x.task') => ({ ...process.env, LARK_CHANNEL_HOME: dir, XPC_SERVICE_NAME: label, ON_DUTY_POLL: '0.1' });
const run = (args: string[], label?: string) => spawnSync(script, args, { encoding: 'utf8', env: env(label), timeout: 20_000 });

describe('on-duty', () => {
  it('is not there without a second machine', () => {
    const { stdout, status } = run(['/bin/sh', '-c', 'echo "$1"; exit 3', 'sh', 'two  words']);
    expect([stdout, status]).toEqual(['two  words\n', 3]);
    expect(existsSync(join(dir, 'ha-ran'))).toBe(false);
  });

  it('on duty: becomes the command, and notes what runs since when', () => {
    duty('on', seconds(60));
    const { stdout } = run(['/bin/sh', '-c', 'echo $$; LC_ALL=C ps -o lstart= -p $$']);
    const [pid, startTime] = stdout.trim().split('\n');
    const noted = readFileSync(join(dir, 'ha-ran', 'com.x.task'), 'utf8').trim();
    expect(noted.replace(/\s+/g, ' ')).toMatch(new RegExp(`^main \\d+ ${pid} ${startTime!.trim().replace(/\s+/g, ' ')}$`));
  });

  it('leaves no note when started by hand', () => {
    duty('on', seconds(60));
    expect(run(['/bin/echo', 'x'], '0').stdout).toBe('x\n');
    expect(existsSync(join(dir, 'ha-ran'))).toBe(false);
  });

  it('leaves it to the other machine', () => {
    duty('off', 0);
    const { stdout, status } = run(['/bin/echo', 'x']);
    expect([stdout, status]).toEqual(['', 0]);
  });

  it.each([
    ['the lease in the file has run out', () => duty('on', seconds(-1), seconds(-300))],
    ['the bridge has not written since the machine woke up', () => duty('off', 0, seconds(-300))],
    ['it is unclear who is on duty', () => duty('wait', 0)],
  ])('waits when %s', async (_, prepare) => {
    prepare();
    const child = spawn(script, ['/bin/echo', 'x'], { env: env(), stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const exited = new Promise((done) => child.once('exit', done));
    await new Promise((done) => setTimeout(done, 400));
    expect([out, child.exitCode]).toEqual(['', null]);
    duty('on', seconds(60));
    await exited;
    expect(out).toBe('x\n');
  });

  it('--wait stays until it is this machine', async () => {
    duty('off', 0);
    const child = spawn(script, ['--wait', '/bin/echo', 'x'], { env: env(), stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const exited = new Promise((done) => child.once('exit', done));
    await new Promise((done) => setTimeout(done, 400));
    expect(child.exitCode).toBeNull();
    // The pair was turned off meanwhile.
    rmSync(join(dir, 'ha-duty'));
    await exited;
    expect(out).toBe('x\n');
  });
});
