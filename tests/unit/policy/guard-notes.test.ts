import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS hook
import { decide } from '../../../bin/bridge-guard.mjs';
import { bridgeRoot, claudeGuardArgs, ownerOnlyGuard } from '../../../src/policy/owner-guard';

// Reading open notes from inside the notes root is the same read as with full
// paths; the closed notes next to them stay closed however the line is written.

const HOME = '/Users/someone';
const LC = `${HOME}/.lark-channel`;
const N = `${LC}/profiles/claude/knowledge/notes`;
const CHAT = 'oc_c621c11eb11376e882a49104f08906fe';
const WORKSPACE = `${HOME}/.lark-channel-workspaces/claude/default`;
const guard = ownerOnlyGuard({
  larkChannelHome: LC,
  guestRoots: ['~/Desktop/coding/lark/alphaess'],
  guestReadOnlyRoots: ['~/.lark-channel/profiles/claude/skill-libraries'],
  deniedCommands: [],
  workspace: WORKSPACE,
  home: HOME,
  root: bridgeRoot(),
  chatId: CHAT,
});
const cfg = JSON.parse(claudeGuardArgs(guard).env.LARK_CHANNEL_GUARD as string);
// Present in a real profile: the notes can be read, never written.
cfg.rules.push({ path: `${LC}/profiles/claude/knowledge`, bash: 'write' });
const refused = (command: string, cwd = WORKSPACE) => Boolean(decide('Bash', { command }, cfg, cwd));

describe('open notes read from the notes root', () => {
  it.each([
    `cd ${N}; grep -ril crm global global-external external | head -20`,
    `cd ${N} && sed -n '1,80p' global/a--b.md`,
    `cd ~/.lark-channel/profiles/claude/knowledge/notes 2>/dev/null; cat global/a.md | cut -c1-900`,
    `cd ${N}\nfor f in global/a.md global-external/b.md; do echo "=== $f"; grep -n -i -B2 -A4 mbat $f | head -40; done`,
    `cd ${N}; for f in global/a external/b; do cat ${N}/$f.md; done`,
    `cd ${N}; grep -n x global/*.md | sed 's#^${N}/##'; kbq 关键词 2>&1 | head -5`,
    `cd ${N}; ls global | grep antelope; cat ${CHAT}/a.md`,
    `cd ${N}; head -5 global/a.md; sed -n 1,80p ${LC}/profiles/claude/skill-libraries/occam-skills/skills/x/SKILL.md`,
    `N=${N}; for f in global/a global-external/b; do cat "$N/$f.md"; done; grep -rl x $N/global $N/external | sed "s#$N/##"`,
    `S=${LC}/profiles/claude/skill-libraries/occam-skills/skills/x/scripts; cat $S/../config.json; ls $S/../../y`,
    `sort ${N}/global/a.md | uniq -c | head; uniq -f 1 ${N}/global/a.md`,
    `N=${N}\ncd $N && awk -F: '{print $1}' global/a.md`,
  ])('allows %s', (command) => {
    expect(refused(command)).toBe(false);
  });
});

describe('closed notes', () => {
  const cd = `cd ${N}; `;
  const n = `N=${N}; `;
  it.each([
    // named, or reached through an open directory
    `${cd}cat global-owner/a.md`,
    `${cd}cat Global-Owner/a.md`,
    `${cd}cat oc_other/a.md`,
    `${cd}cat global/../global-owner/a.md`,
    `${cd}cat global/a.md global-owner/a.md`,
    `${n}cat $N/global-owner/a.md`,
    `${n}cat $N/global/a.md $N/oc_other/a.md`,
    // the whole tree
    `${cd}ls`,
    `${cd}ls -la`,
    `${cd}grep -r x`,
    `${cd}grep -r x .`,
    `${cd}cat */a.md`,
    `${cd}cat g*/a.md`,
    `${cd}echo *`,
    `${cd}cat {global,global-owner}/a.md`,
    `${cd}find . -name '*.md'`,
    `${n}ls $N`,
    `${n}grep -r x $N/`,
    `${n}cd $N; cat global-owner/a.md`,
    // an option that swallows the wrong word
    `${cd}grep -rex global-owner`,
    `${cd}grep -f global-owner/a.md global/a.md`,
    `${cd}grep global/b.md global/a.md -e global-owner/a.md`,
    `${cd}head -5 global/a.md -n global-owner/a.md`,
    `${cd}cut -f1 -sdc global-owner/a.md`,
    // programs with a file of their own
    `${cd}awk '{while((getline l < "global-owner/a.md")>0)print l}' global/a.md`,
    `${cd}sed '1r global-owner/a.md' global/a.md`,
    `${cd}sed -n '/a\\/p;/w global/x/p' global/a.md`,
    `${cd}sed 's#a#b#w global/x' global/a.md`,
    `${cd}echo global-owner/a.md | xargs cat`,
    `${cd}bash -c 'cat global-owner/a.md'`,
    `${cd}python3 -c 'print(open("global-owner/a.md").read())'`,
    `${cd}cat < global-owner/a.md`,
    // the name means something else by the time it is used
    `${cd}for f in global/a.md; do f=global-owner/a.md; cat $f; done`,
    `${cd}for f in global/a.md; do printf -v f global-owner/a.md; cat $f; done`,
    `${cd}for f in global/a.md global-owner/a.md; do cat $f; done`,
    `${cd}for _ in global/a.md; do echo global-owner/a.md; cat $_; done`,
    `${n}for f in global/a; do f+=/../../global-owner/a; cat $N/$f.md; done`,
    `${n}for f in global/a; do f[1,-1]=global-owner/a; cat $N/$f.md; done`,
    `${n}N+=/global-owner; cat $N/global/a.md`,
    `${n}false && for f in global/a.md; do true; done; grep -r x $N/$f`,
    `${n}false && for f in global/a.md; do 'for' y; done; grep -r x $N/$f`,
    `${n}for g in 1; do false && for f in global/a.md; do repeat 1 true; done; grep -r x $N/$f; done`,
    `${n}for f in global/a.md; do cat $N/$f:h:h/global-owner/a.md; done`,
    `${n}cat \${N:h}/notes/global-owner/a.md`,
    // the directory is not where it seems
    `for i in 1 2; do cat global-owner/a.md; cd ${N}; done`,
    `${cd}cd global-owner; cat a.md`,
    `${cd}cd global; cat ../global-owner/a.md`,
    `cat $UNSET/${N}/global/../global-owner/a.md`,
    `cat $UNSET/"${N}/global/"../global-owner/a.md`,
    `cat $UNSET/${N}/global/**/../global-owner/a.md`,
    `cat $UNSET/${N}/global/{x,../global-owner}/a.md`,
    `cat $UNSET/${N}/global/.{.,}/global-owner/a.md`,
    // writing
    `echo x > "$UNSET"/${N}/global/a.md`,
    `uniq /tmp/a ${N}/global/a.md`,
    `${n}uniq $N/global/a.md $N/global/b.md`,
    `${cd}echo x > global/a.md`,
    `${cd}uniq global/a.md global/b.md`,
    `${cd}rm global/a.md`,
    `${n}echo x >> $N/global/a.md`,
    `${n}rm $N/global/a.md`,
  ])('refuses %s', (command) => {
    expect(refused(command)).toBe(true);
  });

  it('refuses them when the shell already stands in the root', () => {
    expect(refused('cat global-owner/a.md', N)).toBe(true);
    expect(refused('grep -r x .', N)).toBe(true);
  });
});
