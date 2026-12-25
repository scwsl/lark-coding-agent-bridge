// The SQL given to a read-only query script is data: the script itself refuses
// anything that writes (occam-common/sql_readonly.py). Judging that text with
// the shell rules only refuses queries by mistake, so `quietQueries` blanks it
// and leaves the rest of the command to the usual checks.
//
// The text may only be blanked when nothing on the line could run it, or run
// something else in the script's name. So this reads the whole line with its
// own strict scanner and gives up — the command stays as it is, checked in
// full — on any syntax or command it does not know. Giving up is always safe.

import { isAbsolute, resolve } from 'node:path';

const PREFIX_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', 'time', '{']);
const BLOCK_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', 'for']);
// Commands that only pass text on: none can run it or change what a later
// command name means.
const PASSES_DATA = new Set([
  'echo', 'printf', 'cat', 'tee', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'cut', 'sort', 'uniq', 'tr', 'wc', 'jq', 'paste',
  'column', 'date', 'sleep', 'mkdir', 'ls', 'wait', 'true', 'false', ':', '[', 'test', 'nl', 'rev', 'seq', 'basename', 'dirname',
  'comm', 'join', 'diff', 'rm', 'iconv', 'shift', 'return', 'break', 'continue', 'exit', 'done', 'fi', '}', 'esac',
  'local', 'read', 'set', 'for', 'cd', 'awk', 'sed',
]);
const PYTHON = /^(?:\/usr\/bin\/|\/opt\/homebrew\/bin\/)?python3$/;
const BASH = /^(?:\/bin\/)?bash$/;
// Python that could run text it is handed, or reach what does by another name.
const PYTHON_RUNS =
  /\b(?:system|popen\w*|exec\w*|eval|posix\w*|spawn\w*|fork\w*|subprocess|pty|ctypes|importlib|runpy|getattr|attrgetter|methodcaller|globals|locals|vars|builtins|pickle|marshal|multiprocessing|asyncio|code|codeop|modules)\b|__/i;
const AWK_RUNS = /\bsystem\b|\bgetline\b|\||@/;
// Names whose value changes which program runs, or how. zsh ties the lower-case
// arrays to the variables, and `functions[x]=` defines a function.
export const LIVE_NAME =
  /^(?:PATH|HOME|PWD|OLDPWD|ENV|CDPATH|FPATH|MODULE_PATH|ZDOTDIR|SHELL|SHELLOPTS|PAGER|EDITOR|VISUAL|TMPPREFIX|NULLCMD|READNULLCMD|BASH\w*|GIT_\w*|SSH_\w*|LARK\w*|PYTHON(?!UNBUFFERED$)\w*|NODE_\w*|DYLD_\w*|LD_\w*|PRODQ_\w*|KUBECONFIG|path|fpath|cdpath|module_path|functions|aliases|galiases|saliases|commands|builtins|options|dis_\w*|\w*_functions)$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)\+?=/;
const LOOKS_LIKE_SQL = /^[\s(]*(?:select|show|desc|describe|explain|with)\s/i;
// A place in the owner's home, or a way up to it: never hidden from the checks.
const NAMES_A_PLACE = /\/Users\/|\.\.\/|~\/|\.(?:claude|occam|lark-channel|agents|ssh|config|local)\b/;

const SEPARATORS = ['&&', '||', '|&', ';;', ';', '|', '&', '\n'];

/** `{ name }` of the live `$…` at `i`, `{ skip }` to pass it, or null when it is more than a plain value. */
function dollar(cmd, i) {
  const next = cmd[i + 1] ?? '';
  const simple = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\}|[0-9@*#?!-])/.exec(cmd.slice(i, i + 200));
  if (simple) return { end: i + simple[0].length, ref: simple[0] };
  if (next === '{') {
    const close = cmd.indexOf('}', i);
    const body = close === -1 ? '' : cmd.slice(i + 2, close);
    // `${x%.csv}`, `${x:-a}`; no assignment, no subscript or offset (both are
    // arithmetic, which can run what a value holds), nothing nested.
    if (!body || /[=[(`$'"\\{\n]|:(?![-+])/.test(body)) return null;
    return { end: close + 1, ref: cmd.slice(i, close + 1), dyn: true };
  }
  return next === '(' || next === '[' || next === "'" || next === '"' ? null : { end: i + 1, ref: '' };
}

/**
 * The commands of a shell line, in order: `{ words, before, depth, heredoc }`,
 * a word being `{ start, end, text, refs, odd }`. Null for anything this does
 * not read with certainty.
 */
export function scan(cmd) {
  const commands = [];
  const functions = new Set();
  const heredocs = [];
  const stack = [];
  let current = null;
  let word = null;
  let before = '';
  let redirect = null;
  const command = () => (current ??= (commands.push({ words: [], targets: [], before, depth: stack.length, after: '' }), commands.at(-1)));
  const begin = (i) => (word ??= { start: i, text: '', refs: [], odd: false });
  const endWord = (i) => {
    if (!word) return;
    word.end = i;
    const c = command();
    word.op = redirect;
    if (redirect === '<<') {
      heredocs.push({ command: c, end: word.text, quoted: /['"\\]/.test(cmd.slice(word.start, i)) });
    } else if (redirect) c.targets.push(word);
    else c.words.push(word);
    word = null;
    redirect = null;
  };
  const endCommand = (sep) => {
    if (current) current.after = sep;
    current = null;
    before = sep;
  };
  let i = 0;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === '\\') {
      if (cmd[i + 1] === undefined) return null;
      if (cmd[i + 1] !== '\n') begin(i).text += cmd[i + 1];
      i += 2;
    } else if (ch === "'") {
      const close = cmd.indexOf("'", i + 1);
      if (close === -1) return null;
      begin(i).text += cmd.slice(i + 1, close);
      i = close + 1;
    } else if (ch === '"') {
      const w = begin(i++);
      while (cmd[i] !== '"') {
        if (i >= cmd.length || cmd[i] === '`') return null;
        if (cmd[i] === '\\') {
          w.text += /["\\$`]/.test(cmd[i + 1] ?? '') ? cmd[i + 1] : cmd.slice(i, i + 2);
          i += 2;
        } else if (cmd[i] === '$' && cmd[i + 1] !== '"') {
          const d = cmd[i + 1] === "'" ? { end: i + 1, ref: '' } : dollar(cmd, i);
          if (!d) return null;
          w.text += cmd.slice(i, d.end);
          if (d.ref) w.refs.push(d.ref);
          if (d.dyn) w.odd = true;
          i = d.end;
        } else w.text += cmd[i++];
      }
      i++;
    } else if (ch === '$' && cmd[i + 1] === "'") {
      // `cut -d$'\t'`: ANSI-C quoting, a backslash escapes the quote.
      const m = /^\$'((?:[^'\\]|\\[\s\S])*)'/.exec(cmd.slice(i));
      if (!m) return null;
      const w = begin(i);
      w.text += m[1];
      w.odd = true;
      i += m[0].length;
    } else if (ch === '$' && cmd[i + 1] === '(') {
      if (cmd[i + 2] === '(') return null;
      const w = begin(i);
      w.text += '$()';
      w.refs.push('$()');
      w.odd = true;
      command();
      stack.push({ word, current, before, redirect });
      word = null;
      current = null;
      redirect = null;
      before = '(';
      i += 2;
    } else if (ch === '$') {
      const d = dollar(cmd, i);
      if (!d) return null;
      const w = begin(i);
      w.text += cmd.slice(i, d.end);
      if (d.ref) w.refs.push(d.ref);
      if (d.dyn) w.odd = true;
      i = d.end;
    } else if (ch === '`') {
      return null;
    } else if (ch === '#' && !word) {
      const eol = cmd.indexOf('\n', i);
      const text = cmd.slice(i, eol === -1 ? cmd.length : eol);
      if (/['"`\\;|&()<>$]/.test(text)) return null;
      i += text.length;
    } else if (ch === '(') {
      const def = word && !redirect && command().words.length === 0 && /^\(\s*\)\s*\{\s/.exec(cmd.slice(i));
      if (def) {
        if (!/^[A-Za-z_]\w*$/.test(cmd.slice(word.start, i))) return null;
        functions.add(word.text);
        commands.pop();
        word = null;
        current = null;
        before = '{';
        commands.push({ words: [], targets: [], before, depth: stack.length, after: '', block: true });
        i += def[0].length;
      } else {
        // A subshell only where a command may start: anywhere else `(` is a
        // glob qualifier, an array or something else that may run code.
        if (word || (current && !current.words.every((w) => PREFIX_WORDS.has(w.text)))) return null;
        if (redirect || /^\(\s*[()]/.test(cmd.slice(i))) return null;
        endCommand('(');
        stack.push(null);
        i++;
      }
    } else if (ch === ')') {
      if (stack.length === 0) return null;
      endWord(i);
      endCommand(')');
      const outer = stack.pop();
      if (outer) ({ word, current, before, redirect } = outer);
      i++;
    } else if (ch === '<' || ch === '>') {
      if (cmd[i + 1] === '(') return null;
      if (word && /^\d$/.test(cmd.slice(word.start, i))) word = null;
      else endWord(i);
      const op = /^(?:<<<|<<-|<<|<>|<&|<|>>\||>>|>\||>&|>)/.exec(cmd.slice(i))[0];
      if (redirect || op === '<<-' || op === '<>') return null;
      command();
      redirect = op === '<<' ? '<<' : op;
      i += op.length;
      if (op === '<<' && cmd[i] === '<') return null;
    } else if (ch === ' ' || ch === '\t') {
      if (word) endWord(i);
      i++;
    } else if (/\s/.test(ch) && ch !== '\n') {
      // Not a separator to the shell, though it looks like one.
      return null;
    } else if (ch === '&' && cmd[i + 1] === '>') {
      endWord(i++);
    } else {
      const sep = SEPARATORS.find((s) => cmd.startsWith(s, i));
      if (!sep) {
        begin(i).text += ch;
        i++;
        continue;
      }
      if (sep === ';;') return null;
      if (redirect && !word) return null;
      endWord(i);
      // A blank line, or a newline after `|` or `&&`, starts nothing new.
      if (current || sep !== '\n') endCommand(sep);
      i += sep.length;
      if (sep === '\n') {
        for (const doc of heredocs.splice(0)) {
          const close = new RegExp(`^${doc.end.replace(/[^\w]/g, '\\$&')}$`, 'm').exec(cmd.slice(i));
          if (!close || !/^[\w-]+$/.test(doc.end)) return null;
          const body = cmd.slice(i, i + close.index);
          if (!doc.quoted && /[$`\\]/.test(body)) return null;
          if (doc.command.heredoc) return null;
          doc.command.heredoc = { start: i, end: i + close.index };
          i += close.index + doc.end.length;
        }
      }
    }
  }
  if (redirect && !word) return null;
  endWord(cmd.length);
  endCommand('');
  return stack.length > 0 || heredocs.length > 0 ? null : { commands: commands.filter((c) => c.block || c.words.length > 0 || c.targets.length > 0), functions };
}

/** A command of `PASSES_DATA` in a form that cannot run what it is given. */
export function passesData(name, args) {
  const texts = args.map((w) => w.text);
  const plain = (w) => w.refs.every((ref) => /^\$[?#!]$/.test(ref));
  switch (name) {
    case 'awk': {
      let k = 0;
      while (/^-[Fv]/.test(texts[k] ?? '')) k += texts[k].length === 2 ? 2 : 1;
      // The program itself, spelled out on the line.
      return !texts[k]?.startsWith('-') && !!args[k] && args[k].refs.length === 0 && !AWK_RUNS.test(texts[k].replace(/\|\|/g, ''));
    }
    case 'sed':
      return !texts.some((t) => /^(?:-[a-zA-Z]*f|--)/.test(t));
    case 'sort':
      return !texts.some((t) => t.startsWith('--comp'));
    // Arithmetic runs a `$(…)` found inside a value (`a[$(…)]`): zsh does so
    // for `%d` and `-eq`, every shell for a count.
    case 'printf':
      return !!texts[0] && !texts[0].startsWith('-') && args[0].refs.length === 0 && (!/%[^%sb]*[a-rt-zA-Z]/.test(texts[0].replace(/%%|%-?\d*(?:\.\d+)?[sb]/g, '')) || args.every(plain));
    case '[':
    case 'test':
      return !texts.includes('-v') && (!texts.some((t) => /^-(?:eq|ne|lt|le|gt|ge)$/.test(t)) || args.every(plain));
    case 'shift':
    case 'return':
    case 'exit':
    case 'break':
    case 'continue':
      return args.every(plain);
    case 'set':
      return texts.every((t) => /^[-+][a-z]+$|^pipefail$/.test(t));
    case 'for':
      return /^[A-Za-z_]\w*$/.test(texts[0] ?? '') && !LIVE_NAME.test(texts[0]);
    case 'read':
      return texts.every((t) => /^(?:-[a-zA-Z]+|\w+|\W?)$/.test(t) && !LIVE_NAME.test(t));
    case 'local':
      return texts.every((t) => /^[A-Za-z_]\w*(?:=[\s\S]*)?$/.test(t) && !LIVE_NAME.test(t.replace(/=[\s\S]*/, '')));
    default:
      return true;
  }
}

/** Data values of a query script's arguments: the words holding SQL or Redis commands, and `--file`. */
function queryArgs(kind, args) {
  const data = [];
  let file = null;
  if (kind === 'yq') {
    const positional = [];
    for (let k = 0; k < args.length; k++) {
      if (args[k].text === '--out' || args[k].text === '--max') k++;
      else positional.push(args[k]);
    }
    if (positional[2]) data.push(positional[2]);
  } else {
    for (let k = 0; k < args.length; k++) {
      if (['-e', '--sql', '--cmd'].includes(args[k].text) && args[k + 1]) data.push(args[++k]);
      else if (args[k].text === '--file' && args[k + 1]) file = args[++k];
    }
  }
  return { data, file };
}

/**
 * `cmd` with the SQL given to the trusted query scripts blanked, or `cmd`
 * itself when that is not certain to be safe. `tools` are the scripts
 * (`{ path, kind }`), `vars` the plain-path variables of the line.
 */
export function quietQueries(cmd, { tools = [], home, cwd, vars = new Map() }) {
  if (!tools.some((t) => cmd.includes(t.path.split('/').pop()))) return cmd;
  const line = scan(cmd);
  if (!line) return cmd;
  const { commands, functions } = line;
  const value = (w) => w.text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (ref, a, b) => vars.get(a ?? b) ?? ref);
  if ([...functions].some((f) => PASSES_DATA.has(f) || LIVE_NAME.test(f) || ['bash', 'python3', 'timeout'].includes(f))) return cmd;

  const cds = commands.filter((c) => c.words.some((w) => w.text === 'cd' || w.text === 'pushd' || w.text === 'popd'));
  const inBlock = (c) => c.depth > 0 || commands.slice(0, commands.indexOf(c) + 1).some((x) => x.block || BLOCK_WORDS.has(x.words[0]?.text));
  /** The absolute path `text` names when command `c` runs, or null when that depends. */
  const at = (text, c) => {
    if (text.includes('$')) return null;
    if (isAbsolute(text)) return resolve(text);
    if (cds.length === 0) return cwd ? resolve(cwd, text) : null;
    const index = commands.indexOf(c);
    const cd = cds.filter((x) => commands.indexOf(x) < index).pop();
    if (!cd || inBlock(cd) || (cds.length > 1 && inBlock(c))) return null;
    const dir = value(cd.words[1] ?? { text: '' });
    if (cd.words[0].text !== 'cd' || cd.words.length !== 2 || !isAbsolute(dir) || dir.includes('$')) return null;
    if (cd.after === '|' || cd.after === '|&' || cd.after === '&' || cd.before === '|') return null;
    const always = ['', ';', '\n', '&'].includes(cd.before);
    const chained = commands.slice(commands.indexOf(cd) + 1, index + 1).every((x) => x.before === '&&');
    return always || chained ? resolve(dir, text) : null;
  };

  const blank = [];
  const files = [];
  const values = [];
  let trusted = false;
  for (const c of commands) {
    const words = [...c.words];
    while (words[0] && PREFIX_WORDS.has(words[0].text)) words.shift();
    while (words[0] && ASSIGNMENT.test(words[0].text)) {
      const w = words.shift();
      if (LIVE_NAME.test(ASSIGNMENT.exec(w.text)[1])) return cmd;
      values.push(w);
    }
    // `/usr/bin/time -p timeout 140`
    while (words[0]?.text === '/usr/bin/time' || words[0]?.text === 'timeout') {
      const limited = words.shift().text === 'timeout';
      while (words[0] && (/^-[a-z]$/.test(words[0].text) || (limited && /^[\d.]+[smh]?$/.test(words[0].text)))) words.shift();
    }
    const [verb, ...args] = words;
    if (!verb) continue;
    const name = verb.text;
    if (functions.has(name)) {
      values.push(...args);
      continue;
    }
    if (BASH.test(name) || PYTHON.test(name)) {
      let k = 0;
      while (PYTHON.test(name) && args[k] && /^-[IuBsE]+$/.test(args[k].text)) k++;
      const script = args[k] && !args[k].text.startsWith('-') ? at(value(args[k]), c) : null;
      const tool = script && tools.find((t) => t.path === script);
      if (tool && (tool.kind === 'yq') === PYTHON.test(name)) {
        trusted = true;
        const { data, file } = queryArgs(tool.kind, args.slice(k + 1));
        blank.push(...data);
        if (file) files.push(value(file));
        continue;
      }
      // Python that only reshapes the result.
      const inline = PYTHON.test(name) && args[k]?.text === '-c' ? args[k + 1] : null;
      const piped = PYTHON.test(name) && c.heredoc && (!args[k] || args[k].text === '-') && !c.targets.some((t) => t.op.startsWith('<'));
      if (inline ? inline.refs.length > 0 || PYTHON_RUNS.test(inline.text) : !piped || PYTHON_RUNS.test(cmd.slice(c.heredoc.start, c.heredoc.end))) return cmd;
      continue;
    }
    if (!PASSES_DATA.has(name)) return cmd;
    if (!passesData(name, args)) return cmd;
  }
  if (!trusted) return cmd;

  // On such a line a query kept in a variable, or handed to a function, is data as well.
  blank.push(...values.filter((w) => LOOKS_LIKE_SQL.test(w.text.replace(ASSIGNMENT, ''))));
  const hidden = (text) => !NAMES_A_PLACE.test(text) && !text.includes(home);
  const spans = blank.filter((w) => !w.odd && hidden(w.text)).map((w) => {
    const raw = cmd.slice(w.start, w.end);
    const lead = values.includes(w) ? (ASSIGNMENT.exec(raw)?.[0] ?? '') : '';
    const quoted = `${lead}"${w.refs.join(' ')}"`;
    return raw.length < quoted.length ? null : { start: w.start, end: w.end, text: quoted.padEnd(raw.length) };
  });
  for (const c of commands) {
    // `cat > q.sql <<'EOF' … EOF; prodq.sh … --file q.sql`
    const target = c.targets.length === 1 ? value(c.targets[0]) : '';
    if (!c.heredoc || c.words.length !== 1 || c.words[0].text !== 'cat' || !target.endsWith('.sql') || !files.includes(target)) continue;
    const body = cmd.slice(c.heredoc.start, c.heredoc.end);
    if (hidden(body)) spans.push({ ...c.heredoc, text: body.replace(/[^\n]/g, ' ') });
  }
  let out = cmd;
  for (const s of spans.filter(Boolean).sort((a, b) => b.start - a.start)) out = out.slice(0, s.start) + s.text + out.slice(s.end);
  return out;
}
