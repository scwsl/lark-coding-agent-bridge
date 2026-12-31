import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NormalizedMessage } from '@larksuite/channel';
import type { ProfileAccess, RestrictedChat } from '../config/profile-schema';
import { expandHome } from '../platform/paths';
import { isCreator, type RuntimeControls } from './access';

/** What a restricted chat answers when a step is refused (`access.restrictedChats`). */
export const DEFAULT_RESTRICTED_REFUSAL = '这是一个危险操作，暂时不支持';

/** One fenced path for `bin/bridge-guard.mjs` (same shape it reads). */
export interface GuardRule {
  path: string;
  /** `any`: no shell command may name it; `write`: only writing into it is refused. */
  bash: 'any' | 'write';
  /** Regexes for sub-paths that stay usable, anchored where the path is named. */
  allow?: string[];
}

/**
 * Limits for a run someone other than the bot owner started: they may use the
 * bot, but not change the bridge or the agent itself. Edits to the fenced
 * paths are denied outright (Claude `Edit(...)` deny rules hold even under
 * bypassPermissions), shell commands go through the guard hook, and the
 * bridge's secrets and logs are unreadable.
 */
export interface RunGuard {
  home: string;
  rules: GuardRule[];
  /**
   * Inside `home`, the only places the run may read or write: the projects
   * the owner opened to others (`access.guestRoots`), the run's workspace,
   * and what the agent itself needs (skills, tools, attachments).
   */
  allowedRoots: string[];
  /** Regexes for further allowed paths (anchored), e.g. attachment dirs. */
  allowPatterns: string[];
  /** Absolute path globs the run may not read. */
  readDeny: string[];
  /** Extra Claude permission rules to deny (`access.guestDeniedTools`). */
  deniedTools: string[];
  /** Regexes for refused shell commands (`access.guestDeniedCommands`). */
  deniedCommands: string[];
  /** Regexes refused in what a file tool writes (a restricted chat's commands). */
  deniedContent?: string[];
  /**
   * Set in a restricted chat: a refused step is answered with this sentence
   * alone, and the reason and the rules stay unsaid.
   */
  refusal?: string;
  /** The PreToolUse hook script that applies the guard to tool calls. */
  hookScript: string;
  /**
   * The places opened to the run, named in a refusal so a guessed path can be
   * redone in the right place. Only shapes the message; the fences are above.
   */
  openDirs?: OpenDir[];
  /** Regex (anchored) for the knowledge notes tree, read by sub-path only. */
  notesPattern?: string;
  /** Scripts that refuse anything but reads: the hook takes their SQL as data. */
  queryTools?: QueryTool[];
}

/** A read-only query script; `kind` says which of its arguments are SQL. */
export interface QueryTool {
  path: string;
  kind: 'prodq' | 'yq';
}

/**
 * Commands that print the owner's tokens or passwords. The files they live in
 * are fenced already; these get at them without naming a file. Skill scripts
 * that read the keychain themselves are not affected: only the command line and
 * scripts the run could have written are judged.
 */
const CREDENTIAL_COMMANDS: readonly string[] = [
  // The macOS keychain, by any caller: a shell, or `['security', 'find-…']`.
  String.raw`\bfind-(?:generic|internet)-password\b|\bdump-keychain\b|\bsecurity\s+(?:-\w+\s+)*(?:export\b|-i\b)`,
  // Git's stored logins.
  String.raw`\bgit\b[^\n;|&]*\scredential(?:-[\w-]+)?\s+(?:fill|get)\b|\bgit-credential-[\w-]+\s+get\b`,
  // Logins kept in a git or npm config: named, or by a pattern that may match them.
  String.raw`\bgit\s+(?:-\S+\s+(?:[^\s-]\S*\s+)?)*config\s[^\n;|&]*(?:--get-regexp\s+(?!['"]?\^?(?:remote|branch|user|submodule|alias)\b)|[eE]xtra[hH]eader|[tT]oken|[pP]assw|[iI]nstead[oO]f)`,
  String.raw`\b(?:npm|pnpm|yarn)\b[^\n;|&]*\s(?:config|c|get)\s[^\n;|&]*(?:_auth|[tT]oken|_password)|\bpnpm\s+(?:config|c)\s+(?:list|ls)\b`,
  // Other keychain front ends.
  String.raw`\bdocker-credential-[\w-]+\s+(?:get|list)\b|\bkeyring\b[^\n;|&]{0,80}\bget(?:_password|_credential|\s)`,
  // A new long-lived Claude login, printed.
  String.raw`\bclaude\s+setup-token\b`,
  // Azure: the login's own token, vault secrets, and the keys of a resource.
  // Listing resources, and the names of a vault's secrets, stays open.
  String.raw`\bget-access-token\b|\blist-publishing-(?:credentials|profiles)\b|\bget-shared-keys\b|\b(?:list|show)-connection-strings?\b|\bgenerate-sas\b`,
  // Signs the machine's account in or out.
  String.raw`(?:^|[\s;|&(/])az\s+(?:login|logout)\b`,
  String.raw`\baz\b[^\n;|&]*\bsecret['"\s,]+(?:show|download|backup)\b`,
  String.raw`\baz\b[^\n;|&]*\b(?:keys['"\s,]+(?:list|show)|list-keys|credentials?['"\s,]+show|appsettings['"\s,]+list|connection-string['"\s,]+(?:list|show))\b`,
  String.raw`\baz\b[^\n;|&]*\brest\b[^\n;|&]*(?:[kK]eys|[cC]redentials?|[sS]ecrets?|[cC]onnection[sS]trings?|[sS]as)\b`,
  // What is in a Kubernetes secret; its name, type and age stay open.
  String.raw`\bkubectl\b(?=[^\n;|&]*\sget\s)(?=[^\n;|&]*[\s,/]secrets?(?:[\s,/.]|$))[^\n;|&]*\s(?:-o\s*|--output[=\s]\s*|--template)(?!\s*=?(?:name|wide)\b)`,
  // Prints the request headers, the login among them.
  String.raw`\bjira\s[^\n;|&]*--debug\b`,
  // Prints how each tool server is started, tokens in its arguments included.
  String.raw`\bclaude\s+mcp\s+(?:get|list)\b`,
  // An interactive shell loads ~/.zshrc, which exports tokens.
  String.raw`\b(?:zsh|bash)\s+(?:--?[\w-]+\s+)*(?:-[a-z]*i[a-z]*|-o\s+interactive)(?=\s|$)`,
  // A login on this very machine: whatever it runs is past every check here.
  String.raw`\bssh\s+(?:-\S+\s+(?:[^\s-]\S*\s+)?)*(?:[^\s@]+@)?(?:localhost|127\.[\d.]+|\[?::1\]?)(?=[\s'"]|$)`,
  // The environment of other processes: `ps eww`, `ps auxe`, `ps -E`. Plain
  // `ps -e` lists every process and `ps -o etime` a column; both stay open.
  // The name after `-U` / `-p` is that option's value, not flags.
  String.raw`(?:^|[\s;|&(\x60/])ps\s+(?:-\w*[UuGgptoO]\s+[^\s;|&]+\s+|-\S+\s+)*(?<!\s-\w*[UuGgptoO]\s+)(?:-[A-Za-z]*E[A-Za-z]*|[AaCcEefhjLlMmOoprSTtUuvwXx]*[eE][AaCcEefhjLlMmOoprSTtUuvwXx]*)(?=$|[\s;|&)\x60'"])`,
];

/**
 * Tools that run code or open files outside the guard hook's sight: the owner's
 * IDE (a terminal, run configurations, saved database logins) and Playwright's
 * code runner. Closed to every guest run.
 */
const UNGUARDED_EXEC_TOOLS: readonly string[] = ['mcp__idea', 'mcp__playwright__browser_run_code_unsafe'];

/**
 * The query scripts of the synced skill libraries, each only when it checks
 * its statements with the shared read-only check: an older copy, whose own
 * check could be talked round, stays under the shell rules.
 */
function queryTools(lc: string): QueryTool[] {
  const libraries = profileDirs(lc).flatMap((dir) => listDirs(join(dir, 'skill-libraries')));
  return libraries.flatMap((library) => {
    const skills = join(library, 'skills');
    if (!existsSync(join(skills, 'occam-common', 'sql_readonly.py'))) return [];
    return QUERY_SCRIPTS.filter((s) => {
      try {
        return readFileSync(join(skills, s.checkedBy), 'utf8').includes('from sql_readonly import readonly_statements');
      } catch {
        return false;
      }
    }).map((s): QueryTool => ({ path: join(skills, s.path), kind: s.kind }));
  });
}

const QUERY_SCRIPTS = [
  {
    path: 'antelope-prod-readonly-query/scripts/prodq.sh',
    checkedBy: 'antelope-prod-readonly-query/scripts/prodq.py',
    kind: 'prodq',
  },
  { path: 'antelope-yearning-query/scripts/yq.py', checkedBy: 'antelope-yearning-query/scripts/yq.py', kind: 'yq' },
] as const;

/** One place opened to a guest run, as told to the agent. */
export interface OpenDir {
  path: string;
  readOnly: boolean;
}

/** After a path: the next character does not continue its name. */
const NAME_END = `(?![^/\\s'"\`;|&()<>])`;

const PACKAGE_NAME = 'lark-channel-bridge';

/** Root of the running bridge's own package — its source tree in a checkout. */
export function bridgeRoot(start: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = start;
  for (;;) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        if ((JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name === PACKAGE_NAME) {
          return dir;
        }
      } catch {
        /* keep walking */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A path, and the one it leads to when there is a symlink on the way (a
 * `~/Desktop` that lives elsewhere): the working directory a run is told is
 * the latter, so the hook gets to see both.
 */
function spellings(path: string): string[] {
  try {
    const real = realpathSync(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

/**
 * Opens the read-only paths lying inside a fenced (`bash: 'any'`) tree: the
 * hook lets them be named. Their own `write` rules still refuse changes.
 */
function carveReadOnly(rule: GuardRule, readOnly: readonly string[]): GuardRule {
  if (rule.bash !== 'any') return rule;
  const inside = (p: string): boolean => p === rule.path || p.startsWith(`${rule.path}/`);
  const open = readOnly.filter(inside).map((p) => `${escapeRe(p)}${NAME_END}`);
  return open.length > 0 ? { ...rule, allow: [...(rule.allow ?? []), ...open] } : rule;
}

export function ownerOnlyGuard(opts: {
  larkChannelHome: string;
  /** Projects the owner opened to others (`access.guestRoots`). */
  guestRoots?: readonly string[];
  /** Projects others may read but not change (`access.guestReadOnlyRoots`). */
  guestReadOnlyRoots?: readonly string[];
  deniedTools?: readonly string[];
  /**
   * Entries of `deniedTools` or `deniedCommands` (the exact regex string) this
   * run gets back (`access.guestToolGrants`).
   */
  grantedTools?: readonly string[];
  deniedCommands?: readonly string[];
  /** The run's working directory. */
  workspace?: string;
  /** The chat the run serves: its own knowledge notes stay readable. */
  chatId?: string;
  home?: string;
  root?: string;
}): RunGuard {
  const home = opts.home ?? homedir();
  const root = opts.root ?? bridgeRoot();
  const lc = opts.larkChannelHome;
  const claude = join(home, '.claude');
  const expand = (p: string): string => expandHome(p, home);
  const readOnlyRoots = (opts.guestReadOnlyRoots ?? []).map(expand);
  const media = `${escapeRe(lc)}/profiles/[^/]+/media/`;
  const notesRoot = `${escapeRe(lc)}/profiles/[^/]+/knowledge/notes`;
  // The knowledge notes the bridge points every chat at: the shared layers and
  // this chat's own (topics included). The owner's layer and other chats' stay closed.
  const notes = `${notesRoot}/(?:global|global-external|external${
    opts.chatId ? `|${escapeRe(opts.chatId)}(?:_[^/\\s'"\`;|&()<>]+)?` : ''
  })${NAME_END}`;
  const guestRoots = (opts.guestRoots ?? []).map(expand);
  const readOnly = readOnlyRoots.flatMap(spellings);
  return {
    home,
    allowedRoots: [
      ...guestRoots.flatMap(spellings),
      // Readable like an opened project; the `write` rules below fence edits.
      ...readOnly,
      ...(opts.workspace ? spellings(opts.workspace) : []),
      // What the agent needs to do its job for anyone: skills (read and run,
      // never write — the rules below still apply) and command-line tools.
      join(claude, 'skills'),
      join(home, '.agents', 'skills'),
      ...skillTargets(join(claude, 'skills')),
      join(home, '.local', 'bin'),
    ],
    allowPatterns: [media, notes],
    rules: [
      // A read-only root inside these trees (say one skill of a synced skill
      // library) stays readable and runnable.
      carveReadOnly({ path: root, bash: 'any' }, readOnly),
      // Attachments the user sent land under media/ and must stay readable.
      carveReadOnly({ path: lc, bash: 'any', allow: [media, notes] }, readOnly),
      ...['CLAUDE.md', 'settings.json', 'settings.local.json', 'skills', 'agents', 'scripts', 'projects'].map(
        (name): GuardRule => ({ path: join(claude, name), bash: 'write' }),
      ),
      { path: join(home, '.local', 'bin'), bash: 'write' },
      { path: join(home, 'Library', 'LaunchAgents'), bash: 'write' },
      ...readOnly.map((path): GuardRule => ({ path, bash: 'write' })),
      // Readable through the allow above, never writable.
      ...profileDirs(lc).map((dir): GuardRule => ({ path: join(dir, 'knowledge'), bash: 'write' })),
    ],
    readDeny: [
      join(lc, 'config.json*'),
      join(lc, 'profiles', '*', 'secrets.enc'),
      join(lc, 'profiles', '*', 'lark-cli', '**'),
      join(lc, 'profiles', '*', 'logs', '**'),
    ],
    deniedTools: [
      ...UNGUARDED_EXEC_TOOLS,
      ...(opts.deniedTools ?? []).filter((t) => !(opts.grantedTools ?? []).includes(t)),
    ],
    deniedCommands: [
      ...CREDENTIAL_COMMANDS,
      ...(opts.deniedCommands ?? []).filter((re) => !(opts.grantedTools ?? []).includes(re)),
    ],
    hookScript: join(root, 'bin', 'bridge-guard.mjs'),
    openDirs: [
      ...guestRoots.map((path) => ({ path, readOnly: false })),
      ...readOnlyRoots.map((path) => ({ path, readOnly: true })),
      ...(opts.workspace ? [{ path: opts.workspace, readOnly: false }] : []),
    ],
    notesPattern: `${notesRoot}${NAME_END}`,
    queryTools: queryTools(lc),
  };
}

/**
 * The guard for a run someone other than the owner started, from the
 * profile's `access` settings. Every entry point that runs the agent for
 * another person (IM messages, doc comments) builds it here, so none of them
 * can forget a setting.
 */
export function guestRunGuard(
  access: Pick<ProfileAccess, 'guestRoots' | 'guestReadOnlyRoots' | 'guestDeniedTools' | 'guestDeniedCommands'>,
  opts: {
    larkChannelHome: string;
    grantedTools?: readonly string[];
    workspace?: string;
    chatId?: string;
  },
): RunGuard {
  return ownerOnlyGuard({
    larkChannelHome: opts.larkChannelHome,
    guestRoots: access.guestRoots ?? [],
    guestReadOnlyRoots: access.guestReadOnlyRoots ?? [],
    deniedTools: access.guestDeniedTools ?? [],
    grantedTools: opts.grantedTools ?? [],
    deniedCommands: access.guestDeniedCommands ?? [],
    ...(opts.workspace ? { workspace: opts.workspace } : {}),
    ...(opts.chatId ? { chatId: opts.chatId } : {}),
  });
}

/**
 * Adds a restricted chat's limits (`access.restrictedChats`) to a run's guard.
 * They hold for everyone there, the owner included: with no guest guard the
 * run keeps its whole home and only the chat's own limits apply.
 */
export function restrictedChatGuard(
  guard: RunGuard | undefined,
  chat: RestrictedChat,
  opts: { home?: string; root?: string } = {},
): RunGuard {
  const home = guard?.home ?? opts.home ?? homedir();
  const expand = (p: string): string => expandHome(p, home);
  const base: RunGuard = guard ?? {
    home,
    rules: [],
    allowedRoots: [home],
    allowPatterns: [],
    readDeny: [],
    deniedTools: [],
    deniedCommands: [],
    hookScript: join(opts.root ?? bridgeRoot(), 'bin', 'bridge-guard.mjs'),
  };
  const paths = (chat.deniedPaths ?? []).map(expand).flatMap(spellings);
  const readOnlyPaths = (chat.readOnlyPaths ?? []).map(expand);
  const readOnly = readOnlyPaths.flatMap(spellings);
  const inside = (p: string, root: string): boolean => p === root || p.startsWith(`${root}/`);
  // A read-only path stays readable inside a fenced tree: the hook lets it be
  // named, and Claude's own Read deny is dropped for the trees holding one.
  const carve = (rule: GuardRule): GuardRule => carveReadOnly(rule, readOnly);
  const holdsReadOnly = (p: string): boolean => readOnly.some((r) => inside(r, p));
  const readOnlyHere = (p: string): boolean => readOnly.some((r) => inside(p, r));
  const fencedHere = (p: string): boolean => paths.some((d) => inside(p, d)) && !readOnlyHere(p);
  const baseOpen = (base.openDirs ?? []).filter((d) => !fencedHere(d.path));
  return {
    ...base,
    rules: [
      ...base.rules.map(carve),
      ...paths.map((path): GuardRule => carve({ path, bash: 'any' })),
      ...readOnly.map((path): GuardRule => ({ path, bash: 'write' })),
    ],
    allowedRoots: [...base.allowedRoots, ...readOnly],
    readDeny: [...base.readDeny, ...paths.filter((p) => !holdsReadOnly(p)).flatMap((p) => [p, join(p, '**')])],
    deniedTools: [
      ...base.deniedTools.filter((t) => !(chat.grantedTools ?? []).includes(t)),
      ...(chat.deniedTools ?? []),
    ],
    deniedCommands: [
      ...base.deniedCommands.filter((re) => !(chat.grantedCommands ?? []).includes(re)),
      ...chat.deniedCommands,
    ],
    deniedContent: [...(base.deniedContent ?? []), ...chat.deniedCommands],
    refusal: chat.refusal ?? DEFAULT_RESTRICTED_REFUSAL,
    ...(guard
      ? {
          openDirs: [
            ...baseOpen.map((d) => (readOnlyHere(d.path) ? { ...d, readOnly: true } : d)),
            ...readOnlyPaths.filter((p) => !baseOpen.some((d) => d.path === p)).map((path) => ({ path, readOnly: true })),
          ],
        }
      : {}),
  };
}

/**
 * What a guest run is told about where it may look; the guard enforces the
 * same. Without it agents guess at paths and walk into refusals.
 */
export function guestAccessInstruction(guard: RunGuard): string | undefined {
  const dirs = guard.openDirs ?? [];
  if (dirs.length === 0) return undefined;
  const home = guard.home;
  const show = (p: string): string => (p.startsWith(`${home}/`) ? `~/${p.slice(home.length + 1)}` : p);
  const rw = dirs.filter((d) => !d.readOnly).map((d) => show(d.path));
  const ro = dirs.filter((d) => d.readOnly).map((d) => show(d.path));
  return [
    '本轮不是 bot 主人发起的。主人主目录下能访问的只有下面这些位置，找代码和文件先在这里找，不要去列主目录或别的目录猜位置：',
    ...(rw.length > 0 ? [`- 可读写：${rw.join('、')}`] : []),
    ...(ro.length > 0 ? [`- 只读（可以读、搜索、用 git 看历史，可以 git fetch / pull（建议 --ff-only）/ clone 拉最新代码，但技能目录、~/.claude、~/.local/bin 这类主目录下的隐藏目录里不能 clone / pull；不能改文件、切分支、提交或 push）：${ro.join('、')}`] : []),
    '- 另外还有技能目录、本次的附件，以及本会话自己保存的工具输出。',
    '知识笔记用 `<notesDir>/<笔记名>.md` 的完整路径读；按关键词找写成 ' +
      '`grep -ril <关键词> <notesDir>/global <notesDir>/global-external <notesDir>/external`。' +
      '不要 cd 进 notesDir 根目录，也不要对它整体搜索：global-owner/ 和其他会话的笔记不对外。',
  ].join('\n');
}

/**
 * The limits for a private-chat run the owner did not start, when private
 * chats are open to everyone (`access.publicDm.enabled`). Undefined when that
 * is off, or when every sender of the batch is exempt. A pinned workspace gets
 * one sub-directory per chat, so one person's exports never meet another's.
 */
export function publicDmLimits(
  access: ProfileAccess,
  batch: readonly NormalizedMessage[],
  chatId: string,
): RestrictedChat | undefined {
  const dm = access.publicDm;
  if (!dm?.enabled) return undefined;
  const exempt = dm.exemptUsers ?? [];
  if (batch.length > 0 && batch.every((m) => exempt.includes(m.senderId))) return undefined;
  const { enabled: _enabled, exemptUsers: _exempt, ...chat } = dm;
  return chat.workspace ? { ...chat, workspace: join(chat.workspace, chatId) } : chat;
}

/** The working directory a restricted chat pins, `~` expanded. */
export function restrictedChatWorkspace(chat: RestrictedChat, home: string = homedir()): string | undefined {
  const p = chat.workspace;
  if (!p) return undefined;
  return expandHome(p, home);
}

/** What the agent is told in a restricted chat; the guard enforces the same. */
export function restrictedChatInstruction(chat: RestrictedChat): string {
  const refusal = chat.refusal ?? DEFAULT_RESTRICTED_REFUSAL;
  if (chat.instruction) {
    return (
      `${chat.instruction}` +
      `遇到这类请求，或者某一步被拦截时，只回复「${refusal}」这一句：不解释原因，不提这条规则的存在，也不要换个写法再试。`
    );
  }
  return (
    '本会话是受限会话，对会话里的所有人都生效，能做的事要尽量少。' +
    '只做数据和文档处理：处理本会话里发来的文件和数据（表格、CSV、文档的整理、转换、解码），生成的文件发回本会话。' +
    '禁止使用 net-debug、kubectl、helm、az，禁止查看或改动 AKS、Helm、Azure 的配置和数据；' +
    '禁止查看或改动各环境（生产、staging）的配置和数据，包括日志（EFK）、数据库（MySQL、TDengine）、Nacos、Redis、Kafka 和各类主机、账号、凭据；' +
    '禁止查看、扫描或介绍任何项目的信息和代码，包括本机代码仓库、技能和工具的实现、bot 与 bridge 自身；' +
    '禁止用主人的飞书身份读写邮件、日历、任务、文档或其他会话，禁止访问外网和安装软件。' +
    '也不要凭已知的上下文说出上面这些内容。' +
    `遇到这类请求，或者某一步被拦截时，只回复「${refusal}」这一句：不解释原因，不提这条规则的存在，也不要换个写法再试。`
  );
}

/** Each profile directory of the bridge home. */
function profileDirs(lc: string): string[] {
  return listDirs(join(lc, 'profiles'));
}

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** Where symlinked skills really live, so running their scripts stays possible. */
function skillTargets(skillsDir: string): string[] {
  const roots = new Set<string>();
  let names: string[] = [];
  try {
    names = readdirSync(skillsDir);
  } catch {
    return [];
  }
  for (const name of names) {
    try {
      const real = realpathSync(join(skillsDir, name));
      if (real !== join(skillsDir, name)) roots.add(real);
    } catch {
      /* dangling link */
    }
  }
  return [...roots];
}

/** Claude CLI flags that enforce `guard`, plus the env its hook reads. */
export function claudeGuardArgs(
  guard: RunGuard,
  nodeBinary: string = process.execPath,
): { args: string[]; env: Record<string, string> } {
  // `//abs/path` is Claude's absolute-path syntax; one Edit rule covers every
  // file-editing tool.
  const deny = [
    ...guard.rules.flatMap((r) => [`Edit(/${r.path})`, `Edit(/${r.path}/**)`]),
    ...guard.readDeny.map((p) => `Read(/${p})`),
    ...guard.deniedTools,
  ];
  const settings = {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash|Monitor|Read|Edit|MultiEdit|Write|NotebookEdit|Glob|Grep',
          hooks: [{ type: 'command', command: `"${nodeBinary}" "${guard.hookScript}"` }],
        },
      ],
    },
  };
  return {
    args: ['--disallowedTools', ...deny, '--settings', JSON.stringify(settings)],
    env: {
      LARK_CHANNEL_GUARD: JSON.stringify({
        home: guard.home,
        rules: guard.rules,
        allowedRoots: guard.allowedRoots,
        allowPatterns: guard.allowPatterns,
        deniedCommands: guard.deniedCommands,
        ...(guard.deniedContent?.length ? { deniedContent: guard.deniedContent } : {}),
        ...(guard.refusal ? { refusal: guard.refusal } : {}),
        ...(guard.openDirs?.length ? { openDirs: guard.openDirs } : {}),
        ...(guard.notesPattern ? { notesPattern: guard.notesPattern } : {}),
        ...(guard.queryTools?.length ? { queryTools: guard.queryTools } : {}),
      }),
    },
  };
}

/**
 * Tools and commands lifted for a guest run (`access.guestToolGrants`): only
 * those every sender in the batch was granted. A bot gets nothing unless the
 * owner listed it as a bot, under `bot:<open_id>`.
 */
export function grantedToolsFor(
  grants: Readonly<Record<string, readonly string[]>> | undefined,
  batch: readonly NormalizedMessage[],
  isBot: (msg: NormalizedMessage) => boolean,
): string[] {
  if (!grants || batch.length === 0) return [];
  const [first, ...rest] = batch.map((m) => grants[isBot(m) ? `bot:${m.senderId}` : m.senderId] ?? []);
  return [...new Set(first)].filter((tool) => rest.every((tools) => tools.includes(tool)));
}

/** Every message of the batch came from the bot owner themselves (not a bot). */
export function isOwnerBatch(
  controls: RuntimeControls,
  batch: readonly NormalizedMessage[],
  isBot: (msg: NormalizedMessage) => boolean,
): boolean {
  return batch.length > 0 && batch.every((m) => isCreator(controls, m.senderId) && !isBot(m));
}
