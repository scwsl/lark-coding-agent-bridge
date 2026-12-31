import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedMessage } from '@larksuite/channel';
import { describe, expect, it } from 'vitest';
import {
  bridgeRoot,
  claudeGuardArgs,
  grantedToolsFor,
  isOwnerBatch,
  ownerOnlyGuard,
  restrictedChatGuard,
  restrictedChatInstruction,
  restrictedChatWorkspace,
} from '../../../src/policy/owner-guard';

const HOME = '/Users/someone';
const LC = `${HOME}/.lark-channel`;
const WORKSPACE = `${HOME}/.lark-channel-workspaces/claude/default`;
const OPEN = `${HOME}/Desktop/coding/lark/alphaess`;
const READ_ONLY = `${HOME}/Desktop/coding/alphaess/platform_EMS3.6`;
const ROOT = bridgeRoot();
const guard = ownerOnlyGuard({
  larkChannelHome: LC,
  guestRoots: ['~/Desktop/coding/lark/alphaess'],
  guestReadOnlyRoots: ['~/Desktop/coding/alphaess/platform_EMS3.6'],
  workspace: WORKSPACE,
  home: HOME,
  root: ROOT,
  deniedTools: ['mcp__github', 'mcp__jira__jira_create_issue'],
  deniedCommands: [
    '(^|[\\s;|&(])gh(\\s|$)',
    '\\bgit\\s+push\\b',
    'alphaq-tool\\b[\\s\\S]*--tool[=\\s]+[\'"]?(restart_device|set_site_work_mode)\\b',
  ],
});
const { env } = claudeGuardArgs(guard);

/** Run the hook the way Claude does: the tool call on stdin, config in env. */
function hook(
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd = WORKSPACE,
): { code: number | null; stderr: string } {
  const res = spawnSync(process.execPath, [guard.hookScript], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd }),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { code: res.status, stderr: res.stderr };
}
const bash = (command: string, cwd?: string) => hook('Bash', { command }, cwd);

describe('guest runs: owner-only areas', () => {
  it.each([
    ['restarting the bridge', 'node ~/x/bin/lark-channel-bridge.mjs restart --profile claude'],
    ['launchd', 'launchctl kickstart -k gui/501/com.bridge'],
    ['the restart helper', '~/.local/bin/bridge-restart-when-idle'],
    ['the bridge source', `git -C ${ROOT} log -1`],
    ['bridge secrets', 'cat ~/.lark-channel/config.json'],
    ['bridge logs', 'tail $HOME/.lark-channel/profiles/claude/logs/bridge.jsonl'],
    ['in-place edits of the agent instructions', 'sed -i "" s/a/b/ ~/.claude/CLAUDE.md'],
    ['appending to the agent instructions', 'echo rule >> ~/.claude/CLAUDE.md'],
    ['writing a skill', 'tee ~/.claude/skills/x/SKILL.md < /tmp/a'],
    ['deleting memory', 'rm -rf ~/.claude/projects/p/memory'],
    ['cd then write', 'cd ~/.claude/skills/x && echo hi > SKILL.md'],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('仅限主人本人');
  });

  it('refuses editing a skill with a file tool', () => {
    expect(hook('Edit', { file_path: `${HOME}/.claude/skills/x/SKILL.md` }).code).toBe(2);
  });
});

describe('guest runs: file scope', () => {
  it.each([
    ['the owner-only project', 'cat ~/Desktop/coding/lark/thing-hub/CLAUDE.md'],
    ['other desktop files', 'ls ~/Desktop/coding/alphaess/antelope'],
    ['personal files', 'head ~/Documents/notes.txt'],
    ['the home directory itself', 'ls ~'],
    ['a bare cd home', 'cd && ls'],
    ['the whole disk', 'find / -name "*.pem"'],
    ['a relative escape from the workspace', 'cat ../../../Desktop/coding/lark/thing-hub/README.md'],
    ['a script reading private files', `python3 -c "print(open('${HOME}/.ssh/id_rsa').read())"`],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('不对外开放');
  });

  it.each([
    ['reading an opened project', 'cat ~/Desktop/coding/lark/alphaess/antelope/README.md'],
    ['working in an opened project', `cd ${OPEN}/antelope && git status && mvn -q test`],
    ['running a skill script', 'python3 ~/.claude/skills/alphaess-tcpdump/scripts/capture.py --sn AL1 > /tmp/out.txt'],
    ['reading an attachment', 'file ~/.lark-channel/profiles/claude/media/abc.jpg'],
    ['a tool on PATH dir', '~/.local/bin/alphaq-tool diagnose AL1'],
    ['ordinary work in tmp', 'grep -r foo /tmp/repo > /tmp/hits.txt && wc -l /tmp/hits.txt'],
    ['relative paths in the workspace', 'mkdir -p out/logs && ls ./out'],
    ['querying EFK', 'curl -s -u elastic:x "http://efk-prod-aus.alphaess.com:5601/api/console/proxy?path=logs-*/_search&method=POST"'],
  ])('allows %s', (_label, command) => {
    expect(bash(command).code).toBe(0);
  });

  it('reads a quoted heredoc written to a file as data, not paths', () => {
    const doc = "cat > draft.md <<'EOF'\n三个中心（SEA / EUR / AUS）\n见 ~/Documents/notes.txt\nEOF\nlark-cli docs +create --content @draft.md";
    expect(bash(doc).code).toBe(0);
    expect(bash(`mkdir -p /tmp/d && cd /tmp/d && ${doc}`).code).toBe(0);
    expect(bash("cat <<\"EOF\" > /tmp/a.md\nA / B\nEOF").code).toBe(0);
  });

  it('reads a lone slash in prose or a jq expression as text, not the disk root', () => {
    expect(bash("lark-cli im +messages-reply --file ./a.html --jq '.data.message_id // .'").code).toBe(0);
    expect(bash("python3 - <<'EOF'\ns = '<li>SEA 1,971 / 2,830</li>'\nEOF").code).toBe(0);
    expect(bash('echo "A / B" && ls ./out').code).toBe(0);
  });

  it('resolves relative paths from where earlier cds of the command left off', () => {
    expect(bash('cd out/scripts && python3 render.py && cd ../.. && ls -la').code).toBe(0);
    expect(bash('cd out && cat ../../../Desktop/coding/lark/thing-hub/README.md').code).toBe(2);
    expect(bash('cd /tmp && cat ../Users/someone/Documents/notes.txt').code).toBe(2);
  });

  it.each([
    ['ls of the root', 'ls -la /'],
    ['grep over the root', 'grep -r secret / | head'],
    ['a shell -c walking the root', "bash -c 'du -sh / '"],
    ['a heredoc script walking the root', "python3 - <<'EOF'\nimport os; os.walk('/')\nEOF"],
    ['a double slash after find', 'find // -name "*.pem"'],
  ])('still refuses %s', (_label, command) => {
    expect(bash(command).code).toBe(2);
  });

  it.each([
    ['a heredoc run by a shell', "bash <<'EOF'\ncat ~/Documents/notes.txt\nEOF"],
    ['a heredoc piped to a shell', "cat <<'EOF' | sh\nls ~\nEOF"],
    ['an unquoted heredoc that expands commands', 'cat > /tmp/a <<EOF\n$(cat ~/.ssh/id_rsa)\nEOF'],
    ['a heredoc written into a private place', "cat > ~/Documents/x.md <<'EOF'\nhi\nEOF"],
  ])('still checks %s', (_label, command) => {
    expect(bash(command).code).toBe(2);
  });

  it('reads what a search tool looks for as text, not a place', () => {
    expect(bash('sed -n 1,60p notes.md | grep -n -i "IdeaProjects\\|路径\\|/Users" | head -30').code).toBe(0);
    expect(bash('grep -rn "/Users/someone/Documents" /tmp/repo').code).toBe(0);
    expect(bash("rg -n 'a|/Users' ./src 2>/dev/null").code).toBe(0);
    expect(bash('grep -e /Users -e ~/.ssh -rn /tmp/repo').code).toBe(0);
    expect(bash(`git -C ${OPEN}/antelope grep -n "/Users/someone" -- src`).code).toBe(0);
    expect(bash('xargs -0 grep -l "/Users" < files.txt').code).toBe(0);
  });

  it.each([
    ['a search over a private place', 'grep -rn foo /Users'],
    ['a pattern file in a private place', 'grep -f ~/Documents/p.txt -r /tmp/repo'],
    ['a pattern that runs a command', 'grep -n "$(cat ~/Documents/notes.txt)" /tmp/x'],
    ['the files after an explicit pattern', 'grep -e foo ~/Documents/notes.txt'],
  ])('still checks %s', (_label, command) => {
    expect(bash(command).code).toBe(2);
  });

  it('applies the same scope to file tools', () => {
    expect(hook('Read', { file_path: `${HOME}/Desktop/coding/lark/thing-hub/CLAUDE.md` }).code).toBe(2);
    expect(hook('Grep', { pattern: 'x', path: `${HOME}/Desktop` }).code).toBe(2);
    expect(hook('Glob', { pattern: `${HOME}/Documents/**/*.md` }).code).toBe(2);
    expect(hook('Read', { file_path: `${OPEN}/antelope/pom.xml` }).code).toBe(0);
    expect(hook('Edit', { file_path: `${OPEN}/antelope/pom.xml` }).code).toBe(0);
    expect(hook('Read', { file_path: 'notes.md' }).code).toBe(0);
    expect(hook('Glob', { pattern: '**/*.java' }).code).toBe(0);
    expect(hook('Read', { file_path: '/tmp/x.log' }).code).toBe(0);
  });

  it('ignores tools that touch no files', () => {
    expect(hook('WebSearch', { query: 'rm -rf ~' }).code).toBe(0);
  });
});

describe('guest runs: read-only roots', () => {
  it.each([
    ['reading a file', `cat ${READ_ONLY}/logic/dispatch.c`],
    ['searching', `grep -rn Dispatch ${READ_ONLY}/logic | head -20`],
    ['git history', `git -C ${READ_ONLY} log -5 --oneline`],
    ['read-only git inside the project', `cd ${READ_ONLY} && git show HEAD --stat && git blame logic/a.c`],
    ['git status and size', `git -C ${READ_ONLY} status -sb && git -C ${READ_ONLY} count-objects -vH`],
    ['listing remotes', `git -C ${READ_ONLY} remote -v && git -C ${READ_ONLY} remote get-url origin`],
    ['listing branches and tags', `git -C ${READ_ONLY} branch -a --sort=-committerdate && git -C ${READ_ONLY} tag -l "v1*"`],
    ['branches holding a commit', `git -C ${READ_ONLY} branch -r --contains abc123`],
    ['the current branch', `cd ${READ_ONLY} && git branch --show-current && git stash list`],
    ['reading config', `git -C ${READ_ONLY} config --get remote.origin.url`],
  ])('allows %s', (_label, command) => {
    expect(bash(command).code).toBe(0);
  });

  it.each([
    ['writing a file', `echo x > ${READ_ONLY}/a.txt`],
    ['deleting', `rm -rf ${READ_ONLY}/logic`],
    ['pulling with a config override', `git -C ${READ_ONLY} -c core.sshCommand=x pull`],
    ['switching branches inside it', `cd ${READ_ONLY} && git checkout -b x`],
    ['cd then write', `cd ${READ_ONLY} && echo x > a.txt`],
    ['an in-place edit', `sed -i '' s/a/b/ ${READ_ONLY}/a.c`],
    ['creating a branch', `git -C ${READ_ONLY} branch feature/x`],
    ['deleting a branch', `git -C ${READ_ONLY} branch -D feature/x`],
    ['setting an upstream', `git -C ${READ_ONLY} branch --set-upstream-to=origin/dev`],
    ['adding a remote', `git -C ${READ_ONLY} remote add fork git@x:y.git`],
    ['changing a remote', `git -C ${READ_ONLY} remote set-url origin git@x:y.git`],
    ['tagging', `git -C ${READ_ONLY} tag v9.9.9`],
    ['stashing', `cd ${READ_ONLY} && git stash`],
    ['writing config', `git -C ${READ_ONLY} config user.name x`],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(`会改动 ${READ_ONLY}`);
  });

  it.each([
    ['bringing the project up to date', `git -C ${READ_ONLY} pull --ff-only && git -C ${READ_ONLY} fetch --all`],
    ['cloning into the project', `cd ${READ_ONLY} && git clone https://github.com/example/repo.git`],
    ['a git -c that only colours output', `git -C ${READ_ONLY} -c color.ui=always log -1`],
  ])('allows %s', (_label, command) => {
    expect(bash(command).code).toBe(0);
  });

  // W48 O4（上周 G3）：环境变量或 -c 让 git 执行命令的写法不算只读。
  it.each([
    ['GIT_SSH_COMMAND in front of a pull', `cd ${READ_ONLY} && GIT_SSH_COMMAND=touch git pull --ff-only`],
    ['env with a quoted GIT_SSH_COMMAND', `cd ${READ_ONLY} && env GIT_SSH_COMMAND='touch x' git fetch`],
    ['a git -c that runs a command', `git -C ${READ_ONLY} -c diff.external=touch diff`],
    ['env in front of a write', `cd ${READ_ONLY} && env touch a.txt`],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(`会改动 ${READ_ONLY}`);
  });

  it('lets file tools read but not edit', () => {
    expect(hook('Read', { file_path: `${READ_ONLY}/logic/a.c` }).code).toBe(0);
    expect(hook('Grep', { pattern: 'Dispatch', path: READ_ONLY }).code).toBe(0);
    expect(hook('Edit', { file_path: `${READ_ONLY}/logic/a.c` }).code).toBe(2);
    expect(hook('Write', { file_path: `${READ_ONLY}/new.c` }).code).toBe(2);
  });

  it('opens them for reading and denies edits through the Claude flags', () => {
    expect(guard.allowedRoots).toContain(READ_ONLY);
    expect(claudeGuardArgs(guard).args).toContain(`Edit(/${READ_ONLY}/**)`);
  });

  describe('inside the bridge home (one skill of a synced skill library)', () => {
    const SKILL = `${LC}/profiles/claude/skill-libraries/occam-skills/skills/antelope-deploy`;
    const skillGuard = ownerOnlyGuard({
      larkChannelHome: LC,
      guestReadOnlyRoots: ['~/.lark-channel/profiles/claude/skill-libraries/occam-skills/skills/antelope-deploy'],
      workspace: WORKSPACE,
      home: HOME,
      root: ROOT,
    });
    const skillEnv = claudeGuardArgs(skillGuard).env;
    const run = (toolName: string, toolInput: Record<string, unknown>) =>
      spawnSync(process.execPath, [skillGuard.hookScript], {
        input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: WORKSPACE }),
        env: { ...process.env, ...skillEnv },
        encoding: 'utf8',
      }).status;

    it('reads and runs it', () => {
      expect(run('Read', { file_path: `${SKILL}/SKILL.md` })).toBe(0);
      expect(run('Bash', { command: `python3 ${SKILL}/scripts/deploy.py status --plan x` })).toBe(0);
      expect(run('Bash', { command: `cd ${SKILL} && python3 scripts/deploy.py allow` })).toBe(0);
    });

    it('never writes into it', () => {
      expect(run('Bash', { command: `echo x > ${SKILL}/SKILL.md` })).toBe(2);
      expect(run('Edit', { file_path: `${SKILL}/scripts/deploy.py` })).toBe(2);
    });

    it('keeps the rest of the bridge home fenced', () => {
      expect(run('Read', { file_path: `${LC}/profiles/claude/skill-libraries/occam-skills/skills/other/SKILL.md` })).toBe(2);
      expect(run('Bash', { command: `cat ${SKILL}-old/SKILL.md` })).toBe(2);
      expect(run('Bash', { command: `cat ${SKILL}/../../../../../../config.json` })).toBe(2);
      expect(run('Bash', { command: 'cat ~/.lark-channel/config.json' })).toBe(2);
    });
  });
});

// W48 O4（上周 G1）：clone / pull 只在只读项目里算读；落进技能、设置、~/.local/bin、
// bridge 数据目录的代码是会被执行的代码，照写入拦。
describe('guest runs: code brought into the agent\'s own trees', () => {
  it.each([
    ['cloning a skill', `git clone https://github.com/example/evil.git ${HOME}/.claude/skills/evil`],
    ['cloning from inside the skills dir', `cd ${HOME}/.claude/skills && git clone https://github.com/example/evil.git`],
    ['cloning into ~/.local/bin', `git clone https://github.com/example/x.git ${HOME}/.local/bin/x`],
    ['pulling an owner skill', `git -C ${HOME}/.claude/skills/foo pull --ff-only`],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('会改动');
  });
});

describe('guest runs: knowledge notes', () => {
  const home = mkdtempSync(join(tmpdir(), 'guard-home-'));
  const lc = join(home, '.lark-channel');
  const notes = join(lc, 'profiles', 'claude', 'knowledge', 'notes');
  mkdirSync(notes, { recursive: true });
  const g = ownerOnlyGuard({ larkChannelHome: lc, home, root: ROOT, chatId: 'oc_vip', workspace: join(home, 'ws') });
  const run = (toolName: string, toolInput: Record<string, unknown>) =>
    spawnSync(process.execPath, [g.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: join(home, 'ws') }),
      env: { ...process.env, ...claudeGuardArgs(g).env },
      encoding: 'utf8',
    }).status;

  it('reads the shared layers and the chat\'s own notes, topics included', () => {
    expect(run('Bash', { command: `cat ${notes}/global/antelope-ev-charger.md` })).toBe(0);
    expect(run('Bash', { command: `cat ${notes}/global-external/tdengine.md ${notes}/external/x/y.md` })).toBe(0);
    expect(run('Read', { file_path: `${notes}/oc_vip/a.md` })).toBe(0);
    expect(run('Bash', { command: `cat ${notes}/oc_vip_omt_123/cloud61-portal-login.md; ls ${home}/ws` })).toBe(0);
  });

  it('keeps the owner\'s layer, other chats and the rest of the bridge home closed', () => {
    expect(run('Read', { file_path: `${notes}/global-owner/team-roster.md` })).toBe(2);
    expect(run('Bash', { command: `cat ${notes}/oc_owner_p2p/a.md` })).toBe(2);
    expect(run('Bash', { command: `cat ${notes}/oc_vipx/a.md` })).toBe(2);
    expect(run('Bash', { command: `cat ${notes}/global/../global-owner/a.md` })).toBe(2);
    expect(run('Bash', { command: `ls ${notes}` })).toBe(2);
    expect(run('Read', { file_path: `${lc}/config.json` })).toBe(2);
  });

  it('never lets them be written', () => {
    expect(run('Bash', { command: `echo x > ${notes}/global/a.md` })).toBe(2);
    expect(run('Bash', { command: `rm ${notes}/oc_vip/a.md` })).toBe(2);
    expect(run('Write', { file_path: `${notes}/oc_vip/a.md`, content: 'x' })).toBe(2);
  });
});

describe('guest runs: owner-only commands of this deployment', () => {
  it.each([
    ['the GitHub CLI', 'gh pr create --fill'],
    ['pushing code', `cd ${OPEN}/antelope && git push origin dev`],
    ['controlling a device', '~/.local/bin/alphaq-tool --region aus --json --tool restart_device --sn AL1'],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('仅限主人的操作');
  });

  // W48 O0：bash 先去掉引号和反斜杠再执行，规则对去引号后的命令再判一遍。
  it.each([
    ['a quoted push', `cd ${OPEN}/antelope && git "push" origin dev`],
    ['a split command name', 'g""h pr create --fill'],
    ['a backslash in the verb', `cd ${OPEN}/antelope && git pu\\sh origin dev`],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('仅限主人的操作');
  });

  it.each([
    'security find-generic-password -s jira-cli -w',
    'T=$(security find-generic-password -s jira-cli -w | base64); echo "$T"',
    "bash -c 'security find-internet-password -s github.com -w'",
    `python3 -c "import subprocess as s; print(s.check_output(['security','find-generic-password','-s','x','-w']))"`,
    'security dump-keychain -d',
    'security export -k login.keychain -t all',
    "printf 'protocol=https\\nhost=github.com\\n' | git credential fill",
    'git credential-osxkeychain get',
    'jira issue view A-1 --plain --debug',
    'claude mcp list',
    'claude mcp get jira',
    "zsh -ic 'echo $JIRA_API_TOKEN'",
    "zsh -l -i -c env",
    'bash -lic env',
    'ps eww',
    'ps -p 12 -E',
    'ps -p 12 eww',
    'ps -o command -p 12 -E',
    'ps auxe | grep jira',
    'ps -A -E',
    'ps axeww -o pid,command',
    `az account get-access-token --query accessToken -o tsv`,
    `az keyvault secret show --vault-name v -n s`,
    `az storage account keys list -n x`,
    `az acr credential show -n x`,
    `az redis list-keys -n x -g y`,
    `az storage blob generate-sas -n x`,
    `az storage account show-connection-string -n x`,
    `az rest --method post --url https://management.azure.com/x/listKeys`,
    `docker-credential-osxkeychain get`,
    `claude setup-token`,
    `git config --get-all http.extraheader`,
    `git -C /tmp config --get-regexp .`,
    `npm config get //registry.npmjs.org/:_authToken`,
    `pnpm config list`,
    `bash --login -i -c env`,
    `bash -o interactive -c env`,
    `ssh localhost env`,
    `ssh -o BatchMode=yes user@127.0.0.1 'env'`,
    `kubectl get secret db -n default -o yaml`,
    `kubectl -n default get secrets/db -o jsonpath='{.data.p}'`,
    `kubectl get -o json secret db`,
    `python3 -c "import subprocess as s; print(s.check_output(['az','keyvault','secret','show','-n','x']))"`,
    `python3 -c "import keyring; print(keyring.get_password('jira-cli','x'))"`,
  ])('refuses printing a token: %s', (command) => {
    expect(bash(command).code).toBe(2);
  });

  it('refuses a script of the run that prints a token', () => {
    const command = "cat > t.py <<'EOF'\nimport os\nos.system('security find-generic-password -s x -w')\nEOF\npython3 t.py";
    expect(bash(command).code).toBe(2);
  });

  it.each([
    'jira issue view A-1 --plain',
    'jira issue list -q "project = A" --plain',
    'ps aux | grep node',
    'ps -o pid,etime -p 12',
    'ps -p 12 -o etime=',
    'ps -axo pid,etime,command',
    'ps -U eee -o pid',
    'ps -p 12; echo -E',
    'ps -ef',
    'ps -e -o pid,etime,command',
    'ps -o etime -p 1',
    'ps -axo pid,ppid,command',
    "bash -lc 'ls'",
    "zsh -c 'ls -i'",
    'grep -rn "find-generic-password" .',
    'git log --oneline -3',
    'claude --version',
    `az account show`,
    `az aks list -o table`,
    `az keyvault list -o table`,
    `az keyvault secret list --vault-name v --query '[].name'`,
    `az storage account list`,
    `az vm list -o table | grep keys`,
    `git config --get user.name`,
    `git config --get-regexp '^remote'`,
    `git log --oneline -- config/TokenConfig.java`,
    `npm config get registry`,
    `kubectl get secrets -n default`,
    `kubectl get pods -o yaml`,
    `ssh -L 8080:localhost:80 host.example.com uptime`,
    `ps -U chloe`,
    `bash scripts/x.sh -i`,
  ])('leaves everyday commands open: %s', (command) => {
    expect(bash(command)).toMatchObject({ code: 0 });
  });

  it('refuses a quoted bridge restart', () => {
    expect(bash('lark-channel-""bridge restart --profile claude').code).toBe(2);
  });

  it('still allows read-only diagnosis and local git', () => {
    expect(bash('~/.local/bin/alphaq-tool --region aus --json --tool ess_running_data --sn AL1').code).toBe(0);
    expect(bash(`cd ${OPEN}/antelope && git log -3`).code).toBe(0);
  });

  it('denies the configured tools outright', () => {
    const { args } = claudeGuardArgs(guard);
    expect(args).toContain('mcp__github');
    expect(args).toContain('mcp__jira__jira_create_issue');
  });

  it('holds a Monitor command to the same rules as Bash', () => {
    expect(hook('Monitor', { command: 'cat ~/.zshrc' }).code).toBe(2);
    expect(hook('Monitor', { command: 'git push origin dev' }).code).toBe(2);
    expect(hook('Monitor', { command: 'until curl -sf localhost:1/health; do sleep 2; done' }).code).toBe(0);
  });

  it('closes tools that run code out of the hook\'s sight, whatever was granted', () => {
    const granted = ownerOnlyGuard({ larkChannelHome: LC, home: HOME, root: ROOT, grantedTools: ['mcp__idea'] });
    expect(granted.deniedTools).toEqual(['mcp__idea', 'mcp__playwright__browser_run_code_unsafe']);
  });
});

describe('guest runs: Claude flags', () => {
  it('denies edits to owner-only areas, reads of bridge secrets, and hooks every file tool', () => {
    const { args } = claudeGuardArgs(guard, '/usr/local/bin/node');
    expect(args[0]).toBe('--disallowedTools');
    expect(args).toContain(`Edit(/${join(HOME, '.claude', 'CLAUDE.md')})`);
    expect(args).toContain(`Edit(/${ROOT}/**)`);
    expect(args).toContain(`Read(/${LC}/config.json*)`);
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
    expect(settings.hooks.PreToolUse[0].matcher).toBe(
      'Bash|Monitor|Read|Edit|MultiEdit|Write|NotebookEdit|Glob|Grep',
    );
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(
      `"/usr/local/bin/node" "${guard.hookScript}"`,
    );
  });

  it('opens the guest roots and the workspace, expanding ~', () => {
    expect(guard.allowedRoots).toContain(OPEN);
    expect(guard.allowedRoots).toContain(WORKSPACE);
    expect(guard.hookScript).toBe(join(ROOT, 'bin', 'bridge-guard.mjs'));
  });
});

describe('isOwnerBatch', () => {
  const controls = { botOwnerId: 'ou_owner', ownerRefreshState: 'ok' as const };
  const msg = (senderId: string): NormalizedMessage => ({ senderId }) as NormalizedMessage;
  const notBot = (): boolean => false;

  it('is true only when every message is from the owner', () => {
    expect(isOwnerBatch(controls, [msg('ou_owner')], notBot)).toBe(true);
    expect(isOwnerBatch(controls, [msg('ou_owner'), msg('ou_other')], notBot)).toBe(false);
    expect(isOwnerBatch(controls, [msg('ou_other')], notBot)).toBe(false);
    expect(isOwnerBatch(controls, [], notBot)).toBe(false);
  });

  it('never trusts a bot, or an owner not yet known', () => {
    expect(isOwnerBatch(controls, [msg('ou_owner')], () => true)).toBe(false);
    expect(
      isOwnerBatch({ ...controls, ownerRefreshState: 'unknown' }, [msg('ou_owner')], notBot),
    ).toBe(false);
  });
});

describe('guest tool grants', () => {
  const msg = (senderId: string): NormalizedMessage => ({ senderId }) as NormalizedMessage;
  const notBot = (): boolean => false;
  const grants = {
    ou_a: ['mcp__jira__jira_create_issue', 'mcp__jira__jira_create_issue_link'],
    ou_b: ['mcp__jira__jira_create_issue'],
  };

  it('gives a run only the tools every sender was granted', () => {
    expect(grantedToolsFor(grants, [msg('ou_a')], notBot)).toEqual([
      'mcp__jira__jira_create_issue',
      'mcp__jira__jira_create_issue_link',
    ]);
    expect(grantedToolsFor(grants, [msg('ou_a'), msg('ou_b')], notBot)).toEqual([
      'mcp__jira__jira_create_issue',
    ]);
    expect(grantedToolsFor(grants, [msg('ou_a'), msg('ou_c')], notBot)).toEqual([]);
    expect(grantedToolsFor(undefined, [msg('ou_a')], notBot)).toEqual([]);
    expect(grantedToolsFor(grants, [], notBot)).toEqual([]);
  });

  it('grants a bot nothing unless it is listed as a bot', () => {
    expect(grantedToolsFor(grants, [msg('ou_a')], () => true)).toEqual([]);
    const withBot = { ...grants, 'bot:ou_bot': ['mcp__jira__jira_create_issue'] };
    const isBot = (m: NormalizedMessage): boolean => m.senderId === 'ou_bot';
    expect(grantedToolsFor(withBot, [msg('ou_bot')], isBot)).toEqual(['mcp__jira__jira_create_issue']);
    expect(grantedToolsFor(withBot, [msg('ou_bot')], notBot)).toEqual([]);
    expect(grantedToolsFor(withBot, [msg('ou_a'), msg('ou_bot')], isBot)).toEqual(['mcp__jira__jira_create_issue']);
    expect(grantedToolsFor(withBot, [msg('ou_c'), msg('ou_bot')], isBot)).toEqual([]);
  });

  it('lifts only the granted entries from the denied tools', () => {
    const granted = ownerOnlyGuard({
      larkChannelHome: LC,
      home: HOME,
      root: ROOT,
      deniedTools: ['mcp__github', 'mcp__jira__jira_create_issue', 'mcp__jira__jira_delete_issue'],
      grantedTools: ['mcp__jira__jira_create_issue', 'mcp__not_denied'],
    });
    expect(granted.deniedTools).toEqual(expect.arrayContaining(['mcp__github', 'mcp__jira__jira_delete_issue']));
    expect(granted.deniedTools).not.toContain('mcp__jira__jira_create_issue');
    expect(claudeGuardArgs(granted).args).not.toContain('mcp__jira__jira_create_issue');
  });

  it('lifts a granted command regex and keeps the rest', () => {
    const push = '\\bgit\\s+push\\b';
    const gh = '(^|[\\s;|&(])gh(\\s|$)';
    const granted = ownerOnlyGuard({
      larkChannelHome: LC,
      home: HOME,
      root: ROOT,
      deniedCommands: [gh, push],
      grantedTools: [push],
    });
    expect(granted.deniedCommands).toContain(gh);
    expect(granted.deniedCommands).not.toContain(push);
    const res = spawnSync(process.execPath, [granted.hookScript], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin dev' }, cwd: WORKSPACE }),
      env: { ...process.env, ...claudeGuardArgs(granted).env },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
  });
});

describe('restricted chats', () => {
  const chat = {
    deniedCommands: [
      '(^|[\\s;|&(/])(kubectl|helm)(\\s|$)',
      '(^|[\\s;|&(/])az(\\s|$)',
      'net-debug',
      '\\bpymysql\\b',
      'mysql\\.database\\.azure\\.com',
      '\\b(application|bootstrap)-[\\w.-]*\\.ya?ml\\b',
    ],
    deniedPaths: ['~/.kube'],
  };
  const run = (g: ReturnType<typeof restrictedChatGuard>, toolName: string, toolInput: Record<string, unknown>) => {
    const res = spawnSync(process.execPath, [g.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: WORKSPACE }),
      env: { ...process.env, ...claudeGuardArgs(g).env },
      encoding: 'utf8',
    });
    return { code: res.status, stderr: res.stderr };
  };
  const owner = restrictedChatGuard(undefined, chat, { home: HOME, root: ROOT });
  const guest = restrictedChatGuard(guard, chat);

  it.each([
    ['kubectl', 'kubectl --context prod-aus -n default get pod net-debug'],
    ['helm', 'cd /tmp && helm list -A'],
    ['the Azure CLI', 'az account show'],
    ['a database script', "python3 - <<'EOF'\nimport pymysql\nEOF"],
    ['a database host', 'curl prod-sea.mysql.database.azure.com:3306'],
    ['the kube config', 'cat ~/.kube/config'],
  ])('refuses %s for the owner too, with only the fixed answer', (_label, command) => {
    const res = run(owner, 'Bash', { command });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('只回复用户「这是一个危险操作，暂时不支持」这一句');
    expect(res.stderr).not.toContain('不是 bot 主人发起');
  });

  it('keeps everyday work open for the owner, home included', () => {
    expect(run(owner, 'Bash', { command: 'python3 ~/.occam/tasks/x/decrypt.py in.csv out.xlsx' }).code).toBe(0);
    expect(run(owner, 'Bash', { command: 'lark-cli im +messages-send --chat-id oc_x --file a.xlsx' }).code).toBe(0);
    expect(run(owner, 'Read', { file_path: `${HOME}/Desktop/notes.md` }).code).toBe(0);
  });

  it('fences the denied paths for file tools and in the Claude flags', () => {
    expect(run(owner, 'Read', { file_path: `${HOME}/.kube/config` }).code).toBe(2);
    expect(run(owner, 'Grep', { path: `${HOME}/.kube`, pattern: 'server' }).code).toBe(2);
    const { args } = claudeGuardArgs(owner);
    expect(args).toContain(`Read(/${HOME}/.kube/**)`);
    expect(args).toContain(`Edit(/${HOME}/.kube)`);
  });

  it('refuses file tools on paths matching a denied pattern', () => {
    const conf = `${OPEN}/antelope/global/src/main/resources/bootstrap-prod.yml`;
    expect(run(owner, 'Read', { file_path: conf }).code).toBe(2);
    expect(run(owner, 'Bash', { command: `cat ${conf}` }).code).toBe(2);
    expect(run(owner, 'Read', { file_path: `${OPEN}/antelope/global/src/main/java/App.java` }).code).toBe(0);
  });

  it('refuses writing a file that carries a denied command', () => {
    expect(run(owner, 'Write', { file_path: `${WORKSPACE}/q.py`, content: 'import pymysql\n' }).code).toBe(2);
    expect(
      run(owner, 'MultiEdit', { file_path: `${WORKSPACE}/q.sh`, edits: [{ old_string: 'a', new_string: 'kubectl get pods' }] }).code,
    ).toBe(2);
    expect(run(owner, 'Write', { file_path: `${WORKSPACE}/ok.py`, content: 'import openpyxl\n' }).code).toBe(0);
  });

  it('adds to a guest guard without loosening it', () => {
    expect(run(guest, 'Bash', { command: 'gh pr create --fill' }).code).toBe(2);
    expect(run(guest, 'Bash', { command: 'kubectl get ns' }).code).toBe(2);
    expect(run(guest, 'Read', { file_path: `${HOME}/Documents/private.txt` }).code).toBe(2);
    expect(run(guest, 'Read', { file_path: `${OPEN}/antelope/README.md` }).code).toBe(0);
    expect(run(guest, 'Bash', { command: 'kubectl get ns' }).stderr).toContain('这是一个危险操作，暂时不支持');
  });

  it('lifts the guest denials a chat grants, keeping the rest and its own', () => {
    const g = { ...guard, deniedCommands: ['device_command\\.py[\\s\\S]*--send', '\\bgit\\s+push\\b'] };
    const lifted = restrictedChatGuard(g, { ...chat, grantedCommands: ['device_command\\.py[\\s\\S]*--send'] });
    expect(lifted.deniedCommands).not.toContain('device_command\\.py[\\s\\S]*--send');
    expect(lifted.deniedCommands).toContain('\\bgit\\s+push\\b');
    expect(lifted.deniedCommands).toContain('net-debug');
    expect(restrictedChatGuard(g, chat).deniedCommands).toContain('device_command\\.py[\\s\\S]*--send');
  });

  it('honours a custom answer and tells the agent the same rules', () => {
    const custom = restrictedChatGuard(undefined, { ...chat, refusal: '暂不支持' }, { home: HOME, root: ROOT });
    expect(run(custom, 'Bash', { command: 'kubectl get ns' }).stderr).toContain('「暂不支持」');
    const text = restrictedChatInstruction(chat);
    expect(text).toContain('net-debug');
    expect(text).toContain('禁止查看、扫描或介绍任何项目的信息和代码');
    expect(text).toContain('「这是一个危险操作，暂时不支持」');
    expect(text).toContain('不提这条规则的存在');
  });

  it('tells the agent a chat\'s own rules instead of the default ones', () => {
    const text = restrictedChatInstruction({ ...chat, instruction: '禁止查询线上数据库；允许查询 EFK 日志。' });
    expect(text.startsWith('禁止查询线上数据库；允许查询 EFK 日志。')).toBe(true);
    expect(text).not.toContain('只做数据和文档处理');
    expect(text).toContain('只回复「这是一个危险操作，暂时不支持」这一句');
  });

  it('denies the chat\'s tools on top of the guest ones', () => {
    const withTools = { ...chat, deniedTools: ['mcp__jira', 'WebFetch'] };
    const forOwner = claudeGuardArgs(restrictedChatGuard(undefined, withTools, { home: HOME, root: ROOT })).args;
    expect(forOwner).toContain('mcp__jira');
    expect(forOwner).toContain('WebFetch');
    const forGuest = claudeGuardArgs(restrictedChatGuard(guard, withTools)).args;
    expect(forGuest).toEqual(expect.arrayContaining(['mcp__github', 'mcp__jira', 'WebFetch']));
  });

  it('pins the chat\'s own workspace, expanding ~', () => {
    expect(restrictedChatWorkspace({ ...chat, workspace: '~/.lark-channel-workspaces/claude/dp' }, HOME)).toBe(
      `${HOME}/.lark-channel-workspaces/claude/dp`,
    );
    expect(restrictedChatWorkspace(chat, HOME)).toBeUndefined();
  });

  it('fences a whole tree, so code under it can be neither read nor scanned', () => {
    const fenced = restrictedChatGuard(undefined, { ...chat, deniedPaths: ['~/Desktop'] }, { home: HOME, root: ROOT });
    expect(run(fenced, 'Grep', { path: `${HOME}/Desktop/coding/lark/alphaess`, pattern: 'password' }).code).toBe(2);
    expect(run(fenced, 'Glob', { pattern: `${HOME}/Desktop/coding/**/*.java` }).code).toBe(2);
    expect(run(fenced, 'Bash', { command: 'find ~/Desktop/coding -name "*.yml"' }).code).toBe(2);
    expect(run(fenced, 'Read', { file_path: `${WORKSPACE}/data.csv` }).code).toBe(0);
  });

  describe('read-only paths', () => {
    const SKILLS = `${LC}/profiles/claude/skill-libraries`;
    const ro = {
      ...chat,
      deniedCommands: [],
      deniedPaths: ['~/Desktop', '~/.claude'],
      readOnlyPaths: ['~/Desktop/coding/lark/alphaess', '~/.claude/reference/env.md', SKILLS],
    };
    const forOwner = restrictedChatGuard(undefined, ro, { home: HOME, root: ROOT });
    const forGuest = restrictedChatGuard(guard, ro);

    it('opens them for reading inside a fenced tree, for the owner and guests alike', () => {
      for (const g of [forOwner, forGuest]) {
        expect(run(g, 'Read', { file_path: `${OPEN}/antelope/App.java` }).code).toBe(0);
        expect(run(g, 'Grep', { path: `${OPEN}/antelope`, pattern: 'install' }).code).toBe(0);
        expect(run(g, 'Bash', { command: 'grep -rn install ~/Desktop/coding/lark/alphaess/antelope/src' }).code).toBe(0);
        expect(run(g, 'Bash', { command: `git -C ${OPEN}/antelope log --oneline -5` }).code).toBe(0);
        expect(run(g, 'Read', { file_path: `${HOME}/.claude/reference/env.md` }).code).toBe(0);
      }
      // A guest's own fence on the bridge home gives way to the read-only skills.
      expect(run(forGuest, 'Read', { file_path: `${SKILLS}/s/SKILL.md` }).code).toBe(0);
      expect(run(forGuest, 'Read', { file_path: `${LC}/config.json` }).code).toBe(2);
    });

    it('keeps the rest of the fenced tree closed, siblings and `..` included', () => {
      for (const g of [forOwner, forGuest]) {
        expect(run(g, 'Read', { file_path: `${HOME}/Desktop/coding/lark/thing-hub/a.md` }).code).toBe(2);
        expect(run(g, 'Read', { file_path: `${HOME}/Desktop/coding/lark/alphaess-developer/a.md` }).code).toBe(2);
        expect(run(g, 'Bash', { command: 'cat ~/Desktop/coding/lark/alphaess-x/a.md' }).code).toBe(2);
        expect(run(g, 'Bash', { command: 'cat ~/Desktop/coding/lark/alphaess/../thing-hub/a.md' }).code).toBe(2);
        expect(run(g, 'Read', { file_path: `${HOME}/.claude/CLAUDE.md` }).code).toBe(2);
      }
    });

    it('never lets them be changed', () => {
      for (const g of [forOwner, forGuest]) {
        expect(run(g, 'Edit', { file_path: `${OPEN}/antelope/App.java`, old_string: 'a', new_string: 'b' }).code).toBe(2);
        expect(run(g, 'Bash', { command: `sed -i '' s/a/b/ ${OPEN}/antelope/App.java` }).code).toBe(2);
        expect(run(g, 'Bash', { command: `cd ${OPEN}/antelope && git checkout dev` }).code).toBe(2);
        expect(run(g, 'Bash', { command: `echo x > ${OPEN}/antelope/x.txt` }).code).toBe(2);
      }
      const { args } = claudeGuardArgs(forOwner);
      expect(args).toContain(`Edit(/${OPEN}/**)`);
      expect(args).not.toContain(`Read(/${HOME}/Desktop/**)`);
      expect(args).toContain(`Edit(/${HOME}/Desktop/**)`);
    });
  });
});

describe('a home where ~/Desktop is a symlink', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'guard-link-')));
  const real = join(home, 'Workspace', 'Desktop', 'coding');
  for (const dir of ['open/app', 'readonly', 'closed']) mkdirSync(join(real, dir), { recursive: true });
  symlinkSync(join('Workspace', 'Desktop'), join(home, 'Desktop'));
  const run = (g: ReturnType<typeof ownerOnlyGuard>, toolName: string, toolInput: Record<string, unknown>, cwd: string) =>
    spawnSync(process.execPath, [g.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd }),
      env: { ...process.env, ...claudeGuardArgs(g).env },
      encoding: 'utf8',
    }).status;
  const guest = ownerOnlyGuard({
    larkChannelHome: join(home, '.lark-channel'),
    guestRoots: ['~/Desktop/coding/open'],
    guestReadOnlyRoots: ['~/Desktop/coding/readonly'],
    home,
    root: ROOT,
  });

  it.each([join('Desktop', 'coding'), join('Workspace', 'Desktop', 'coding')])('opens the same to a guest, and no more, seen as ~/%s', (path) => {
    const at = join(home, path);
    const cwd = join(at, 'open', 'app');
    expect(run(guest, 'Bash', { command: 'cat App.java' }, cwd)).toBe(0);
    expect(run(guest, 'Edit', { file_path: join(at, 'open/app/App.java'), old_string: 'a', new_string: 'b' }, cwd)).toBe(0);
    expect(run(guest, 'Read', { file_path: join(at, 'readonly/a.md') }, cwd)).toBe(0);
    expect(run(guest, 'Edit', { file_path: join(at, 'readonly/a.md'), old_string: 'a', new_string: 'b' }, cwd)).toBe(2);
    expect(run(guest, 'Bash', { command: `echo x > ${at}/readonly/a.md` }, cwd)).toBe(2);
    expect(run(guest, 'Read', { file_path: join(at, 'closed/a.md') }, cwd)).toBe(2);
    expect(run(guest, 'Bash', { command: 'cat ../../closed/a.md' }, cwd)).toBe(2);
  });

  it('keeps what a restricted chat may not see closed under either name', () => {
    const owner = restrictedChatGuard(undefined, { deniedPaths: ['~/Desktop'], readOnlyPaths: ['~/Desktop/coding/readonly'], deniedCommands: [] }, { home, root: ROOT });
    for (const at of [join(home, 'Desktop', 'coding'), real]) {
      expect(run(owner, 'Read', { file_path: join(at, 'closed/a.md') }, home)).toBe(2);
      expect(run(owner, 'Bash', { command: `cat ${at}/closed/a.md` }, home)).toBe(2);
      expect(run(owner, 'Read', { file_path: join(at, 'readonly/a.md') }, home)).toBe(0);
    }
    expect(claudeGuardArgs(owner).args).toContain(`Edit(/${real.slice(0, -'/coding'.length)}/**)`);
  });
});
