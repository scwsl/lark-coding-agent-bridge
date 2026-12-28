#!/usr/bin/env node
// Claude Code PreToolUse hook that lark-channel-bridge installs on runs started
// by someone other than the bot owner. Two fences:
//
// 1. Owner-only areas (`rules`): the bridge CLI and launchd, the bridge's
//    source and private data, and writes into the agent's own instructions,
//    memory and skills.
// 2. File scope: inside the owner's home, only `allowedRoots` (the projects
//    opened to others, the run's workspace, skills, attachments) may be read
//    or written. Everything else under home is the owner's alone; paths
//    outside home (system dirs, /tmp) are not fenced. Read-only projects
//    (`access.guestReadOnlyRoots`) are allowed roots that also carry a
//    `write` rule: readable, but nothing may write into them.
//
// Config arrives in LARK_CHANNEL_GUARD as JSON:
//   { "home": "/Users/x",
//     "rules": [{ "path": "/abs", "bash": "any" | "write", "allow": ["regex"] }],
//     "allowedRoots": ["/abs", …], "allowPatterns": ["regex", …],
//     "deniedCommands": ["regex", …] }
// `deniedCommands` are owner-only commands of this deployment (GitHub CLI,
// Jira writes, device control …), from `access.guestDeniedCommands`.
//
// A restricted chat (`access.restrictedChats`) adds its own commands and
// paths for every run there, the owner's included, plus two keys:
//   "deniedContent": ["regex", …]  — also refused in what file tools write
//                                     and in the paths they touch
//   "refusal": "…"                  — the only answer to give when refused
//
// Two keys only shape the message of a refusal, so the agent can redo a read
// the right way instead of giving up:
//   "openDirs": [{ "path": "/abs", "readOnly": true }, …] — the places a
//                guessed path outside them is pointed back to
//   "notesPattern": "regex" — the knowledge notes tree, read by sub-path only
//
// "queryTools": [{ "path": "/abs/prodq.sh", "kind": "prodq" | "yq" }, …] are
// scripts that refuse any statement but a read. Their SQL is data here
// (guard-query-tools.mjs); everything around it is checked as usual.
//
// The run's own saved tool output (`~/.claude/projects/<p>/<session>/tool-results`,
// named by the hook's `session_id` and `transcript_path`) is always readable.
//
// Exit 2 with a reason on stderr blocks the call; Claude shows the reason to
// the model. String matching, not a sandbox: it stops the plain ways of doing
// it, and the agent is told the same rules in its system prompt.

import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { quietQueries } from './guard-query-tools.mjs';

const CONTROL = /\blark-channel-bridge\b|\blaunchctl\b|bridge-restart-when-idle|bridge_watchdog/;
// Wrappers and `VAR=value` prefixes (quoted values included) in front of the
// command: `env GIT_SSH_COMMAND='touch x' git pull` still runs git.
const PREFIX = String.raw`(?:(?:sudo|env|command|nice|nohup|exec|time)\s+(?:-\S+\s+)*|\w+=(?:'[^']*'|"[^"]*"|[^\s'"])*\s+)*`;
const WRITE_VERB = new RegExp(
  `^${PREFIX}(?:cp|mv|rm|rmdir|ln|chmod|chown|touch|mkdir|install|truncate|rsync|unlink|tee|patch|git|dd)\\b`,
);
// Git subcommands that only read the repository, so read-only projects
// (`access.guestReadOnlyRoots`) can still be browsed with git.
const GIT_PREFIX = new RegExp(
  `^${PREFIX}git\\s+(?:(?:-C|-c)\\s+\\S+\\s+|--no-pager\\s+|--(?:git-dir|work-tree)=\\S+\\s+)*`,
);
// `git -c <key>=…` keys that only change how output looks; any other key may
// run a command (core.pager, diff.external, core.sshCommand, core.fsmonitor …).
const SAFE_GIT_CONFIG = /^(?:color\.[\w.-]+|core\.quotepath|safe\.directory|i18n\.[\w.-]+|log\.[\w.-]+|column\.ui|diff\.renames|diff\.noprefix|advice\.[\w.-]+)=/i;
// Environment that makes git run a command or read other config.
const GIT_RUNS_ENV = /(?:^|\s)(?:GIT_(?:SSH|SSH_COMMAND|PROXY_COMMAND|EXTERNAL_DIFF|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG|ASKPASS|EDITOR|PAGER|SEQUENCE_EDITOR|EXEC_PATH|TEMPLATE_DIR|DIR|WORK_TREE)|SSH_ASKPASS|PAGER|EDITOR|VISUAL)=/;
const GIT_READ = new RegExp(
  `${GIT_PREFIX.source}(?:log|show|diff|grep|blame|ls-files|ls-tree|cat-file|rev-parse|rev-list|describe|shortlog|merge-base|name-rev|status|count-objects|for-each-ref|show-ref|ls-remote|check-ignore|whatchanged|cherry|version)(?![\\w-])`,
);
// Subcommands that also have writing forms: only their listing forms read.
const GIT_CALL = new RegExp(`${GIT_PREFIX.source}([\\w-]+)(.*)$`);
const IN_PLACE = /\bsed\s+(?:-[a-zA-Z]*i|--in-place)|\bperl\s+-[a-zA-Z]*i/;
const RELATIVE_REDIRECT = /(?:^|[^<>&\d])>{1,2}\s*(?!\/|&|\$|~)\S/;
const BARE_CD = /(?:^|[;&|]\s*)cd\s*(?:$|[;&|])/;
const FILE_TOOLS = {
  Read: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  Write: ['file_path'],
  NotebookEdit: ['notebook_path'],
  Glob: ['path', 'pattern'],
  Grep: ['path', 'glob'],
};
const WRITING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalize(command, home) {
  return command
    .replace(/\$\{HOME\}|\$HOME\b/g, home)
    .replace(/(^|[\s'"=:(])~(?=\/|$|\s)/g, `$1${home}`);
}

function within(path, root) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Is `path` (absolute, resolved) open to a run the owner didn't start? */
function inScope(path, cfg) {
  const home = cfg.home;
  // Outside home: system dirs, /tmp, mounted volumes — not the owner's files.
  // Home itself and its ancestors ("/", "/Users") would expose all of it.
  if (!within(path, home) && !within(home, path)) return true;
  if ((cfg.allowedRoots ?? []).some((root) => within(path, root))) return true;
  return (cfg.allowPatterns ?? []).some((re) => new RegExp(`^${re}`).test(path));
}

// Commands that walk or read whatever path they are given: a bare `/` after
// one of these really means the whole disk (`find / -name`, `grep -r x /`).
const PATH_WALKER =
  /^(?:find|ls|du|tree|cd|pushd|cat|less|more|head|tail|grep|egrep|fgrep|rg|ag|ack|fd|locate|mdfind|tar|zip|rsync|scp|cp|mv|rm|chmod|chown|stat|file|open|xargs|wc|strings|sort|diff)$/;

// A character that can continue a path name: `/a/b` is not `/a/b-c`.
const PATH_CHAR = /[^\s'"`;|&()<>]/;
const APART = /[\s;|&()]/;
// String functions of the usual script languages and jq, called on text.
const STRING_OP =
  /\b(?:r?split|splits|join|replace(?:All)?|[lr]?strip|trim|starts?[wW]ith|ends?[wW]ith|includes|(?:last)?[iI]ndexOf|r?partition|count|r?find|r?index|remove(?:prefix|suffix)|[lr]trimstr|g?sub|test|match)\s*\(\s*$/;

/**
 * A run of slashes is the root directory only when it stands as a word of its
 * own (bare, or quoted as a whole: `ls "/"`) after a command that takes paths.
 * Glued to other text it is code or a regex — `split("/")`, awk's
 * `/a/,/<\/b>/`, sed's `s/a/b/` — and standing alone without such a command it
 * is prose or an operator ("SEA / EUR", jq's `a // b`).
 */
function isRootWord(cmd, start, end) {
  let s = start;
  let e = end;
  const quote = cmd[s - 1];
  const quoted = (quote === "'" || quote === '"') && cmd[e] === quote;
  if (quoted) {
    s--;
    e++;
    // A quoted "/" in code: text handled by a string function is no place
    // (`.split("/")`, `"/".join`); anywhere else it is an argument that may
    // well be the root (`os.walk('/')`).
    const before = cmd.slice(0, s);
    if (STRING_OP.test(before) || cmd[e] === '.') return false;
    if (/[(,=[{:]\s*$/.test(before)) return true;
  }
  const apart = (c) => c === undefined || (quoted ? /[\s;|&]/ : APART).test(c);
  if (!apart(cmd[s - 1]) || !apart(cmd[e])) return false;
  const segment = cmd.slice(0, s).split(/&&|\|\||;|\||\n/).pop() ?? '';
  return segment
    .split(/\s+/)
    .map((w) => w.replace(/^[\s'"`({[$]+/, '').split('/').pop() ?? '')
    .some((w) => PATH_WALKER.test(w));
}

/** Path-like words of a shell command, resolved against `cwd`. */
function commandPaths(cmd, cwd) {
  const out = [];
  for (const m of cmd.matchAll(/[^\s;|&<>()'"`=,]+/g)) {
    const token = m[0].replace(/^[{[]+|[}\],:]+$/g, '');
    if (!token || /^[a-z][a-z0-9+.-]*:\/\//i.test(token)) continue;
    if (!(token.startsWith('/') || token.startsWith('.') || token.includes('/'))) continue;
    if (token.startsWith('-')) continue;
    if (/^\/+$/.test(m[0]) && !isRootWord(cmd, m.index, m.index + m[0].length)) continue;
    out.push(isAbsolute(token) ? resolve(token) : resolve(cwd, token));
  }
  return out;
}

/**
 * Where `segment` names `rule.path` outside its allowed sub-paths: the text
 * from that mention on, or null. A longer name that only starts the same
 * (`~/.lark-channel-workspaces` for `~/.lark-channel`) is another place.
 */
function mentioned(segment, rule) {
  for (let from = 0; ; ) {
    const at = segment.indexOf(rule.path, from);
    if (at === -1) return null;
    from = at + rule.path.length;
    const next = segment[from];
    if (next !== undefined && next !== '/' && PATH_CHAR.test(next)) continue;
    const rest = segment.slice(at);
    if (!(rule.allow ?? []).some((re) => new RegExp(`^${re}`).test(rest))) return rest;
  }
}

const BRANCH_WRITE_LONG = new Set([
  '--delete', '--move', '--copy', '--force', '--set-upstream-to', '--unset-upstream',
  '--edit-description', '--track', '--no-track', '--create-reflog', '--recurse-submodules',
]);
const TAG_WRITE_LONG = new Set([
  '--annotate', '--sign', '--local-user', '--force', '--delete', '--message', '--file', '--edit', '--create-reflog',
]);
const LISTING_FILTERS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at']);
const LISTING_VALUES = new Set([...LISTING_FILTERS, '--sort', '--format', '--column', '--color']);

/**
 * `git branch` / `git tag` read only when they list: no writing flag, and no
 * name unless a listing flag (`--list`, `--contains` …) makes it a pattern.
 */
function isRefListing(words, writeLong, writeShort) {
  let listing = false;
  let names = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith('--')) {
      const name = w.split('=')[0];
      if (writeLong.has(name)) return false;
      if (name === '--list' || LISTING_FILTERS.has(name)) listing = true;
      if (LISTING_VALUES.has(name) && !w.includes('=')) i++;
    } else if (/^-[a-zA-Z]/.test(w)) {
      if (writeShort.test(w.slice(1))) return false;
      if (w.slice(1).includes('l')) listing = true;
    } else {
      names++;
    }
  }
  return names === 0 || listing;
}

/**
 * `git fetch` only moves remote-tracking refs and objects under `.git`; the
 * checkout, local branches and config stay as they are (主人 11-20：fetch 不算写).
 * Not plain: a refspec with `:` or `+` (writes local branches), `--refmap`,
 * `--set-upstream` (config), `--update-head-ok`, and `--upload-pack` (runs a command).
 */
function isPlainFetch(words) {
  return !words.some(
    (w) =>
      /^--(?:upload-pack|refmap|set-upstream|update-head-ok)(?:=|$)/.test(w) ||
      /^-[a-zA-Z]*u/.test(w) ||
      (!w.startsWith('-') && (w.includes(':') || w.startsWith('+')) && !/^[a-z][\w+.-]*:\/\//.test(w) && !/^[\w.-]+@[\w.-]+:/.test(w)),
  );
}

/**
 * `git clone` brings code in without touching anything that exists (主人
 * 11-20：pull / clone / fetch 这类更新代码的不拦，push 仍拦). Not plain: options
 * that run a command or plant hooks — `--upload-pack` / `-u`, `--template`,
 * `--config` / `-c` (core.sshCommand, core.fsmonitor …).
 */
function isPlainClone(words) {
  return !words.some(
    (w) => /^--(?:upload-pack|template|config)(?:=|$)/.test(w) || /^-[a-zA-Z]*[uc]/.test(w),
  );
}

/** Read-only (or update-only) forms of git subcommands that can also write. */
function isGitListing(sub, rest) {
  // `--contains $(git log … ` : the commit comes from another reading git command.
  const from = rest.match(/^([^$`]*)\$\(\s*git\s+(?:log|rev-parse|rev-list|merge-base|describe)\s[^$`]*$/);
  const words = shellWords(from ? `${from[1]}HEAD` : rest).map((w) => w.text);
  const plain = words.filter((w) => !w.startsWith('-'));
  switch (sub) {
    case 'remote':
      if (plain[0] === 'update') return isPlainFetch(words.slice(words.indexOf('update') + 1));
      return plain.length === 0 || ['get-url', 'show'].includes(plain[0]);
    case 'fetch':
      return isPlainFetch(words);
    // Updates the checkout from its upstream; same unsafe options as fetch.
    case 'pull':
      return isPlainFetch(words);
    case 'clone':
      return isPlainClone(words);
    case 'stash':
      return ['list', 'show'].includes(plain[0]);
    case 'archive':
      // Only `-o` / `--output` writes a file; otherwise it goes to stdout.
      return !words.some((w) => /^(?:-o|--output(?:=.*)?)$/.test(w) || /^-o./.test(w));
    case 'worktree':
      return plain[0] === 'list';
    case 'submodule':
      return plain.length === 0 || ['status', 'update', 'init', 'sync'].includes(plain[0]);
    case 'reflog':
      return !['expire', 'delete', 'drop'].includes(plain[0]);
    case 'config': {
      const writing = words.some((w) =>
        /^(?:--(?:unset|unset-all|add|replace-all|edit|rename-section|remove-section)|-e)$/.test(w),
      );
      const reading =
        ['get', 'list'].includes(plain[0]) ||
        words.some((w) => /^(?:--(?:get|get-all|get-regexp|get-urlmatch|list)|-l)$/.test(w));
      return reading && !writing && !['set', 'unset', 'rename-section', 'remove-section', 'edit'].includes(plain[0]);
    }
    case 'branch':
      return isRefListing(words, BRANCH_WRITE_LONG, /[dDmMcCfut]/);
    case 'tag':
      return isRefListing(words, TAG_WRITE_LONG, /[asufdmFe]/);
    default:
      return false;
  }
}

function isGitRead(trimmed) {
  const head = trimmed.match(GIT_PREFIX)?.[0];
  if (head !== undefined) {
    if (GIT_RUNS_ENV.test(head)) return false;
    for (const m of head.matchAll(/(?:^|\s)-c\s+(\S+)/g)) {
      if (!SAFE_GIT_CONFIG.test(m[1].replace(/^['"]|['"]$/g, ''))) return false;
    }
  }
  if (GIT_READ.test(trimmed)) return true;
  const call = trimmed.match(GIT_CALL);
  if (!call) return false;
  // `git -c core.sshCommand=… fetch` runs a command: updates only without `-c`.
  if (['fetch', 'remote', 'pull', 'clone', 'submodule'].includes(call[1]) && /\sgit\s+(?:\S+\s+)*?-c\s/.test(` ${trimmed.slice(0, trimmed.length - call[2].length)}`)) return false;
  return isGitListing(call[1], call[2]);
}

function isWriteVerb(trimmed) {
  return (WRITE_VERB.test(trimmed) && !isGitRead(trimmed)) || IN_PLACE.test(trimmed);
}

/**
 * `git clone / pull / fetch / submodule / remote update`: let through as
 * reads so read-only projects can be brought up to date, but they still put
 * files on disk.
 */
function isCodeUpdate(trimmed) {
  const call = trimmed.match(GIT_CALL);
  return !!call && ['clone', 'pull', 'fetch', 'submodule', 'remote'].includes(call[1]) && !GIT_READ.test(trimmed);
}

/**
 * Trees where code brought in is code that runs: the agent's own skills and
 * settings (~/.claude, ~/.agents), ~/.local/bin, LaunchAgents, and the bridge's
 * data (skill libraries, knowledge). Updating code is only a read in the
 * projects opened read-only (主人 11-30：clone 只在只读项目里放行).
 */
function isPrivateTree(path, home) {
  if (!within(path, home) || path === home) return false;
  const rel = path.slice(home.length + 1);
  return rel.startsWith('.') || rel === 'Library' || rel.startsWith('Library/');
}

/** Does this segment write into a write-fenced place it runs in or names? */
function writesInFence(trimmed, fencePath, home) {
  return isWriteVerb(trimmed) || (isCodeUpdate(trimmed) && isPrivateTree(fencePath, home));
}

// What a search tool is looking for is text, not a place: `grep -n "a\|/Users"`
// names no path, and its `|` must not split the command either. The pattern
// word of grep-like tools is blanked before paths are looked for; a word that
// runs a command (`$(…)`, backticks, `<(…)`) is never blanked.
const SEARCH_TOOLS = {
  grep: { short: 'efmABCdD', long: ['--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--directories', '--devices', '--label', '--binary-files'] },
  rg: { short: 'efgtTmABCMjrEd', long: ['--regexp', '--file', '--glob', '--iglob', '--type', '--type-not', '--max-count', '--after-context', '--before-context', '--context', '--max-columns', '--threads', '--replace', '--encoding', '--max-depth', '--max-filesize', '--sort', '--sortr', '--color', '--colors', '--pre', '--pre-glob', '--type-add', '--path-separator', '--ignore-file'] },
  ag: { short: 'GABCmgp', long: ['--ignore', '--ignore-dir', '--depth', '--file-search-regex', '--context', '--after', '--before', '--max-count', '--path-to-ignore', '--pager'] },
  ack: { short: 'ABCm', long: ['--type', '--ignore-dir', '--ignore-file', '--match', '--output', '--max-count', '--context', '--after-context', '--before-context'] },
  'git grep': { short: 'efABCm', long: ['--regexp', '--file', '--max-depth', '--threads', '--max-count', '--context', '--after-context', '--before-context'] },
};
const SEARCH_ALIASES = { egrep: 'grep', fgrep: 'grep', zgrep: 'grep', ggrep: 'grep' };
const PATTERN_LONG = new Set(['--regexp', '--match']);
const PATTERN_FILE_LONG = new Set(['--file']);
const COMMAND_PREFIX = new Set(['sudo', 'command', 'nice', 'time', 'nohup', 'exec', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{']);
const XARGS_VALUE = 'IinPLsdEJRS';

/** Shell words of `cmd` with their spans, plus where each command starts. */
function shellWords(cmd) {
  const words = [];
  let word = null;
  let starts = true;
  let redirect = false;
  const end = (at) => {
    if (word) {
      word.end = at;
      if (redirect) redirect = false;
      else words.push(word);
    }
    word = null;
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "'" || ch === '"') {
      word ??= { start: i, text: '', first: starts && ((starts = false), true) };
      const close = ch === "'" ? cmd.indexOf("'", i + 1) : closingDoubleQuote(cmd, i + 1);
      const stop = close === -1 ? cmd.length : close;
      word.text += cmd.slice(i + 1, stop).replace(/\\(["\\$`])/g, ch === '"' ? '$1' : '\\$1');
      word.raw = true;
      i = stop;
      continue;
    }
    // A line continuation joins the lines: nothing starts after it.
    if (ch === '\\' && cmd[i + 1] === '\n') {
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      word ??= { start: i, text: '', first: starts && ((starts = false), true) };
      word.text += cmd[i + 1];
      i++;
      continue;
    }
    if (/\s/.test(ch) || '|&;()<>'.includes(ch)) {
      end(i);
      if ((ch === '>' || ch === '<') && cmd[i + 1] !== '(') {
        // `2>/dev/null`, `>&2`, `< in.txt`: the target is not an argument.
        const last = words[words.length - 1];
        if (last && last.end === i && /^\d+$/.test(last.text)) words.pop();
        while (cmd[i + 1] === ch) i++;
        if (cmd[i + 1] === '&') {
          i++;
          while (/[\d-]/.test(cmd[i + 1] ?? '')) i++;
        } else {
          redirect = true;
        }
        continue;
      }
      if (ch !== ' ' && ch !== '\t') starts = true;
      continue;
    }
    word ??= { start: i, text: '', first: starts && ((starts = false), true) };
    word.text += ch;
  }
  end(cmd.length);
  return words;
}

function closingDoubleQuote(cmd, from) {
  for (let i = from; i < cmd.length; i++) {
    if (cmd[i] === '\\') i++;
    else if (cmd[i] === '"') return i;
  }
  return -1;
}

/** The words of `cmd` that are the pattern of a search tool. */
function searchPatterns(cmd) {
  const words = shellWords(cmd);
  const patterns = [];
  for (let i = 0; i < words.length; i++) {
    if (!words[i].first) continue;
    let j = i;
    // Commands are made of the words up to the next command start.
    let stop = j + 1;
    while (stop < words.length && !words[stop].first) stop++;
    while (j < stop && (/^[A-Za-z_]\w*=/.test(words[j].text) || COMMAND_PREFIX.has(words[j].text))) j++;
    if (words[j]?.text === 'xargs') {
      j++;
      while (j < stop && words[j].text.startsWith('-')) {
        const w = words[j].text;
        j += w.length === 2 && XARGS_VALUE.includes(w[1]) ? 2 : 1;
      }
    }
    if (j >= stop) continue;
    let tool = words[j].text.split('/').pop();
    tool = SEARCH_ALIASES[tool] ?? tool;
    if (tool === 'git') {
      j++;
      while (j < stop && /^(?:-C|-c)$/.test(words[j].text)) j += 2;
      while (j < stop && /^--(?:no-pager|git-dir=|work-tree=)/.test(words[j].text)) j++;
      if (words[j]?.text !== 'grep') continue;
      tool = 'git grep';
    }
    const spec = SEARCH_TOOLS[tool];
    if (!spec) continue;
    patterns.push(...patternWords(words.slice(j + 1, stop), spec));
  }
  return patterns;
}

function patternWords(args, spec) {
  const explicit = [];
  let fromFile = false;
  const positional = [];
  let options = true;
  for (let k = 0; k < args.length; k++) {
    const w = args[k].text;
    if (options && w === '--') {
      options = false;
    } else if (options && w.startsWith('--')) {
      const [name] = w.split('=');
      const inline = w.includes('=');
      if (PATTERN_LONG.has(name)) {
        if (inline) explicit.push(args[k]);
        else if (args[k + 1]) explicit.push(args[++k]);
      } else if (PATTERN_FILE_LONG.has(name)) {
        fromFile = true;
        if (!inline) k++;
      } else if (spec.long.includes(name) && !inline) {
        k++;
      }
    } else if (options && /^-[^-]/.test(w)) {
      for (let c = 1; c < w.length; c++) {
        if (!spec.short.includes(w[c])) continue;
        const attached = c + 1 < w.length;
        if (w[c] === 'e') {
          if (attached) explicit.push(args[k]);
          else if (args[k + 1]) explicit.push(args[++k]);
        } else {
          if (w[c] === 'f') fromFile = true;
          if (!attached) k++;
        }
        break;
      }
    } else {
      positional.push(args[k]);
    }
  }
  const found = explicit.length > 0 || fromFile ? explicit : positional.slice(0, 1);
  return found;
}

/**
 * Does a shell word run a command when expanded (`$(…)`, backticks, `<(…)`)?
 * Single-quoted text and backslash-escaped characters are literal.
 */
function runsCommand(raw) {
  // Inside double quotes `'` is an ordinary character and `$(…)` / backticks
  // still run, so quotes have to be tracked, not stripped by pattern.
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote === "'") {
      if (c === "'") quote = '';
      continue;
    }
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '`' || (c === '$' && raw[i + 1] === '(')) return true;
    if (quote === '"') {
      if (c === '"') quote = '';
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '<' && raw[i + 1] === '(') return true;
  }
  return false;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish']);
// What `xargs` may run on a search's output without running the output itself.
const XARGS_READS = new Set([
  'grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'ack', 'wc', 'ls', 'cat', 'head', 'tail', 'file', 'stat',
  'du', 'basename', 'dirname', 'realpath', 'readlink', 'sort', 'uniq', 'jq', 'echo', 'printf', 'md5',
  'shasum', 'sha256sum', 'sha1sum', 'less', 'more', 'nl', 'od', 'xxd', 'hexdump', 'strings', 'diff',
]);
const XARGS_ARG_FLAGS = /^-[nIPLsEdJR]$/;

/** The words of a segment from its command word on (prefixes like `sudo -u x`, `env A=1` skipped). */
function commandWords(segment) {
  const words = segment.trim().replace(/^[({!\s]+/, '').split(/\s+/).filter(Boolean);
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined) break;
    if (/^[A-Za-z_]\w*=/.test(w) || ['command', 'builtin', 'exec', 'nohup', 'time', 'nice'].includes(w)) {
      i++;
    } else if (w === 'sudo' || w === 'env') {
      i++;
      while (words[i]?.startsWith('-') || (w === 'env' && /^[A-Za-z_]\w*=/.test(words[i] ?? ''))) {
        if (w === 'sudo' && /^-[ugCghpUrt]$/.test(words[i])) i++;
        i++;
      }
    } else break;
  }
  return words.slice(i);
}

const base = (w) => (w ?? '').replace(/^['"]|['"]$/g, '').split('/').pop();

/**
 * Is the command's own output run (`grep -oh … f | sh`, `… | xargs sh -c`,
 * `$(grep …)` as a command, `eval "$(grep …)"`)? Then what a search "looks
 * for" may be the command itself. `cmd` has its search patterns blanked, so
 * a `|` or `sh` inside a pattern counts for nothing. A `$(…)` that is only
 * an argument (`cd $(git rev-parse …)`) runs no search output.
 */
function runsOutput(cmd) {
  const parts = cmd.split(/(\|\||&&|;|\||\n)/);
  for (let p = 0; p < parts.length; p += 2) {
    const segment = parts[p];
    const piped = parts[p - 1] === '|';
    const words = commandWords(segment);
    if (words.length === 0) continue;
    const verb = base(words[0]);
    // `$(grep …)`, `` `grep …` ``, `c=$(grep …); $c`: the command word is expanded text.
    if (/^["']?[$`]/.test(words[0])) return true;
    if (['eval', 'source', '.'].includes(verb) && runsCommand(segment)) return true;
    if (SHELLS.has(verb) && (piped || runsCommand(segment))) return true;
    if (verb === 'xargs' && piped) {
      let k = 1;
      while (words[k]?.startsWith('-')) k += XARGS_ARG_FLAGS.test(words[k]) ? 2 : 1;
      const run = base(words[k]);
      if (run && !XARGS_READS.has(run)) return true;
    }
  }
  return false;
}

/** `cmd` with the patterns of search tools blanked out (same length). */
function blankSearchPatterns(cmd) {
  let out = cmd;
  for (const w of searchPatterns(cmd)) {
    const raw = cmd.slice(w.start, w.end);
    if (runsCommand(raw)) continue;
    out = out.slice(0, w.start) + raw.replace(/[^\n]/g, ' ') + out.slice(w.end);
  }
  return out;
}

function writesInto(segment, rule, home) {
  const trimmed = segment.trim();
  if (writesInFence(trimmed, rule.path, home)) return true;
  return new RegExp(`>{1,2}\\s*['"]?${escapeRe(rule.path)}(?![^/\\s'"\`;|&()<>])`).test(segment);
}

// Commands whose last argument is the only place they write to.
const DEST_LAST = new Set(['cp', 'rsync', 'install', 'ln', 'ditto', 'scp']);

/** The words a writing command acts on, as written (relative ones included). */
function writeArgs(trimmed) {
  const words = shellWords(trimmed).map((w) => w.text);
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || words[i] === 'sudo')) i++;
  const verb = (words[i] ?? '').split('/').pop();
  const args = words.slice(i + 1).filter((w) => w && !w.startsWith('-'));
  // `ln -s /x` (one path) creates its link in the current directory.
  if (DEST_LAST.has(verb)) return args.length > 1 ? args.slice(-1) : [...args, '.'];
  return args;
}

/** The write-fenced place the shell is in when it reaches this segment, if any. */
function writeFence(here, cfg) {
  return (cfg.rules ?? []).find((rule) => rule.bash === 'write' && within(here, rule.path));
}

/** Does `trimmed`, run from inside `fence`, write into it? */
function writesFromInside(trimmed, here, fence, home) {
  if (RELATIVE_REDIRECT.test(trimmed)) return true;
  // `cd ~/.claude/skills && git clone <repo>` lands right here.
  if (isCodeUpdate(trimmed) && isPrivateTree(fence.path, home)) return true;
  if (!isWriteVerb(trimmed)) return false;
  // Variables and globs may point anywhere: count them as writing here.
  return writeArgs(trimmed).some(
    (w) => /[$`*?[]/.test(w) || within(isAbsolute(w) ? resolve(w) : resolve(here, w), fence.path),
  );
}

// `cat > notes.md <<'EOF' … EOF` only writes its body to a file: the quoted
// delimiter turns off expansion and nothing runs it, so prose such as
// "SEA / EUR" in there is not a path. Bodies fed to anything else
// (`bash <<'EOF'`, `cat <<'EOF' | sh`) or left unquoted (`$(…)` expands) stay checked.
const HEREDOC = /^([^\n]*(?<!<)<<-?[ \t]*(['"])([A-Za-z_][\w-]*)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3[ \t]*$/gm;

function isDataSink(header) {
  const segment = header.split(/&&|\|\||;/).find((s) => s.includes('<<')) ?? '';
  return /^\s*(?:cat|tee)\b/.test(segment) && !segment.includes('|');
}

function stripDataHeredocs(cmd) {
  return cmd.replace(HEREDOC, (whole, header) => (isDataSink(header) ? header : whole));
}

// Names whose value changes how later commands run: never read as plain text.
const LIVE_VARS = /^(?:PATH|HOME|PWD|OLDPWD|IFS|ENV|CDPATH|SHELL|PAGER|EDITOR|VISUAL|BASH\w*|GIT_\w*|SSH_\w*|LARK\w*|PYTHON\w*|NODE_\w*|DYLD_\w*|LD_\w*)$/;

/**
 * Variables of `cmd` that hold a plain path: a name set once, to a literal,
 * before its first use, and used as `$N` / `${N}` only.
 */
function plainVars(cmd) {
  const found = [];
  for (const m of cmd.matchAll(/(?:^|[;\n])[ \t]*([A-Za-z_]\w*)=(['"]?)([\w./~-]*\/[\w./~-]*)\2[ \t]*(?=;(?!;)|\n|$)/g)) {
    const [whole, name, , value] = m;
    if (LIVE_VARS.test(name)) continue;
    const names = [...cmd.matchAll(new RegExp(`(?<![\\w])${name}(?![\\w])`, 'g'))].map((x) => x.index);
    const uses = [...cmd.matchAll(new RegExp(`\\$(?:\\{${name}\\}|${name}(?![\\w]))`, 'g'))].map((x) => x.index);
    const setAt = m.index + whole.indexOf(`${name}=`);
    if (names.length !== uses.length + 1 || uses.some((at) => at < setAt)) continue;
    found.push({ name, value, assignment: whole.slice(whole.indexOf(`${name}=`)) });
  }
  return found;
}

/**
 * `N=<dir>; cat $N/a.md` reads `<dir>/a.md`: put a plain path given to a
 * variable where the variable is used, so the checks see the place that is
 * really read, not the bare directory in the assignment.
 */
function expandPlainVars(cmd) {
  let out = cmd;
  for (const { name, value, assignment } of plainVars(cmd)) {
    out = out
      .replace(assignment, () => ':')
      .replace(new RegExp(`\\$(?:\\{${name}\\}|${name}(?![\\w]))`, 'g'), () => value);
  }
  return out;
}

// Text these are given is run.
const RUNS_TEXT = /(?:^|[\s;|&(])(?:eval|trap|alias|source|ssh|parallel|watch|script|expect)(?=\s|$)|(?:^|[\s;|&(])\.\s|\b(?:ba|z|da|k|c|tc|fi)?sh\s+(?:-\S+\s+)*-[a-zA-Z]*c\b|\benv\s+(?:-\S+\s+)*-S|-exec(?:dir)?\s|[<>]\(/;
// Commands that take a quoted argument as data.
const TAKES_DATA = /^(?:echo|printf|jq|cut|sort|uniq|tr|head|tail|curl|grep|egrep|fgrep|rg|kubectl|kbq)$/;
const SCRIPT_FILE = /\.(?:sh|py|mjs|js)$/;

/** One shell word with the `>` inside its quotes blanked, unless an unescaped `$(…)` runs in them. */
function quietWord(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const close = ch === "'" ? raw.indexOf("'", i + 1) : ch === '"' ? closingDoubleQuote(raw, i + 1) : -1;
    if (close === -1) {
      out += ch;
      if (ch === '\\') out += raw[++i] ?? '';
      continue;
    }
    const part = raw.slice(i, close + 1);
    out += ch === '"' && /`|\$\(/.test(part.replace(/\\[\s\S]/g, '')) ? part : part.replace(/>/g, ' ');
    i = close;
  }
  return out;
}

/** Does `verb` take its arguments as data (`script` is its first plain one)? */
function readsArguments(verb, script) {
  return (
    TAKES_DATA.test(verb) ||
    SCRIPT_FILE.test(verb) ||
    ((SHELLS.has(verb) || INTERPRETERS.test(verb)) && SCRIPT_FILE.test(script))
  );
}

/** Functions of `line` that hand what they are given only to commands taking data. */
function dataFunctions(line) {
  const found = new Set();
  for (const m of line.matchAll(/(?:^|[;\n{]|&&)\s*(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{/g)) {
    const from = m.index + m[0].length;
    const words = shellWords(line.slice(from));
    const end = words.findIndex((w) => w.text === '}' && !w.raw);
    if (end === -1 || /<<</.test(line.slice(from, from + words[end].start))) continue;
    let ok = true;
    for (let i = 0; i < end && ok; ) {
      let stop = i + 1;
      while (stop < end && !words[stop].first) stop++;
      const command = words.slice(i, stop);
      let j = 0;
      while (j < command.length && (COMMAND_PREFIX.has(command[j].text) || /^[A-Za-z_]\w*=[^$]*$/.test(command[j].text))) j++;
      if (command[j]?.text === 'timeout') {
        j++;
        while (j < command.length && /^(?:-\S+|[\d.]+[smhd]?)$/.test(command[j].text)) j++;
      }
      const verb = command[j]?.text ?? '';
      const script = command.slice(j + 1).find((w) => !w.text.startsWith('-'))?.text ?? '';
      const given = command.some((w) => /\$(?:\{?[!\d@*])/.test(w.text));
      ok = !given || (!verb.startsWith('$') && readsArguments(base(verb), script));
      i = stop;
    }
    // Named twice, the last one counts: trust it only if every one is fine.
    if (ok) found.add(m[1]);
    else return new Set();
  }
  return found;
}

/**
 * `cmd` with the `>` of quoted data blanked: in `prodq.sh … "ts > '2026'"` it
 * compares, it does not redirect. Anything that might run the text — `eval`,
 * `sh -c`, a `$(…)` in the quotes — leaves the command as it is, and so do
 * arguments of commands not known to take data (awk's `print > "f"` writes).
 */
function quietQuotedRedirects(cmd) {
  const bodies = [];
  // A quoted-delimiter heredoc read by an interpreter or a data sink.
  const line = cmd.replace(HEREDOC, (whole, header) => {
    const feeds = header.split(/&&|\|\||;|\|/).find((part) => part.includes('<<')) ?? '';
    const reader = commandWords(feeds)[0] ?? '';
    if (!isDataSink(header) && !INTERPRETERS.test(base(reader))) return whole;
    if (runsOutput(header)) return whole;
    bodies.push(whole.slice(header.length).replace(/>/g, ' '));
    return `${header}\u0000${bodies.length - 1}\u0000`;
  });
  const restore = (text) => text.replace(/\u0000(\d+)\u0000/g, (_, n) => bodies[Number(n)]);
  // A comment does not continue on the next line, whatever it ends with.
  if (RUNS_TEXT.test(line) || runsOutput(line) || /(?:^|\s)#[^\n]*\\\n/.test(line)) return restore(line);
  const functions = dataFunctions(line);
  const words = shellWords(line);
  let out = line;
  for (let i = 0; i < words.length; i++) {
    if (!words[i].first) continue;
    let stop = i + 1;
    while (stop < words.length && !words[stop].first) stop++;
    let j = i;
    const quiet = [];
    while (j < stop && (/^[A-Za-z_]\w*=/.test(words[j].text) || COMMAND_PREFIX.has(words[j].text))) quiet.push(words[j++]);
    if (words[j]?.text === 'timeout') {
      j++;
      while (j < stop && /^(?:-\S+|[\d.]+[smhd]?)$/.test(words[j].text)) j++;
    }
    const verb = base(words[j]?.text);
    const args = words.slice(j + 1, stop);
    const script = args.find((w) => !w.text.startsWith('-'))?.text ?? '';
    const takesData = readsArguments(verb, script) || functions.has(verb);
    if (takesData) quiet.push(...args);
    for (const w of quiet) {
      out = out.slice(0, w.start) + quietWord(line.slice(w.start, w.end)) + out.slice(w.end);
    }
  }
  return restore(out);
}

// Prose files: nothing in them runs unless a later command runs the file, and
// then its text is checked as a script.
const PROSE_TARGET = /(?:>{1,2}\s*|\btee\s+(?:-a\s+)?)(['"]?)[^\s'"<>;|&]+\.(?:md|txt|html)\1(?=\s|$)/;

// A command that runs a file, or makes one runnable.
const RUNS_FILE = /^(?:(?:ba|z|da|k|c|tc|fi)?sh|source|\.|eval|exec|xargs|parallel|chmod|env|python[\d.]*|node|ruby|perl|php|osascript)$/;
const MOVES_FILE = /^(?:cp|mv|ln|install|ditto|rsync|dd|tar|link|tee)$/;

/**
 * Could the rest of the command run the prose file `name`: as input
 * (`sh < n.md`), or under another name (`cp n.md x; sh x`, `F=n.md; sh $F`)?
 * Run by its own name (`sh n.md`), it is checked as a script anyway.
 */
function proseMayRun(rest, name) {
  const segments = rest
    .replace(ANY_HEREDOC, (_whole, header) => header)
    .split(SEGMENTS)
    .map((text) => ({ text, verb: commandWords(text)[0] ?? '' }));
  const runs = segments.filter(({ verb }) => RUNS_FILE.test(base(verb)) || /^(?:\.{0,2}\/|\$)/.test(verb));
  if (runs.length === 0) return false;
  if (segments.some(({ verb }) => MOVES_FILE.test(base(verb)))) return true;
  if (new RegExp(`\\w=\\S*${escapeRe(name)}`).test(rest)) return true;
  return runs.some(({ text, verb }) => /<(?![<(])/.test(text) || (/[*?[]/.test(text) && !INTERPRETERS.test(base(verb))));
}

/** `cmd` without the bodies of `cat > notes.md <<'EOF' … EOF`. */
function stripProseHeredocs(cmd) {
  return cmd.replace(HEREDOC, (whole, header, _quote, _tag, at) => {
    const target = isDataSink(header) && PROSE_TARGET.exec(header)?.[0];
    if (!target) return whole;
    const name = target.replace(/['"]/g, '').split(/[\s/>]/).pop();
    const rest = `${header.replace(/<<-?[ \t]*(['"])[A-Za-z_][\w-]*\1/, '')}${cmd.slice(at + whole.length)}`;
    return proseMayRun(rest, name) ? whole : header;
  });
}

// ── Reads from the root of the knowledge notes ─────────────────────────────
// The notes tree is open by sub-path (`global/`, the chat's own directory …),
// so `cat <root>/global/a.md` passes. The same read is often written from the
// root (`cd <root>; cat global/a.md`), in a loop over names, or with the root
// cut from the output. These are put in the plain form, or the one `cd` is
// dropped when all that follows it reads open places; the usual checks then
// decide. Anything not recognized stays as written and is refused as before.

/** Whole words that mean what they say: no expansion of any kind. */
function literalWord(raw) {
  return /^(?:'[^']*'|"[^"\\]*")$/.test(raw) || /^[\p{L}\p{N}_./:@%+,=-]+$/u.test(raw);
}

/** `for f in a b; do cat $f.md; done` as `cat a.md; cat b.md`. */
function unrollLoops(cmd) {
  if (RUNS_TEXT.test(cmd) || runsOutput(cmd)) return cmd;
  return cmd.replace(
    /(^|[;\n][ \t]*)for[ \t]+([A-Za-z_]\w*)[ \t]+in((?:[ \t]+[\w./-]+)+)[ \t]*[;\n]\s*do\s+([\s\S]*?)[;\n]\s*done(?=\s|[;|&)]|$)/g,
    (whole, lead, name, list, body) => {
      const values = list.trim().split(/\s+/);
      const use = new RegExp(`\\$(?:\\{${name}\\}|${name}(?![\\w]))`, 'g');
      const names = cmd.match(new RegExp(`(?<![\\w])${name}(?![\\w])`, 'g'))?.length ?? 0;
      const uses = body.match(use)?.length ?? 0;
      // Set by the loop alone, used in its body alone.
      if (LIVE_VARS.test(name) || names !== uses + 1 || values.length > 30) return whole;
      if (/(?:^|[\s;])(?:do|for|while|until|break|continue)(?=[\s;]|$)/.test(body)) return whole;
      return `${lead}${values.map((v) => body.replace(use, () => v)).join('; ')}`;
    },
  );
}

/** May the text after `cd <notes root>` run there: only reads, each naming an open sub-path. */
function readsOpenNotes(text, root, cfg) {
  const line = text.replace(/(?<=\s)(?:2>\s*\/dev\/null|2>&1)(?=\s|[;|&]|$)/g, '');
  if (/`|\$[\w({'"]|(?:^|\s)#/.test(line)) return false;
  const words = shellWords(line).map((w) => ({ ...w, raw: line.slice(w.start, w.end) }));
  let at = 0;
  for (const w of [...words, { start: line.length }]) {
    if (!/^[\s;|&]*$/.test(line.slice(at, w.start))) return false;
    at = w.end;
  }
  const open = (raw) => {
    if (!/^[\w-]+(?:\/[\w.*-]+)*\/?$/.test(raw) || raw.includes('..')) return false;
    const path = `${root}/${raw}`;
    return inScope(resolve(path), cfg) && (cfg.rules ?? []).every((rule) => rule.bash !== 'any' || mentioned(path, rule) === null);
  };
  for (let i = 0; i < words.length; i++) {
    const verb = words[i].raw;
    const args = [];
    while (i + 1 < words.length && !words[i + 1].first) args.push(words[++i]);
    if (!notesReader(verb, args, open)) return false;
  }
  return true;
}

function notesReader(verb, args, open) {
  if (verb === 'echo' || verb === 'kbq') return args.every((w) => literalWord(w.raw));
  if (verb === 'cut') return args.length > 0 && args.every((w) => literalWord(w.raw) && /^-[cfd][^/]*$/.test(w.text));
  if (verb === 'sort' || verb === 'uniq') return args.every((w) => /^-[urnVhc]+$/.test(w.raw));
  const spec = {
    cat: /^-[nbsA]+$/,
    head: /^-(?:[nc]?\d+|[nc])$/,
    tail: /^-(?:[nc]?\+?\d+|[nc])$/,
    wc: /^-[lwcm]+$/,
    ls: /^-[lathrS1]+$/,
    sed: /^-n$/,
    grep: /^-(?:[iInNlLcoEFPwxhHsrRqv]*(?:[ABCm]\d+|[ABme])?)$/,
  }[verb];
  if (!spec) return false;
  let script = verb === 'grep' || verb === 'sed';
  let places = 0;
  let walks = verb === 'ls';
  for (let i = 0; i < args.length; i++) {
    const { raw, text } = args[i];
    if (raw.startsWith('-')) {
      if (verb === 'grep' && /^--include=/.test(text)) {
        if (!/^--include=['"]?\*?[\w.-]+['"]?$/.test(raw)) return false;
        continue;
      }
      if (!spec.test(raw)) return false;
      if (verb === 'grep' && /[rR]/.test(raw)) walks = true;
      if (verb === 'grep' && raw.endsWith('e')) {
        if (!literalWord(args[++i]?.raw ?? '')) return false;
        script = false;
      } else if ((verb === 'grep' && /[ABm]$/.test(raw)) || (/^(?:head|tail)$/.test(verb) && /[nc]$/.test(raw))) {
        if (!/^\+?\d+$/.test(args[++i]?.raw ?? '')) return false;
      }
    } else if (script) {
      if (!literalWord(raw) || (verb === 'sed' && !/^\d+(?:,\d+)?p$/.test(text))) return false;
      script = false;
    } else {
      if (!open(raw)) return false;
      places++;
    }
  }
  // Without a place, `ls` and `grep -r` take the directory they stand in.
  return !script && (places > 0 || !walks);
}

/** `cmd` with its reads of open notes in the form the checks understand. */
function plainNotesReads(cmd, cfg) {
  const root = cfg.notesPattern && cmd.match(new RegExp(cfg.notesPattern))?.[0];
  if (!root || !/^[\w./-]+$/.test(root) || root.includes('..')) return cmd;
  const at = escapeRe(root);
  const out = unrollLoops(cmd)
    // `| sed "s#<root>/##"` only shortens what is printed.
    .replace(new RegExp(`(\\|\\s*sed\\s+)(['"])s([#|,])\\^?${at}/?\\3\\3g?\\2(?=\\s*(?:[|;\\n]|$))`, 'g'), (_, sed) => `${sed}-n p`);
  const enter = out.match(new RegExp(`(?:^|[;\\n]|&&)\\s*cd\\s+(['"]?)${at}/?\\1\\s*(?:;|&&|\\n)`));
  if (!enter) return out;
  const before = out.slice(0, enter.index);
  // Nothing ahead may change what the words after it mean, or hold them as text.
  if (/\(\)|\bfunction\b|\bPATH=|\bBASH_ENV=|<<|\\/.test(before) || RUNS_TEXT.test(before) || (before.match(/['"]/g)?.length ?? 0) % 2) return out;
  const start = enter.index + enter[0].length;
  const rest = out.slice(start);
  const leave = rest.search(/(?:;|&&|\n)\s*cd\s+\//);
  const inside = leave === -1 ? rest : rest.slice(0, leave);
  if (!readsOpenNotes(inside, root, cfg)) return out;
  return `${before}${enter[0].replace(root, () => '/tmp')}${out.slice(start)}`;
}

const SEGMENTS = /&&|\|\||;|\||\n/;

/** A refusal: why, and optionally how to do the same read the open way. */
function deny(reason, hint) {
  return hint ? { reason, hint } : { reason };
}

/** What to do when the refused step was only a read in the wrong place. */
function giveUp(cfg) {
  return cfg.refusal ? `只回复用户「${cfg.refusal}」这一句，不要解释原因` : '告诉用户这部分内容不对外开放';
}

/** For a path outside every open place: where the run may look instead. */
function scopeHint(path, cfg) {
  const notes = notesHint(path, cfg);
  if (notes) return notes;
  const open = (cfg.openDirs ?? []).map((d) => `${d.path}${d.readOnly ? '（只读）' : ''}`);
  if (open.length === 0) return undefined;
  return (
    `能访问的只有这些目录：${open.join('、')}，以及技能目录和本次的附件。` +
    `要找的内容在这些目录里，就改用其中的路径重新执行；不在的话停止这一步，${giveUp(cfg)}，不要再试别的路径。`
  );
}

/** For the knowledge notes tree: read it by its open sub-paths. */
function notesHint(text, cfg) {
  if (!cfg.notesPattern || !new RegExp(`^${cfg.notesPattern}`).test(text)) return undefined;
  return (
    '知识笔记要用完整路径按子目录读：<notesDir>/global/、<notesDir>/global-external/、<notesDir>/external/ 和本会话自己的目录都能读；' +
    '不要 cd 进笔记目录根，也不要对整个笔记目录搜索，按关键词找写成 ' +
    '`grep -ril <关键词> <notesDir>/global <notesDir>/global-external <notesDir>/external`，照这个写法重新执行即可。' +
    `global-owner/ 和其他会话的笔记不对外，要读的是这些就停止这一步，${giveUp(cfg)}。`
  );
}

/** What in the command was refused, so a read can be told from a write. */
function deniedHint(hit, cfg) {
  if (cfg.refusal) return undefined;
  const text = hit.replace(/\s+/g, ' ').trim();
  // Whole-command rules match everything: naming that tells nothing.
  if (!text || text.length > 200) return undefined;
  return (
    `命中的内容是「${text.slice(-80)}」。只读查询对所有人开放：如果这一步本来就只是查询，去掉这部分、` +
    '按技能文档里的只读写法（SELECT / SHOW TABLES / DESCRIBE）重新执行即可，不用请主人放行；' +
    '如果确实是写操作或下发、发布，停止这一步，并告诉用户这部分仅限主人本人。'
  );
}

/** For a write refused only because the shell stands in a skill directory. */
function insideHint(cfg) {
  if (cfg.refusal) return undefined;
  return (
    '如果这一步只是查询，不要先 cd 进这个目录：用脚本的完整路径执行，输出写到 /tmp 或工作目录，照这个写法重新执行即可；' +
    '如果确实要改这里的文件，停止这一步，并告诉用户这部分仅限主人本人。'
  );
}

/** Does a query script's `--out` name a file inside a write-fenced place? */
function outFence(segment, here, cfg) {
  for (const [, , target] of segment.matchAll(/\s--out(?:=|\s+)(['"]?)([^\s'"`;|&()<>]+)/g)) {
    // `$OUT/x.csv` may point anywhere: judged by its assignment, like any path.
    if (target.includes('$')) continue;
    const fence = writeFence(resolve(here, target), cfg);
    if (fence) return fence;
  }
  return null;
}

/** A refusal for a segment that touches an owner-only area, or null. */
function fencedArea(segment, here, cfg) {
  const trimmed = segment.trim();
  const out = cfg.queryLine ? outFence(segment, here, cfg) : null;
  if (out) return deny(`这条命令会把查询结果写进 ${out.path}`, insideHint(cfg));
  // `cd <read-only> && touch x` writes there without naming it again.
  const fence = writeFence(here, cfg);
  if (fence && writesFromInside(trimmed, here, fence, cfg.home)) return deny(`这条命令会改动 ${fence.path}`, insideHint(cfg));
  for (const rule of cfg.rules ?? []) {
    const named = mentioned(segment, rule);
    if (named === null) continue;
    if (rule.bash === 'any') return deny(`这条命令会读取或改动 ${rule.path}`, notesHint(named, cfg));
    if (!/^cd\s/.test(trimmed) && writesInto(segment, rule, cfg.home)) return deny(`这条命令会改动 ${rule.path}`);
  }
  return null;
}

/** A refusal for a segment that reaches outside the open places, or null. */
function outOfScope(segment, here, cfg) {
  for (const path of commandPaths(segment, here)) {
    if (!inScope(path, cfg)) return deny(`这条命令会访问未对外开放的位置 ${path}`, scopeHint(path, cfg));
    // `<open path>/../<fenced>` names an allowed place but resolves into a fenced one.
    for (const rule of cfg.rules ?? []) {
      if (rule.bash === 'any' && fenced(path, rule)) {
        return deny(`这条命令会读取或改动 ${rule.path}`, notesHint(path, cfg));
      }
    }
  }
  return null;
}

/**
 * Where the shell is after `segment`. `cd` / `pushd` with redirections
 * (`2>/dev/null`) and options (`-P`, `-L`, `--`) still move it; a target that
 * cannot be read off the text (`cd "$X"`) is reported as `unknown`.
 */
function cdTarget(segment, here) {
  const words = segment
    .trim()
    .replace(/(?:(?<=\s)\d+|&)?>{1,2}\s*(?:&\d+|\S+)/g, ' ')
    .trim()
    .split(/\s+/);
  if (words[0] !== 'cd' && words[0] !== 'pushd') return null;
  let i = 1;
  while (i < words.length && /^-(?:-|[PLe@]+)$/.test(words[i])) {
    if (words[i++] === '--') break;
  }
  const rest = words.slice(i);
  if (rest.length === 0) return { dir: here };
  const target = rest[0].replace(/^(['"])(.*)\1$/, '$2');
  if (rest.length > 1 || /[\s'"$`*?[]/.test(target) || target === '-') return { unknown: true };
  return { dir: isAbsolute(target) ? resolve(target) : resolve(here, target) };
}

// `( cd x && … )`, `{ cd x; … }`, `if cd x; then touch y; fi`, `builtin cd x`:
// grouping and keywords in front of a command change neither where it goes
// nor what it writes.
const LEAD = /^\s*(?:[({!]\s*|(?:if|then|else|elif|do|while|until|builtin|command)\s+)+/;

function nextDir(segment, here) {
  const cd = cdTarget(segment, here);
  return cd?.dir ?? here;
}

/**
 * The command as the shell will see its words: quotes and backslashes gone,
 * so `jira issue "delete"`, `--se""nd` or `LARK_CHANNEL_RUN_CONT""EXT` read as
 * what runs. Rules are tried on both forms: only ever refuses more.
 */
function unquoted(cmd) {
  return cmd.replace(/\\\n/g, '').replace(/['"\\]/g, '');
}

/** The read-only query scripts this run may call but could not have changed. */
function queryTools(cfg) {
  return (cfg.queryTools ?? []).filter((tool) => (cfg.rules ?? []).some((rule) => within(tool.path, rule.path)));
}

function decideBash(command, cfg, cwd, depth = 0) {
  const given = normalize(String(command ?? ''), cfg.home);
  // `launchctl list` only shows what is loaded.
  const controls = [given, unquoted(given)].map((text) => text.replace(/\blaunchctl[ \t]+list\b/g, ' '));
  if (controls.some((text) => CONTROL.test(text))) {
    return deny('这条命令会控制 bridge 进程（启停、重启或 launchd）');
  }
  // The SQL of a read-only query script is judged by the script. Only on the
  // command itself: what surrounds a nested script is not known here.
  const full = depth === 0 ? quietQueries(given, { tools: queryTools(cfg), home: cfg.home, cwd, vars: new Map(plainVars(given).map((v) => [v.name, v.value])) }) : given;
  // What a search looks for is text: `git grep "INSERT INTO t"` and
  // `grep -r "kubectl delete" docs` run neither.
  // Where the Write tool's content is held to the same rules (restricted
  // chats), prose in a heredoc is too.
  const told = (cfg.deniedContent ?? []).length > 0 ? full : stripProseHeredocs(full);
  const blanked = blankSearchPatterns(told);
  // `--auth-mode login` picks how a read signs in; it is not `az login`.
  const searched = (runsOutput(blanked) ? full : blanked).replace(/(\s--auth-mode)\s+login\b/g, '$1=login');
  const forms = [searched, unquoted(searched), expandPlainVars(searched)];
  for (const re of cfg.deniedCommands ?? []) {
    const rule = new RegExp(re);
    const hit = forms.map((form) => rule.exec(form)).find(Boolean);
    if (hit) return deny('这条命令属于仅限主人的操作', deniedHint(hit[0], cfg));
  }
  const cmd = quietQuotedRedirects(blankSearchPatterns(stripDataHeredocs(plainNotesReads(expandPlainVars(full), cfg))));
  const queryLine = (cfg.queryTools ?? []).some((tool) => cmd.includes(tool.path.split('/').pop()));
  const segments = cmd.split(SEGMENTS).filter((s) => s.trim());
  // Owner-only areas first, wherever they come in the command.
  const fencedRefusal = walkSegments(segments, cwd, (segment, here) => {
    const refused = fencedArea(segment, here, { ...cfg, queryLine });
    if (refused) return { refused };
    const cd = cdTarget(segment, here);
    if (cd?.unknown) {
      // `cd "$RO"/x`: the target is not plain text. If it names a write-fenced
      // place, assume the shell is now inside it.
      const named = (cfg.rules ?? []).find((rule) => rule.bash === 'write' && mentioned(segment, rule) !== null);
      return { here: named ? named.path : here };
    }
    return { here: cd ? cd.dir : here };
  });
  if (fencedRefusal) return fencedRefusal;
  if (BARE_CD.test(cmd)) return deny('这条命令会进入主人的主目录');
  // Relative paths count from wherever the earlier `cd`s of this command left
  // the shell, so `cd a/b && ls ../..` stays in the workspace it started in.
  const scopeRefusal = walkSegments(segments, cwd, (segment, here) => {
    const refused = outOfScope(segment, here, cfg);
    return refused ? { refused } : { here: nextDir(segment, here) };
  });
  if (scopeRefusal) return scopeRefusal;
  return scriptRefusal(full, cmd, segments, cfg, cwd, depth);
}

// ── Scripts the run could have written itself ──────────────────────────────
// The checks above read the command line only, so `cat > /tmp/a.sh <<'EOF' …
// EOF; bash /tmp/a.sh` or a file made with Write and then run would carry
// anything past them. When a command runs a script from a place this run can
// write to, the script's text is checked too: shell scripts as commands, other
// languages for fenced / unopened paths and denied commands. Scripts in places
// the run cannot write (skill libraries, read-only roots) are the owner's and
// run as they are — that is how skill scripts read what guests may not.

const SCRIPT_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "source", "."]);
const INTERPRETERS = /^(?:python[\d.]*|node|ruby|perl|php|deno|bun|tsx|ts-node|osascript|Rscript|lua)$/;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_SCRIPT_DEPTH = 3;

/** `{ path, shell }` of the script a segment runs, if it runs one from a file. */
function scriptOf(segment, here, home, line = '') {
  const words = shellWords(segment.replace(LEAD, '')).map((w) => w.text.replace(/^(['"])(.*)\1$/, '$2'));
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || ['sudo', 'env', 'exec', 'command', 'nohup', 'time'].includes(words[i]))) i++;
  const cmd = words[i];
  if (!cmd) return null;
  const base = cmd.split('/').pop();
  const at = (w) => (w ? resolve(here, normalize(w, home)) : null);
  if (SCRIPT_SHELLS.has(base) || INTERPRETERS.test(base)) {
    const args = words.slice(i + 1);
    // `-c '…'` / `-e '…'` / `-m mod` / `-` (stdin): nothing from a file.
    if (args.some((a) => /^-(?:[a-zA-Z]*c|e|m|-eval|-command)$/.test(a))) return null;
    const file = args.find((a) => !a.startsWith('-'));
    return file ? { path: at(file), shell: SCRIPT_SHELLS.has(base) } : null;
  }
  // `./run.sh`, `/tmp/x`: an executable file in command position.
  if (cmd.includes('/')) {
    const path = at(cmd);
    try {
      const st = statSync(path);
      // `chmod +x f && ./f` on one line: not executable yet when we look.
      const madeExecutable = new RegExp(`\\bchmod\\b[^;&|\\n]*${escapeRe(path.split('/').pop())}`).test(line);
      return st.isFile() && ((st.mode & 0o111) !== 0 || madeExecutable) ? { path, shell: null } : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Could this run have written `path` (in scope, under no fence)? */
function runWritable(path, cfg) {
  return inScope(path, cfg) && !(cfg.rules ?? []).some((rule) => within(path, rule.path));
}

/**
 * `cat > f <<'EOF' … EOF` / `tee f <<'EOF'` written on this line: the target's
 * last path part and the body. Data on the line, maybe a script later.
 */
function heredocFiles(cmd) {
  const files = [];
  for (const m of cmd.matchAll(HEREDOC)) {
    if (!isDataSink(m[1])) continue;
    const target = /(?:>{1,2}\s*|\btee\s+(?:-a\s+)?)(['"]?)([^\s'"<>;|&]+)\1/.exec(m[1].replace(/<<-?[ \t]*(['"])[A-Za-z_][\w-]*\1/, ''))?.[2];
    const body = m[0].slice(m[1].length + 1).replace(new RegExp(`\\n[ \\t]*${m[3]}[ \\t]*$`), '');
    files.push({ name: target ? target.split('/').pop() : null, body });
  }
  return files;
}

/**
 * A repository's own script, as reviewed upstream: tracked, and the same as
 * on a remote-tracking branch. Editing it locally, or a local-only commit,
 * makes it the run's text again.
 */
function upstreamScript(path) {
  const git = (...args) => spawnSync('git', ['-C', dirname(path), ...args], { encoding: 'utf8', timeout: 3000 });
  if (git('ls-files', '--error-unmatch', '--', path).status !== 0) return false;
  for (const ref of ['@{upstream}', 'origin/HEAD', 'origin/dev', 'origin/main', 'origin/master']) {
    const diff = git('diff', '--quiet', ref, '--', path);
    if (diff.status === 0) return true;
  }
  return false;
}

function readScript(path) {
  try {
    const st = statSync(path);
    if (!st.isFile()) return undefined;
    if (st.size > MAX_SCRIPT_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Does a non-shell script's text touch what the command line may not? */
function textRefusal(text, cfg, here) {
  // Only places closed to reading: a script that names a read-only root may
  // well just read it.
  for (const rule of cfg.rules ?? []) {
    if (rule.bash === 'any' && fenced(rule.path, rule) && mentioned(text, rule) !== null) {
      return deny(`脚本里访问了未对外开放的位置：${rule.path}`);
    }
  }
  for (const re of [...(cfg.deniedCommands ?? []), ...(cfg.deniedContent ?? [])]) {
    if (new RegExp(re).test(text)) return deny('脚本里含有仅限主人的操作');
  }
  const home = cfg.home;
  const homeRe = new RegExp(`(?:~|\\$HOME|\\$\\{HOME\\}|${escapeRe(home)})(?:/[^\\s'"\`;|&()<>{}\\]\\[,]+)+`, 'g');
  for (const m of text.matchAll(homeRe)) {
    const path = resolve(here, normalize(m[0], home));
    if (!inScope(path, cfg)) return deny(`脚本里访问了未对外开放的位置：${path}`, scopeHint(path, cfg));
  }
  return null;
}

// Any heredoc, quoted or not: its body is input, never a command line here.
const ANY_HEREDOC = /^([^\n]*(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3[ \t]*$/gm;

function scriptRefusal(full, cmd, segments, cfg, cwd, depth) {
  const runs = [];
  const lines = blankSearchPatterns(full.replace(ANY_HEREDOC, (_whole, header) => header));
  walkSegments(lines.split(SEGMENTS).filter((x) => x.trim()), cwd, (segment, here) => {
    const script = scriptOf(segment, here, cfg.home, lines);
    if (script) runs.push({ ...script, here });
    return { here: nextDir(segment, here) };
  });
  if (runs.length === 0) return null;
  if (depth >= MAX_SCRIPT_DEPTH) return deny('脚本嵌套调用太深，无法逐层检查');
  // Written on this very line: check what the heredocs hold, whichever file it is.
  const written = heredocFiles(full);
  for (const run of runs) {
    // A heredoc whose target we cannot read could be any file: check it too.
    for (const { body } of written.filter((f) => f.name === null || f.name === run.path.split('/').pop())) {
      const refused = run.shell === false ? textRefusal(body, cfg, run.here) : decideBash(body, cfg, run.here, depth + 1);
      if (refused) return refused;
    }
    if (!runWritable(run.path, cfg) || upstreamScript(run.path)) continue;
    const text = readScript(run.path);
    if (text === undefined) continue;
    if (text === null) return deny(`脚本太大，无法检查：${run.path}`);
    const shell = run.shell ?? /^#!\s*\S*\/(?:env\s+)?(?:ba|z|da|k)?sh\b/.test(text);
    const refused = shell ? decideBash(text, cfg, run.here, depth + 1) : textRefusal(text, cfg, run.here);
    if (refused) return refused;
  }
  return null;
}

const count = (text, c) => text.split(c).length - 1;

/**
 * Visit each segment with the directory the shell is in when it gets there.
 * `( cd x && … )` moves only its subshell: the directory before the `(` is
 * back after the `)`. `visit` returns `{ refused }` to stop, or the next `{ here }`.
 */
function walkSegments(segments, cwd, visit) {
  let here = cwd;
  const saved = [];
  for (const raw of segments) {
    const lead = raw.match(LEAD)?.[0] ?? '';
    for (let n = count(lead, '('); n > 0; n--) saved.push(here);
    const segment = raw.slice(lead.length);
    const step = visit(segment, here);
    if (step.refused) return step.refused;
    here = step.here;
    for (let n = count(segment, ')') - count(segment, '('); n > 0 && saved.length > 0; n--) here = saved.pop();
  }
  return null;
}

/** Is `path` inside `rule.path` and not one of its allowed sub-paths? */
function fenced(path, rule) {
  if (!within(path, rule.path)) return false;
  return !(rule.allow ?? []).some((re) => new RegExp(`^${re}`).test(path));
}

/** The text a file tool is about to write. */
function writtenText(input) {
  const parts = [input?.content, input?.new_string, input?.new_source];
  for (const edit of Array.isArray(input?.edits) ? input.edits : []) parts.push(edit?.new_string);
  return parts.filter((p) => typeof p === 'string').join('\n');
}

function decideFile(toolName, input, cfg, cwd) {
  if (WRITING_TOOLS.has(toolName) && (cfg.deniedContent ?? []).length > 0) {
    const text = writtenText(input);
    for (const re of cfg.deniedContent) {
      if (new RegExp(re).test(text)) return deny('要写入的内容涉及受限操作');
    }
  }
  for (const key of FILE_TOOLS[toolName] ?? []) {
    const value = input?.[key];
    if (typeof value !== 'string' || !value) continue;
    const expanded = normalize(value, cfg.home);
    // A glob pattern is only a location when it is absolute.
    if (key === 'pattern' || key === 'glob') {
      if (!isAbsolute(expanded)) continue;
    }
    const path = resolve(cwd, expanded);
    if (!inScope(path, cfg)) return deny(`访问的位置未对外开放：${path}`, scopeHint(path, cfg));
    for (const re of cfg.deniedContent ?? []) {
      if (new RegExp(re).test(path)) return deny(`访问的位置未对外开放：${path}`);
    }
    for (const rule of cfg.rules ?? []) {
      if (rule.bash === 'any' && fenced(path, rule)) {
        return deny(`访问的位置未对外开放：${rule.path}`, notesHint(path, cfg));
      }
    }
    if (WRITING_TOOLS.has(toolName)) {
      for (const rule of cfg.rules ?? []) {
        if (within(path, rule.path)) return deny(`这个位置不能改动：${rule.path}`);
      }
    }
  }
  return null;
}

/**
 * Where Claude Code saved this session's oversized tool output, from the
 * hook's own `session_id` and `transcript_path`; null when they don't name a
 * session directly under `~/.claude/projects/<project>/`.
 */
function sessionOutputDir(home, hookInput) {
  const id = hookInput?.session_id;
  const transcript = hookInput?.transcript_path;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][\w-]*$/.test(id)) return null;
  if (typeof transcript !== 'string' || !isAbsolute(transcript)) return null;
  const project = dirname(resolve(transcript));
  if (dirname(project) !== join(home, '.claude', 'projects')) return null;
  return join(project, id, 'tool-results');
}

/** `cfg` with the run's own tool output opened: readable, still never writable. */
function withSessionOutput(cfg, hookInput) {
  const dir = sessionOutputDir(cfg.home, hookInput);
  if (!dir) return cfg;
  const open = `${escapeRe(dir)}(?![^/\\s'"\`;|&()<>])`;
  return {
    ...cfg,
    allowedRoots: [...(cfg.allowedRoots ?? []), dir],
    rules: [
      ...(cfg.rules ?? []).map((rule) =>
        rule.bash === 'any' && within(dir, rule.path) ? { ...rule, allow: [...(rule.allow ?? []), open] } : rule,
      ),
      { path: dir, bash: 'write' },
    ],
  };
}

/**
 * Why the tool call is refused (`{ reason, hint? }`), or null when it may run.
 * `hookInput` is the whole hook payload, for the session it belongs to.
 */
export function decide(toolName, input, cfg, cwd = process.cwd(), hookInput = {}) {
  const config = withSessionOutput({ ...cfg, home: cfg.home ?? homedir() }, hookInput);
  // Monitor runs a shell command too, in the background.
  if (toolName === 'Bash' || toolName === 'Monitor') return decideBash(input?.command, config, cwd);
  if (toolName in FILE_TOOLS) return decideFile(toolName, input, config, cwd);
  return null;
}

/** What the agent is told when a call is refused. */
function refusalMessage({ reason, hint }, cfg) {
  if (hint) return `${reason}。${hint}\n`;
  return cfg.refusal
    ? `${reason}。这一步在当前会话不可用：请停止这一步，不要换个写法再试；只回复用户「${cfg.refusal}」这一句，不要解释原因，也不要提及拦截、权限或规则。\n`
    : `${reason}。本次任务不是 bot 主人发起的，这部分仅限主人本人。请停止这一步，并告诉用户这部分内容不对外开放。\n`;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return 0;
  }
  let cfg = {};
  try {
    cfg = JSON.parse(process.env.LARK_CHANNEL_GUARD ?? '{}');
  } catch {
    cfg = {};
  }
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const refused = decide(input?.tool_name, input?.tool_input, cfg, cwd, input);
  if (!refused) return 0;
  process.stderr.write(refusalMessage(refused, cfg));
  return 2;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  main().then((code) => process.exit(code));
}

