// The knowledge notes tree holds open layers (`global/` …) next to closed ones
// (`global-owner/`, other chats). `cd <notes>; grep x global/a.md` and
// `N=<notes>; cat $N/global/a.md` read open notes only, but name the root on
// the way. `spellNotes` writes such a line out with full paths, for the usual
// checks to judge. Anything it cannot place for certain leaves the command as
// it is, and naming the root is refused as before.

import { LIVE_NAME, passesData, scan } from './guard-query-tools.mjs';

const SIMPLE_REF = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/;
const nameOf = (ref) => {
  const m = SIMPLE_REF.exec(ref);
  return m ? (m[1] ?? m[2]) : null;
};
const ASSIGNMENT = /^([A-Za-z_]\w*)=/;
const SETS = /^([A-Za-z_]\w*)(?:\[[^=]*\])?\+?=/;
// Names the shell itself writes to: `$_` is the last argument of the previous command.
const SHELL_NAME = /^(?:_|match|mbegin|mend|reply|argv|status|pipestatus|dirstack|LC_\w+|[A-Z]{3,})$/;
const ownName = (name) => /^[A-Za-z_]\w*$/.test(name) && !LIVE_NAME.test(name) && !SHELL_NAME.test(name);

// Commands that read only the files they are given, or stdin (`operands`).
const READERS = new Set([
  ...['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'sed', 'awk', 'wc', 'cut', 'uniq', 'nl', 'ls'],
  ...['tr', 'echo', 'printf', 'true', 'exit', 'which', 'for', 'done'],
]);
const LEADS = new Set(['do', '{', '!', 'time']);
const KEYWORDS = new Set([...LEADS, 'if', 'then', 'else', 'elif', 'while', 'until']);
const LOOPS = new Set(['for', 'while', 'until', 'repeat']);
const NEEDS_RAW = new Set([...KEYWORDS, ...LOOPS, 'done', 'fi', 'end', '}']);
// Other ways to give a name a value, or a command another meaning.
const REBINDS =
  /^(?:read|local|export|declare|typeset|readonly|integer|float|let|unset|setopt|unsetopt|set|shift|eval|source|\.|mapfile|readarray|getopts|vared|print|alias|unalias|hash|trap|functions|autoload|emulate|zmodload|enable|disable|coproc|foreach|select|function|case|strftime|sysread|zstat|zparseopts|zformat|zregexparse|builtin|exec)$/;

const GREP_LONG = /^--(?:include|exclude|exclude-dir|color|colour)=[^/]*$/;
// `10,20p`, `/from/,/to/p`; `s#a#b#g`. An escaped delimiter reads differently, so neither has one.
const SED_REGION = String.raw`(?:\d+|/(?:[^/\\\n]|\\[^/\n])*/)`;
const SED_PRINT = new RegExp(`^(?:${SED_REGION}(?:,(?:\\$|${SED_REGION}))?[pdq](?:;|$))+$`);
const SED_REPLACE = /^s([#|,/])(?:(?!\1|\\\1).)*\1(?:(?!\1|\\\1).)*\1g?$/;
const PLAIN_PATH = /^[\p{L}\p{N}_./*?-]+$/u;

/** The part of a word outside quotes: only there do `*`, `~`, `{a,b}` expand. */
const bare = (raw) => raw.replace(/'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]/g, '');
/** Never leaves the directory it starts in: no `..`, no hidden name. */
const staysInside = (path) => PLAIN_PATH.test(path) && !/(?:^|\/)\./.test(path) && !path.includes('..');

export function spellNotes(cmd, { rootPattern, open }) {
  const root = new RegExp(rootPattern).exec(cmd)?.[0];
  const line = root ? scan(cmd) : null;
  if (!line || line.functions.size > 0 || line.commands.some((c) => c.heredoc)) return cmd;
  const { commands } = line;
  const raw = (w) => cmd.slice(w.start, w.end);
  const live = (w) => bare(raw(w)).replace(/\$\{\w+\}/g, '');

  const isOpen = (path) => open.some((re) => new RegExp(`^${re}`).test(path));
  /** The full path of a relative one that stays in an open layer, or null. */
  const place = (path) => (staysInside(path) && !/^[^/]*[*?]/.test(path) && isOpen(`${root}/${path}`) ? `${root}/${path}` : null);
  const edits = [];
  const replace = (w, text) => edits.push({ start: w.start, end: w.end, text });

  // Every name the line sets, so that `$N` and `$f` have one known meaning. A
  // loop variable has it only up to the `done` of its loop.
  const sets = new Map();
  const note = (name, value) => sets.set(name, [...(sets.get(name) ?? []), value]);
  const loopsOpen = [];
  for (const [index, c] of commands.entries()) {
    if (c.words.some((w) => REBINDS.test(w.text))) return cmd;
    if (c.words.some((w) => w.text === 'printf') && c.words.some((w) => w.text.startsWith('-v'))) return cmd;
    let k = 0;
    for (; KEYWORDS.has(c.words[k]?.text); k++) {
      if (raw(c.words[k]) !== c.words[k].text) return cmd;
      if (LOOPS.has(c.words[k].text)) loopsOpen.push({});
    }
    const [head, name, , ...values] = c.words.slice(k);
    if (head && NEEDS_RAW.has(head.text) && raw(head) !== head.text) return cmd;
    if (head?.text === 'for') {
      if (c.words[k + 2]?.text !== 'in' || values.length === 0 || !ownName(name.text)) return cmd;
      const loop = { values, from: index, to: index };
      note(name.text, { loop });
      loopsOpen.push(loop);
    } else if (LOOPS.has(head?.text)) loopsOpen.push({});
    else if (head?.text === 'done') (loopsOpen.pop() ?? {}).to = index;
    for (const w of c.words) {
      const set = SETS.exec(w.text)?.[1];
      if (!set) continue;
      const alone = c.words.length === 1 && c.targets.length === 0 && c.depth === 0 && w.refs.length === 0 && ownName(set);
      note(set, alone && w.text.replace(ASSIGNMENT, '').replace(/\/$/, '') === root ? { root: w } : {});
    }
  }
  // A loop written without `do … done` would shift which `done` ends which.
  if (loopsOpen.length > 0) return cmd;

  const isRootVar = (ref) => {
    const values = sets.get(nameOf(ref)) ?? [];
    return values.length === 1 && !!values[0].root;
  };
  /** Is `$name` at command `index` always a file or directory of an open layer? */
  const isOpenLoop = (name, index) => {
    const values = sets.get(name) ?? [];
    return (
      values.some((s) => s.loop && s.loop.from < index && index < s.loop.to) &&
      values.every((s) => s.loop?.values.every((w) => w.refs.length === 0 && place(w.text) && /^[^/]+\/.*[^./]$/.test(w.text)))
    );
  };

  const cds = commands.filter((c) => c.words.some((w) => /^(?:cd|pushd|popd|chdir)$/.test(w.text)));
  const goesToRoot = (w) => !!w && (w.text.replace(/\/$/, '') === root || (w.refs.length === 1 && w.text === w.refs[0] && isRootVar(w.text)));
  const cd = cds.find((c) => goesToRoot(c.words[1]));
  const cdAt = cd ? commands.indexOf(cd) : Infinity;
  if (cd) {
    const inBlock = cd.depth > 0 || commands.slice(0, cdAt).some((c) => c.block || NEEDS_RAW.has(c.words[0]?.text));
    if (cds.length > 1 || cd.words.length !== 2 || cd.words[0].text !== 'cd' || inBlock) return cmd;
    if (cd.targets.some((t) => t.text !== '/dev/null') || /^(?:\|&?|&)$/.test(cd.after) || /^\|&?$/.test(cd.before)) return cmd;
    replace(cd.words[1], '/tmp');
  }

  /** The full path to check for a word naming an open note; null when it does not. */
  const spelled = (w, index) => {
    if (w.odd || /[{}[\]~^=#]/.test(live(w))) return null;
    let rest = w.text.replace(/^\.\//, '');
    let refs = w.refs;
    let known = index > cdAt;
    if (refs.length > 0 && rest.startsWith(`${refs[0]}/`) && isRootVar(refs[0])) {
      rest = rest.slice(refs[0].length + 1);
      refs = refs.slice(1);
      known = true;
    } else if (rest.startsWith(`${root}/`)) {
      rest = rest.slice(root.length + 1);
      known = true;
    }
    if (!known) return null;
    if (refs.length === 0) return place(rest);
    // `$f`, `$N/$f.md`, `$f/*.md`
    if (refs.length > 1 || !rest.startsWith(refs[0]) || !isOpenLoop(nameOf(refs[0]), index)) return null;
    const tail = rest.slice(refs[0].length);
    return /^(?:\.md|\/[\w*][\w.*-]*)?$/.test(tail) && !tail.includes('..') ? `${root}/global/x${tail}` : null;
  };

  const namesRoot = (w) =>
    w.text.includes(root) || w.refs.some((r) => (nameOf(r) ? sets.get(nameOf(r))?.some((s) => s.root) : /[A-Za-z_]/.test(r)));

  for (const [index, c] of commands.entries()) {
    if (c === cd) continue;
    const known = new Set();
    const isSed = c.words.some((w) => w.text === 'sed');
    for (const w of [...c.words, ...c.targets]) {
      if (!namesRoot(w)) continue;
      const full = spelled(w, index);
      if (sets.get(SETS.exec(w.text)?.[1])?.some((s) => s.root === w)) replace(w, `${ASSIGNMENT.exec(w.text)[0]}/tmp`);
      else if (full) replace(w, full);
      // `sed "s#$N/##"` only shortens what is printed.
      else if (isSed && cutsRoot(w, root, isRootVar)) replace(w, "'s#x##'");
      else return cmd;
      known.add(w);
    }
    if (index < cdAt) continue;

    // From here on the shell stands in the notes root: every command must read
    // only what it names, and name only what is open.
    const words = [...c.words];
    while (LEADS.has(words[0]?.text)) words.shift();
    if (words.length === 0 && c.targets.length === 0) continue;
    if (words.length === 1 && known.has(words[0]) && SETS.test(words[0].text)) continue;
    const [verb, ...args] = words;
    if (!verb || verb.refs.length > 0) return cmd;
    if (c.targets.some((t) => t.text !== '/dev/null' && !(t.op === '>&' && /^[12]$/.test(t.text)))) return cmd;
    const name = verb.text;
    if (name !== 'kbq' && (!READERS.has(name) || !passesData(name, args))) return cmd;
    const named = name === 'kbq' ? [] : operands(name, args);
    if (!named) return cmd;
    for (const w of args) {
      if (known.has(w)) continue;
      const full = named.includes(w) || name === 'for' ? spelled(w, index) : null;
      if (full) replace(w, full);
      else if (named.includes(w)) {
        // A full path outside the notes is for the usual checks.
        if (w.refs.length > 0 || !w.text.startsWith('/') || /[*?[{]|\.\./.test(w.text)) return cmd;
      } else if (/[*?[{~^]|^=/.test(live(w))) return cmd; // may expand to names in the root
    }
  }

  return edits.sort((a, b) => b.start - a.start).reduce((out, e) => out.slice(0, e.start) + e.text + out.slice(e.end), cmd);
}

/** `s#^<root>/##`, and nothing else a sed script could do. */
function cutsRoot(w, root, isRootVar) {
  if (w.refs.some((r) => !isRootVar(r))) return false;
  const text = w.refs.reduce((t, r) => t.replace(r, root), w.text).replace(/g$/, '');
  return ['#', '|', ','].some((d) => text === `s${d}${root}/${d}${d}` || text === `s${d}^${root}/${d}${d}`);
}

/**
 * The words of `args` that name files; null when the command would read its
 * directory, take a file through an option, or cannot be told.
 */
function operands(name, args) {
  if (['echo', 'printf', 'true', 'tr', 'done', 'exit', 'which', 'for'].includes(name)) return [];
  if (name === 'awk') {
    if (args.some((w) => /ARG[VC]/.test(w.text))) return null;
    let k = 0;
    while (/^-[Fv]/.test(args[k]?.text ?? '')) k += args[k].text.length === 2 ? 2 : 1;
    return args.slice(k + 1);
  }
  const kind = /grep$/.test(name) ? 'grep' : name;
  // Options whose value is the next word, and the ones known to read nothing else.
  const valued = { grep: /[emABC]$/, sed: /e$/, head: /[nc]$/, tail: /[nc]$/, cut: /^-[dcfb]$/ }[kind];
  const allowed =
    {
      grep: /^-(?:[EFGPivclnohHqswxraIR]*(?:e|[mABC]\d*)?|\d+)$/,
      sed: /^-[nEr]*e?$/,
      head: /^-(?:q?[nc]?\d*)$/,
      tail: /^-(?:q?[nc]?\d*)$/,
      cut: /^-(?:[dcfb].*|[sn])$/,
    }[kind] ?? /^-[a-zA-Z]+$/;
  const named = [];
  const scripts = [];
  let walks = name === 'ls';
  for (let k = 0; k < args.length; k++) {
    const text = args[k].text;
    if (!text.startsWith('-') || text === '-') {
      named.push(args[k]);
      continue;
    }
    if (args[k].refs.length > 0) return null;
    if (kind === 'grep' && GREP_LONG.test(text)) continue;
    if (!allowed.test(text)) return null;
    if (kind === 'grep' && /[rR]/.test(text)) walks = true;
    if (!valued?.test(text)) continue;
    // After a file name, some versions take an option and its value for files too.
    const value = args[++k];
    if (!value || named.length > 0) return null;
    if (text.endsWith('e')) scripts.push(value);
    else if (kind !== 'cut' && !/^[-+]?\d+$/.test(value.text)) return null;
  }
  if ((kind === 'grep' || kind === 'sed') && scripts.length === 0) {
    if (named.length === 0) return null;
    scripts.push(named.shift());
  }
  if (kind === 'sed' && scripts.some((w) => w.refs.length > 1 || !(SED_PRINT.test(w.text) || SED_REPLACE.test(w.text)))) return null;
  // The second name of `uniq` is written to.
  if (kind === 'uniq' && named.length > 1) return null;
  return walks && named.length === 0 ? null : named;
}
