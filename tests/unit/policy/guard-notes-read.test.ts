import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain JS hook without types
import { decide } from '../../../bin/bridge-guard.mjs';
import { claudeGuardArgs, ownerOnlyGuard } from '../../../src/policy/owner-guard';

const HOME = mkdtempSync(join(tmpdir(), 'guard-notes-'));
const LC = join(HOME, '.lark-channel');
const N = `${LC}/profiles/claude/knowledge/notes`;
const RO = join(HOME, 'code/mirror');
const WORK = join(HOME, 'work');

const guard = ownerOnlyGuard({
  larkChannelHome: LC,
  guestReadOnlyRoots: [RO],
  deniedCommands: [String.raw`(^|[\s;|&(/])az\s[^\n;|&]*\s(create|delete|login)(\s|$)`],
  workspace: WORK,
  chatId: 'oc_own',
  home: HOME,
  root: join(HOME, 'bridge'),
});
const cfg = JSON.parse(claudeGuardArgs(guard).env.LARK_CHANNEL_GUARD!);
const refused = (command: string): boolean => decide('Bash', { command }, cfg, WORK, {}) !== null;

describe('reads of the open notes, however the path is written', () => {
  it.each([
    `cd ${N}; cat global/a.md | cut -c1-900 | head -90`,
    `cd ${N} && head -c 7000 global-external/a.md`,
    `cd ${N}; grep -n -i -B2 -A8 -e "PGridLimit" -e "取电电流" global/a.md global-external/b.md | head -80`,
    `cd ${N}; ls global/ | grep micro; grep -il -E "inv_mode|InvMode" global/*.md global-external/*.md 2>/dev/null | head`,
    `cd ${N}; kbq 站点表 国家 | head -c 5000; echo; echo ----; cat global/a.md | head -c 14000`,
    `cd ${N}; for f in oc_own/site global/b global-external/c; do echo "== $f"; head -c 7000 $f.md; echo; done`,
    `cd ${N}; sed -n 1,40p global/a.md; cd /tmp && ls`,
    `cd /tmp; N=${N}; for f in global/a global-external/b; do echo "=== $f"; cat $N/$f.md | cut -c1-1200; done; ls`,
    `N=${N}; grep -rnE "M5" $N/global $N/global-external | sed "s#$N/##" | cut -c1-420 | head -20`,
    `grep -rnE 'DLQ' ${N}/global | sed 's#^${N}/##' | grep x`,
  ])('allows %s', (command) => expect(refused(command)).toBe(false));

  it.each([
    `cd ${N}; ls`,
    `cd ${N}; rg x`,
    `cd ${N}; grep -r x`,
    `cd ${N}; grep -r x .`,
    `cd ${N}; echo x | grep -r y`,
    `cd ${N}; echo *`,
    `cd ${N}; cat */a.md`,
    `cd ${N}; cat global*/a.md`,
    `cd ${N}; cat global-owner/a.md`,
    `cd ${N}; cat global/../global-owner/a.md`,
    `cd ${N}; cat {global,global-owner}/a.md`,
    `cd ${N}; grep {x,global-owner/a.md} global/a.md`,
    `cd ${N}; cat oc_other/a.md`,
    `cd ${N}; cat "global-owner/a.md"`,
    `cd ${N}; cat $(ls)`,
    `cd ${N}; X=global-owner; cat $X/a.md`,
    `cd ${N}; head -3 global/a.md global-owner/a.md`,
    `cd ${N}; grep -f global-owner/a.md global/a.md`,
    `cd ${N}; grep -C 3 global-owner/a.md global/a.md`,
    `cd ${N}; cat < global-owner/a.md`,
    `cd ${N}; cat global/a.md > global/b.md`,
    `cd ${N}; rm global/a.md`,
    `cd ${N}; sed -i '' 's/a/b/' global/a.md`,
    `cd ${N}; sort -o global/a.md global/b.md`,
    `cd ${N}; python3 -c "print(1)"`,
    `cd ${N}; cat global/a.md; cd global-owner; cat a.md`,
    `cat() { rg x; }; cd ${N}; cat global/a.md`,
    `alias cat='rg x'; cd ${N}; cat global/a.md`,
    `cd ${N}; for f in global/a global-owner/b; do cat $f.md; done`,
    `N=${N}; for f in global/a global-owner/b; do cat $N/$f.md; done`,
    `N=${N}; for f in global oc_other; do cat $N/$f/a.md; done`,
    `N=${N}; for f in global/a; do f=global-owner/b; cat $N/$f.md; done`,
    `N=${N}; for f in global; do cat $N/$f-owner/a.md; done`,
    `N=${N}; cat $N/$f; for f in global/a; do echo; done`,
    `N=${N}; grep -r x $N | sed "s#$N/##"`,
    `echo x | sed "s#${N}/#e id#e"`,
    `bash -c 'cd ${N}; ls'`,
  ])('refuses %s', (command) => expect(refused(command)).toBe(true));
});

describe('git listings with a quoted format', () => {
  it.each([
    `cd ${RO}; git branch -r --sort=-committerdate --format='%(refname:short) %(committerdate:iso)' | head -25`,
    `git -C ${RO} branch -a --format '%(refname:short) | %(authorname)' | head`,
    `cd ${RO}; git tag --sort=-creatordate --format='%(refname:short) %(creatordate:iso)' | head`,
    `cd ${RO}; git tag --contains $(git log --format=%h -S'collectUpperCase' -- src | tail -1) | sort -V`,
  ])('allows %s', (command) => expect(refused(command)).toBe(false));

  it.each([
    `cd ${RO}; git branch new`,
    `cd ${RO}; git branch "-D" old`,
    `cd ${RO}; git branch --format='%(refname)' new`,
    `cd ${RO}; git tag v1`,
    `cd ${RO}; git tag -a v1 -m 'x y'`,
    `cd ${RO}; git tag --contains $(git commit -m x)`,
    `cd ${RO}; git branch $(git log -1 --format=%h)`,
  ])('refuses %s', (command) => expect(refused(command)).toBe(true));
});

it('tells showing from controlling, and a sign-in mode from signing in', () => {
  expect(refused('launchctl list | grep -i scan')).toBe(false);
  expect(refused('launchctl list; launchctl kickstart -k gui/501/x')).toBe(true);
  expect(refused('launchctl print gui/501/x')).toBe(true);
  expect(refused('az storage fs list --account-name a --auth-mode login -o tsv')).toBe(false);
  expect(refused('az login --auth-mode login')).toBe(true);
  expect(refused('az storage fs delete --name a --auth-mode login')).toBe(true);
});
