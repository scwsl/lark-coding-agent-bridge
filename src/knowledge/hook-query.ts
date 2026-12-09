/**
 * What to search the knowledge base with after one tool call of a turn (the
 * PostToolUse hook): the turn's first search used the message; the work
 * itself turns up what the message never said — a device's SN, a frame, a
 * Jira key, a script, an error the tool returned, the skill being opened.
 *
 * Most tool calls are plumbing (`ls`, `cat`, `git status`) and carry none of
 * that: they search nothing, so the agent is not handed noise mid-turn.
 */

export interface HookQuery {
  query: string;
  /** The skill the call opened (the Skill tool, or reading a SKILL.md): its bound knowledge comes along. */
  skill?: string;
}

/** Tool calls on these paths read knowledge already: nothing to add. */
const KNOWLEDGE_PATH = /\/knowledge\/notes\/|\/\.lark-channel\/profiles\/[^/]+\/knowledge\//;

const SHELL_WORDS = new Set(
  (
    'cd ls cat grep egrep rg sed awk head tail echo printf python python3 node npx pnpm npm git rm mv cp mkdir touch jq curl xargs wc sort uniq ' +
    'find true false dev null tmp users user home desktop coding lark tee bash zsh sh env export set then else fi do done for while if in ' +
    'sleep kill time date tr cut less more test exit return local readonly source eval exec sudo chmod chown ln which type'
  ).split(' '),
);

const MAX_QUERY_CHARS = 600;

export function hookQuery(tool: string, input: Record<string, unknown>, response?: unknown): HookQuery | undefined {
  if (tool === 'Skill') {
    const skill = str(input.skill) ?? str(input.command) ?? str(input.name);
    return skill ? { query: words(skill), skill } : undefined;
  }
  if (tool === 'Read') {
    const path = str(input.file_path) ?? '';
    const skillDir = /\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
    if (skillDir && !KNOWLEDGE_PATH.test(path)) return { query: words(skillDir), skill: skillDir };
    return undefined;
  }
  if (tool === 'Grep') {
    const path = str(input.path) ?? '';
    if (KNOWLEDGE_PATH.test(path)) return undefined;
    const pattern = str(input.pattern) ?? '';
    const query = pattern.replace(/\\[bdswBDSW]|[\\^$.*+?()[\]{}|]/g, ' ').trim();
    return query.length >= 2 ? { query: query.slice(0, MAX_QUERY_CHARS) } : undefined;
  }
  if (tool === 'Bash') {
    const command = str(input.command) ?? '';
    if (KNOWLEDGE_PATH.test(command)) return undefined;
    const found = [...entities(command), ...errorLines(response)];
    if (found.length === 0) return undefined;
    return { query: [...new Set(found)].join(' ').slice(0, MAX_QUERY_CHARS) };
  }
  return undefined;
}

/**
 * The things in a shell command worth looking up: device SNs, frame codes,
 * Jira keys, the scripts it runs (a skill's script names its job), SQL
 * tables, Antelope services and regions.
 */
export function entities(command: string): string[] {
  const out: string[] = [];
  const add = (items: Iterable<string>) => {
    for (const item of items) if (item) out.push(item);
  };
  add(command.match(/\b[A-Z]{2,4}\d{6,}[A-Z0-9]*\b/g) ?? []); // device SN
  add(command.match(/\b0x[0-9a-fA-F]{2}\b/g) ?? []);
  add(command.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? []); // Jira key
  add([...command.matchAll(/([A-Za-z0-9_-]+)\.(?:sh|py|mjs|ts)\b/g)].map((m) => m[1]!.replace(/[_-]+/g, ' ')));
  add([...command.matchAll(/\b(?:from|join|update|into|table)\s+`?([a-z_][a-z0-9_.]{2,})`?/gi)].map((m) => m[1]!));
  add(command.match(/\bantelope-[a-z0-9-]{3,}\b/g) ?? []);
  add(command.match(/\b(?:prod|staging)-(?:sea|eur|aus)\b/g) ?? []);
  add(command.match(/\b(?:lark-cli|kubectl|helm|az)\s+[a-z+-]+(?:\s+[a-z+-]+)?/g)?.map((m) => m.replace(/\+/g, ' ')) ?? []);
  return out.filter((item) => !SHELL_WORDS.has(item.toLowerCase()));
}

/** Lines of a tool's output that say something failed: the error's words find the note about it. */
export function errorLines(response: unknown): string[] {
  const text = responseText(response);
  if (!text) return [];
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= 6 && /(error|exception|denied|refused|failed|not found|timeout|失败|异常|报错|拒绝|不存在|超时|code["=: ]+\d{3,})/i.test(line));
  return lines.slice(0, 3).map((line) => line.slice(0, 160));
}

function responseText(response: unknown): string {
  if (typeof response === 'string') return response.slice(0, 8_000);
  if (response && typeof response === 'object') {
    const record = response as Record<string, unknown>;
    const parts = [record.stderr, record.stdout, record.error, record.content].filter((part): part is string => typeof part === 'string');
    return parts.join('\n').slice(0, 8_000);
  }
  return '';
}

/** `antelope:tcpdump`, `antelope-tcpdump` → `antelope tcpdump`. */
function words(name: string): string {
  return name.replace(/[:_-]+/g, ' ').trim();
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
