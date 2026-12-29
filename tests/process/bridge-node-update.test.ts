import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'node-update-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `body` with the script loaded as `u`, the launch agent and node living in `dir`, and launchd faked. */
function python(body: string): string {
  const setup = `
import importlib.util, importlib.machinery, sys, os, datetime, plistlib
sys.dont_write_bytecode = True
l = importlib.machinery.SourceFileLoader('u', ${JSON.stringify(resolve('bin/bridge-node-update'))})
u = importlib.util.module_from_spec(importlib.util.spec_from_loader('u', l)); l.exec_module(u)
D = ${JSON.stringify(dir)}
u.NODE, u.PLIST = D + '/own/node', D + '/agent.plist'
def write(p, t):
    os.makedirs(os.path.dirname(p), exist_ok=True); open(p, 'w').write(t)
def agent(node):
    with open(u.PLIST, 'wb') as f: plistlib.dump({'ProgramArguments': [node, 'bridge.mjs'], 'KeepAlive': True}, f)
u.stop = lambda: None
`;
  const r = spawnSync('python3', ['-c', setup + body], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

describe.skipIf(process.platform === 'win32')('bridge-node-update', () => {
  it('picks the newest settled release of the major in use', () => {
    expect(
      python(`
day = datetime.date(2026, 12, 29)
index = [{'version': v, 'date': d} for v, d in [
  ('v28.0.0', '2026-12-01'), ('v26.16.0', '2026-12-28'), ('v26.9.0', '2026-10-01'),
  ('v26.15.1', '2026-12-17'), ('v27.0.0-alpha.1', '2026-12-01')]]
print(u.pick(index, 'v26.15.0', day), u.pick(index, 'v26.15.1', day), u.pick(index, None, day))
`),
    ).toBe('v26.15.1 None v26.15.1');
  });

  it('moves the bridge to the new node and keeps the rest of the launch agent', () => {
    expect(
      python(`
write(u.NODE, 'old'); write(D + '/new', 'new'); agent('/opt/homebrew/opt/node/bin/node')
u.start = lambda: True
ok = u.swap(D + '/new')
print(ok, open(u.NODE).read(), plistlib.load(open(u.PLIST, 'rb')) == {'ProgramArguments': [u.NODE, 'bridge.mjs'], 'KeepAlive': True})
`),
    ).toBe('True new True');
  });

  it.each([
    ['does not come up', 'u.start = lambda: seen.append(open(u.NODE).read()) or len(seen) > 1'],
    ['fails halfway', "u.start = lambda: seen.append(open(u.NODE).read()) or (len(seen) > 1 or 1 / 0)"],
  ])('puts node and launch agent back and starts the bridge again when it %s', (_, start) => {
    const out = python(`
seen = []
write(u.NODE, 'old'); write(D + '/new', 'new'); agent('/before')
${start}
print(u.swap(D + '/new'), open(u.NODE).read(), u.program(), seen)
`);
    expect(out.split('\n').at(-1)).toBe("False old /before ['new', 'old']");
  });

  // Without the Node.js Foundation's signature the privacy grant is lost, and
  // the bridge would hang on the dialog again.
  it.skipIf(process.platform !== 'darwin')('refuses a node that is not signed by the Node.js Foundation', () => {
    expect(
      python(`
import shutil
shutil.copy('/bin/echo', D + '/node')
try: u.check(D + '/node', 'v26.15.1')
except RuntimeError as e: print(e)
`),
    ).toContain('签名不是 Node.js Foundation');
  });
});
