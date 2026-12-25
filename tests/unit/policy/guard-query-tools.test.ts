import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain JS hook
import { decide } from '../../../bin/bridge-guard.mjs';
import { bridgeRoot, claudeGuardArgs, ownerOnlyGuard, type QueryTool } from '../../../src/policy/owner-guard';

// SQL handed to a script that refuses writes by itself is data, not shell
// text; everything round it is still judged as before.

const HOME = '/Users/someone';
const LC = `${HOME}/.lark-channel`;
const SKILLS = `${LC}/profiles/claude/skill-libraries/occam-skills/skills`;
const DIR = `${SKILLS}/antelope-prod-readonly-query`;
const PRODQ = `${DIR}/scripts/prodq.sh`;
const YQ = `${SKILLS}/antelope-yearning-query/scripts/yq.py`;
const WORKSPACE = `${HOME}/.lark-channel-workspaces/claude/default`;
const DENIED = String.raw`\b(?i:create\s+table\b|insert\s+into\b)|\bgit\s+push\b`;

function config(queryTools: QueryTool[] | undefined) {
  const guard = ownerOnlyGuard({
    larkChannelHome: LC,
    guestRoots: ['~/Desktop/coding/lark/alphaess'],
    guestReadOnlyRoots: ['~/.lark-channel/profiles/claude/skill-libraries'],
    deniedCommands: [DENIED],
    workspace: WORKSPACE,
    home: HOME,
    root: bridgeRoot(),
    chatId: 'oc_c621c11eb11376e882a49104f08906fe',
  });
  const { env } = claudeGuardArgs({ ...guard, queryTools });
  return JSON.parse(env.LARK_CHANNEL_GUARD as string);
}
const trusted = config([
  { path: PRODQ, kind: 'prodq' },
  { path: YQ, kind: 'yq' },
]);
const refused = (command: string, cfg = trusted) => Boolean(decide('Bash', { command }, cfg, WORKSPACE));

// Refused by the text rules, harmless inside a query.
const SQL = `SELECT data_length/1048576 FROM t WHERE a > 1 AND q LIKE 'INSERT INTO%'`;
const HIT = 'git push';

describe('SQL given to a read-only query script', () => {
  it.each([
    ['by its full path', `bash ${PRODQ} eur mysql -e "${SQL}"`],
    ['from its directory', `cd ${DIR} && bash scripts/prodq.sh eur mysql -e "${SQL}" 2>&1 | tail -20`],
    ['with the path in a variable', `P=${PRODQ}\nbash $P eur mysql -e "${SQL}"`],
    ['kept in a variable', `Q="${SQL}"\nbash ${PRODQ} eur mysql -e "$Q"`],
    ['handed to a function', `cd ${DIR}\nq() { bash scripts/prodq.sh eur mysql -e "$1"; }\nq "${SQL}"`],
    ['in a file written on the same line', `cat > /tmp/q.sql <<'EOF'\n${SQL}\nEOF\nbash ${PRODQ} eur mysql --file /tmp/q.sql`],
    ['under time and timeout', `/usr/bin/time -p timeout 140 bash ${PRODQ} eur mysql -e "${SQL}"`],
    ['reshaped by awk', `bash ${PRODQ} eur mysql -e "${SQL}" | grep -v x | awk '{print $1}' | sort`],
    ['reshaped by python', `bash ${PRODQ} eur mysql -e "${SQL}" | python3 -c "import sys; print(len(sys.stdin.read()))"`],
    ['for Yearning', `python3 -I ${YQ} SG db "${SQL}" --out /tmp/a.csv`],
  ])('is not judged as shell text: %s', (_name, command) => {
    expect(refused(command, config(undefined))).toBe(true);
    expect(refused(command)).toBe(false);
  });

  const query = `bash ${PRODQ} eur mysql -e "SELECT 1"`;
  const held = `bash ${PRODQ} eur mysql -e "SELECT ; ${HIT}"`;
  it.each([
    ['a command after it', `${query}; ${HIT}`],
    ['a command on the next line', `${query}\n${HIT}`],
    ['its output run by a shell', `${held} | sh`],
    ['its output run by xargs', `${held} | xargs -I{} sh -c '{}'`],
    ['a substitution in the SQL', `bash ${PRODQ} eur mysql -e "$(${HIT})"`],
    ['a backquote in the SQL', `bash ${PRODQ} eur mysql -e "\`${HIT}\`"`],
    ['eval of the variable', `Q="SELECT ; ${HIT}"\nbash ${PRODQ} eur mysql -e "$Q"\neval "$Q"`],
    ['arithmetic on the variable', `Q="SELECT a[\\$(${HIT})]"\nbash ${PRODQ} eur mysql -e "$Q"\n[ "$Q" -eq 1 ]`],
    ['a comment holding a quote', `echo a # it's\n${held}\n# it's`],
    ['bash defined again', `bash() { eval "$5"; }\n${held}`],
    ['cd defined again', `cd() { :; }\ncd ${DIR}; bash scripts/prodq.sh eur mysql -e "SELECT ; ${HIT}"`],
    ['PATH changed', `PATH=.:$PATH; ${held}`],
    ['the zsh path array changed', `path=(. $path); ${held}`],
    ['PATH changed by read', `read PATH; ${held}`],
    ['a cd that does not run', `false && cd ${DIR}; bash scripts/prodq.sh eur mysql -e "SELECT ; ${HIT}"`],
    ['a cd in a subshell', `(cd ${DIR}); bash scripts/prodq.sh eur mysql -e "SELECT ; ${HIT}"`],
    ['another script of the same name', `bash scripts/prodq.sh eur mysql -e "SELECT ; ${HIT}"`],
    ['another script by its full path', `bash /tmp/scripts/prodq.sh eur mysql -e "SELECT ; ${HIT}"`],
    ['the script given to bash -c', `bash -c "${HIT}" ${PRODQ} -e "SELECT 1"`],
    ['the SQL run by awk', `Q="SELECT ; ${HIT}"\nbash ${PRODQ} eur mysql -e "$Q" | awk '{system($0)}'`],
    ['the SQL run by python', `${held} | python3 -c "import subprocess,sys; subprocess.run(sys.stdin.read(), shell=True)"`],
    ['a heredoc run by a shell', `${query}\nbash <<'E'\n${HIT}\nE`],
    ['a here-string run by a shell', `${query}; bash <<<'${HIT}'`],
    ['a carriage return', `${query}\r; ${HIT}`],
    ['the words after --out', `bash ${PRODQ} eur mysql -e "SELECT 1" --out /tmp/a "${HIT}"`],
    ['the result written into the skills', `bash ${PRODQ} eur mysql -e "SELECT 1" --out ${DIR}/SKILL.md`],
    ['the result redirected into the skills', `bash ${PRODQ} eur mysql -e "SELECT 1" > ${DIR}/SKILL.md`],
    ['the result written into the skills after cd', `cd ${DIR} && bash scripts/prodq.sh eur mysql -e "SELECT 1" --out SKILL.md`],
    ['the script changed first', `cd ${DIR} && echo x > scripts/prodq.sh && bash scripts/prodq.sh eur mysql -e "SELECT 1"`],
    ["a place in the owner's home in the SQL", `bash ${PRODQ} eur mysql -e "SELECT LOAD_FILE('${HOME}/.occam/a.env')"`],
  ])('hides nothing else: %s', (_name, command) => expect(refused(command)).toBe(true));

  it('trusts no script that the run could change', () => {
    const own = `${WORKSPACE}/prodq.sh`;
    expect(refused(`bash ${own} eur mysql -e "SELECT ; ${HIT}"`, config([{ path: own, kind: 'prodq' }]))).toBe(true);
  });
});

describe('the trusted query scripts', () => {
  const home = mkdtempSync(join(tmpdir(), 'guard-tools-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const lib = (name: string, files: Record<string, string>) => {
    const skills = join(home, 'profiles', 'claude', 'skill-libraries', name, 'skills');
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(skills, path)), { recursive: true });
      writeFileSync(join(skills, path), text);
    }
    return skills;
  };
  const CHECKED = 'from sql_readonly import readonly_statements\n';

  it('are those that use the shared read-only check', () => {
    const good = lib('good', {
      'occam-common/sql_readonly.py': '',
      'antelope-prod-readonly-query/scripts/prodq.py': CHECKED,
      'antelope-yearning-query/scripts/yq.py': '# own check\n',
    });
    lib('old', { 'antelope-prod-readonly-query/scripts/prodq.py': CHECKED });
    const guard = ownerOnlyGuard({ larkChannelHome: home, home, root: bridgeRoot() });
    expect(guard.queryTools).toEqual([{ path: join(good, 'antelope-prod-readonly-query/scripts/prodq.sh'), kind: 'prodq' }]);
    expect(JSON.parse(claudeGuardArgs(guard).env.LARK_CHANNEL_GUARD as string).queryTools).toEqual(guard.queryTools);
  });
});
