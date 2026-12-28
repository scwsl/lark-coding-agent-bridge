import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { bridgeRoot, claudeGuardArgs, ownerOnlyGuard, restrictedChatGuard } from '../../../src/policy/owner-guard';

// Read-only queries refused by mistake, taken from real refusals
// (2026-11-25 … 12-25), next to the writes that look like them.

const HOME = '/Users/someone';
const LC = `${HOME}/.lark-channel`;
const NOTES = `${LC}/profiles/claude/knowledge/notes`;
const SKILLS = `${LC}/profiles/claude/skill-libraries/occam-skills/skills`;
const PRODQ = `${SKILLS}/antelope-prod-readonly-query`;
const WORKSPACE = `${HOME}/.lark-channel-workspaces/claude/default`;
// The SQL rule of the live config, in short.
const TICK = '`';
const ESC = '\\`';
const SQL = String.raw`\b(?i:(?<!\bshow\s{1,9})create\s+(?:table|stable)\b|insert\s+into\b)`;

const guard = ownerOnlyGuard({
  larkChannelHome: LC,
  guestRoots: ['~/Desktop/coding/lark/alphaess'],
  guestReadOnlyRoots: ['~/.lark-channel/profiles/claude/skill-libraries'],
  deniedCommands: [SQL],
  workspace: WORKSPACE,
  home: HOME,
  root: bridgeRoot(),
  chatId: 'oc_c621c11eb11376e882a49104f08906fe',
});

function run(command: string, g = guard) {
  const { env } = claudeGuardArgs(g);
  const res = spawnSync(process.execPath, [g.hookScript], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: WORKSPACE }),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { code: res.status, stderr: res.stderr };
}

describe('comparisons in a query are not redirections', () => {
  it.each([
    ['prodq from its directory', `cd ${PRODQ} && bash scripts/prodq.sh aus td -e "SELECT ts FROM t WHERE ts > '2026-12-01'"`],
    ['under timeout, SQL over several lines', `cd ${PRODQ} && timeout 140 bash scripts/prodq.sh eur td \\\n -e "SELECT a\nFROM t\nWHERE a>0; SELECT 1" 2>&1 | awk '{print $1}' | tail -5`],
    ['through a function', `cd ${PRODQ}\nQ(){ echo "## $1"; python3 -I scripts/yq.py SG db "$2" 2>&1; }\nL="a > b"\nQ "x" "SELECT 1 FROM t WHERE created > '2026-01-01'"`],
    ['a PromQL threshold', `cd ${SKILLS}/x/scripts; python3 gq.py prom 'sum(kube_pod_status_reason{a="b"} > 0)' | tail -3`],
    ['an escaped backquote round a table name', `cd ${PRODQ} && bash scripts/prodq.sh aus td -e "SELECT 1 FROM ${ESC}t_A${ESC} WHERE a > 0"`],
    ['python reading a heredoc', `cd ${PRODQ}/scripts; python3 - <<'E'\nif 2 > x: print(1)\nE`],
  ])('allows %s', (_name, command) => expect(run(command)).toMatchObject({ code: 0 }));

  it.each([
    ['a plain redirect', `cd ${PRODQ} && echo hi > SKILL.md`],
    ['a redirect after a quoted comparison', `cd ${PRODQ} && bash scripts/prodq.sh aus td -e "a > 1" > out.txt`],
    ['a redirect to a quoted name', `cd ${PRODQ} && echo hi > "SKILL.md"`],
    ['text handed to sh -c', `cd ${PRODQ} && bash -c "echo hi > SKILL.md"`],
    ['text handed to eval', `cd ${PRODQ} && X="echo hi > SKILL.md"; eval "$X"`],
    ['text piped to a shell', `cd ${PRODQ} && echo "echo hi > SKILL.md" | sh`],
    ['a substitution inside quotes', `cd ${PRODQ} && echo "$(echo hi > SKILL.md)"`],
    ['a live backquote inside quotes', `cd ${PRODQ} && echo "${TICK}echo hi > SKILL.md${TICK}"`],
    ['a command after a comment ending in a backslash', `cd ${PRODQ} && echo a # \\\nawk 'BEGIN{print "x" > "SKILL.md"}'`],
    ['awk writing a file', `cd ${PRODQ} && awk 'BEGIN{print "x" > "SKILL.md"}'`],
    ['a shell reading a heredoc', `cd ${PRODQ} && bash <<'E'\necho hi > SKILL.md\nE`],
    ['xargs sh -c', `cd ${PRODQ} && echo a | xargs -I{} sh -c 'echo {} > SKILL.md'`],
  ])('refuses %s', (_name, command) => expect(run(command).code).toBe(2));

  it('says how to run the query instead', () => {
    expect(run(`cd ${PRODQ} && echo hi > SKILL.md`).stderr).toContain('用脚本的完整路径执行');
  });
});

describe('a directory kept in a variable', () => {
  it.each([
    ['a shared note', `N=${NOTES}; cat $N/global/a.md; grep -ril x $N/global $N/global-external`],
    ['braces and quotes', `N="${NOTES}"\nhead -5 "\${N}/global/a.md"`],
    ['~', `N=~/.lark-channel/profiles/claude/knowledge/notes; ls $N/global`.replace('~', HOME)],
  ])('allows %s', (_name, command) => expect(run(command)).toMatchObject({ code: 0 }));

  it.each([
    ['the owner-only layer', `N=${NOTES}; cat $N/global-owner/a.md`],
    ['another chat', `N=${NOTES}; cat $N/oc_other/a.md`],
    ['the notes root', `N=${NOTES}; grep -r x $N`],
    ['the bridge config', `N=${LC}; cat $N/config.json`],
    ['climbing out', `N=${NOTES}/global; cat $N/../../../config.json`],
    ['a second assignment', `N=${NOTES}/global; N=${LC}; cat $N/config.json`],
    ['a value read later', `N=${NOTES}/global; read N; cat $N/a.md; cat ${LC}/config.json`],
    ['an indirect use', `N=${LC}/config.json; M=N; cat \${!M}`],
  ])('refuses %s', (_name, command) => expect(run(command).code).toBe(2));
});

describe('owner-only commands', () => {
  it.each([
    ['SHOW CREATE', `bash ${PRODQ}/scripts/prodq.sh aus td -e "SHOW CREATE STABLE t"`],
    ['prose about SQL in a report', `cat > /tmp/a.md <<'EOF'\n先 INSERT INTO t，再核对\nEOF`],
  ])('allows %s', (_name, command) => expect(run(command)).toMatchObject({ code: 0 }));

  it.each([
    ['CREATE', `bash ${PRODQ}/scripts/prodq.sh aus td -e "CREATE STABLE t"`],
    ['SHOW, then CREATE', `bash ${PRODQ}/scripts/prodq.sh aus td -e "SHOW TABLES; CREATE TABLE t"`],
    ['SQL written to a script', `cat > /tmp/a.sh <<'EOF'\nmysql -e "INSERT INTO t"\nEOF`],
    ['prose run as a script', `cat > /tmp/a.md <<'EOF'\nmysql -e "INSERT INTO t"\nEOF\nbash /tmp/a.md`],
  ])('refuses %s', (_name, command) => expect(run(command).code).toBe(2));

  it('names what was refused and the read-only way', () => {
    const { stderr } = run(`bash ${PRODQ}/scripts/prodq.sh aus td -e "CREATE STABLE t"`);
    expect(stderr).toContain('CREATE STABLE');
    expect(stderr).toContain('不用请主人放行');
  });

  it('holds restricted chats to their own reply, prose included', () => {
    const fenced = restrictedChatGuard(guard, { deniedTools: [], deniedCommands: [SQL], refusal: '暂时不支持' } as never);
    const { code, stderr } = run(`cat > /tmp/a.md <<'EOF'\nINSERT INTO t\nEOF`, fenced);
    expect(code).toBe(2);
    expect(stderr).not.toContain('命中的内容');
  });
});

describe('text written to a prose file stays unchecked only while nothing can run it', () => {
  const push = ownerOnlyGuard({
    larkChannelHome: LC,
    deniedCommands: [String.raw`\bgit\s+push\b`],
    workspace: WORKSPACE,
    home: HOME,
    root: bridgeRoot(),
  });
  const note = (rest: string) => `cat > n.md <<'EOF'\ngit push origin main\nEOF\n${rest}`;

  it.each(['', 'cat n.md | head', 'python3 a.py --file n.md', 'mkdir -p d; mv n.md d/', "bash s.sh a; python3 -c 'print([1])'"])(
    'allows it before: %s',
    (rest) => expect(run(note(rest), push).code).toBe(0),
  );

  it.each([
    'sh n.md',
    'cat n.md | sh',
    '. ./n.md',
    'sh < n.md',
    'bash *.md',
    'F=n.md; bash $F',
    'cp n.md x.sh && sh x.sh',
    'cp n.md x.py; python3 x.py',
    'mv n.md x; chmod +x x; ./x',
  ])('refuses it before: %s', (rest) => expect(run(note(rest), push).code).toBe(2));
});

describe('a function takes data only when it hands it to nothing that runs it', () => {
  const target = `${HOME}/.local/bin/y`;
  it.each([
    ['awk', `f(){ awk "$1"; }; f 'BEGIN{print "x" > "${target}"}'`],
    ['a here-string to a shell', `f(){ sh <<< "$1"; }; f 'echo x > ${target}'`],
    ['a variable', `f(){ X="$1"; awk "$X"; }; f 'BEGIN{print > "${target}"}'`],
    ['a second definition', `f(){ echo "$1"; }; f(){ awk "$1"; }; f 'BEGIN{print > "${target}"}'`],
    ['its own command line', `f(){ "$@"; }; f awk 'BEGIN{print > "${target}"}'`],
  ])('refuses %s', (_name, command) => expect(run(command).code).toBe(2));
});
