import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The words knowledge retrieval matches on, and the synonyms that widen a
 * question's words before matching — shared by the note ranking and the
 * entry ranking (`./relevance`, `./snippets`).
 */

const ASCII_STOP = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'not', 'but', 'you', 'can', 'all', 'any',
  'http', 'https', 'www', 'com', 'md', 'json', 'true', 'false', 'null', 'ok',
]);

/** Chinese pairs that are grammar, not topic: they match everywhere and say nothing. */
const CJK_STOP = new Set(
  (
    '一下 一个 一些 一直 一样 这个 那个 这些 那些 这样 那样 这里 那里 什么 为什 怎么 怎样 有没 没有 可以 帮我 帮忙 看下 看一 看看 ' +
    '我们 你们 他们 现在 还有 已经 是不 不是 就是 然后 如果 因为 所以 但是 以及 还是 或者 的话 之前 之后 时候 需要 应该 能不 不能 ' +
    '下这 个问 问题 是什 么样 了吗 好的 谢谢 收到 我的 你的 一般 其实 比较 非常 直接 下吧 下看 么回 回事 哪个 在哪 哪里 哪些 个平 这台 那台'
  ).split(' '),
);

/**
 * Words to match on: Latin / digit tokens (and their parts, so `antelope:deploy`
 * also matches `deploy`) and Chinese character pairs — Chinese has no spaces,
 * and pairs catch most words without a dictionary.
 */
export function terms(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  for (const token of lower.match(/[a-z0-9][a-z0-9_.:\-]*[a-z0-9]|[a-z0-9]/g) ?? []) {
    const parts = token.split(/[_.:\-]+/);
    for (const word of parts.length > 1 ? [token, ...parts] : [token]) {
      if (word.length < 2 || ASCII_STOP.has(word) || /^\d{1,2}$/.test(word)) continue;
      out.push(word);
    }
  }
  for (const run of lower.match(/[㐀-鿿]{2,}/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) {
      const pair = run.slice(i, i + 2);
      if (!CJK_STOP.has(pair)) out.push(pair);
    }
  }
  return out;
}

/** A question's words and how much each counts: its own words 1, words a synonym brought in less. */
export type QueryWeights = ReadonlyMap<string, number>;

/** A synonym's words count this much against the question's own. */
const SYNONYM_WEIGHT = 0.6;

/**
 * Words people use for the same thing. One group per line; the nightly
 * 课堂精练 adds groups in `notes/global/_synonyms.txt` (same format: members
 * separated by `/`), merged with these.
 */
export const SEED_SYNONYMS: readonly (readonly string[])[] = [
  ['充电桩', '桩', 'evc', 'ev charger', 'charger', '充电器'],
  ['削峰', 'peak shaving', '需量'],
  ['逆变器', 'inv', 'inverter', 'pcs'],
  ['电池', 'bat', 'battery', 'bms', '电芯'],
  ['光伏', 'pv', 'solar', '太阳能'],
  ['电网', 'grid', '市电'],
  ['离网', 'off-grid', 'offgrid', 'eps', '备电'],
  ['储能', 'ess', 'storage'],
  ['固件', 'firmware', 'ota', '升级'],
  ['日志', 'efk', 'kibana', 'log', 'logs'],
  ['告警', 'alert', 'alerts', 'alarm', '报警'],
  ['监控', 'grafana', 'prometheus', '面板', 'dashboard'],
  ['定时任务', 'cron', 'xxl-job', '调度'],
  ['数据库', 'mysql', 'db', '查库'],
  ['时序库', 'tdengine', 'td'],
  ['生产', 'prod', '线上', 'production'],
  ['测试环境', 'staging', '预发'],
  ['发布', 'deploy', '部署', '上线'],
  ['抓包', 'tcpdump', 'pcap', '报文'],
  ['工单', 'jira', '单子'],
  ['账号', '账户', 'account'],
  ['电站', '站点', 'site'],
  ['安装商', 'installer'],
  ['经销商', 'dealer', 'distributor'],
  ['租户', 'tenant'],
  ['指令', 'command', '命令', '下发'],
  ['重启', 'restart', 'reboot'],
  ['校时', 'synctime', '时钟', 'rtc'],
  ['在线', 'online'],
  ['离线', 'offline', '掉线', '下线'],
  ['遥测', 'telemetry', '运行数据'],
  ['配置', 'config', 'setconfig'],
  ['电价', 'tariff', 'price', '分时电价'],
  ['虚拟电厂', 'vpp'],
  ['老平台', 'cloud 6.1', 'cloud61', 'alphacloud', '6.1'],
  ['新平台', 'antelope'],
  ['澳洲', 'aus', 'au', '澳大利亚'],
  ['欧洲', 'eur', 'eu'],
  ['东南亚', 'sea', '新加坡'],
  ['南通', 'nantong', 'k3s'],
  ['消息队列', 'kafka', 'mq'],
  ['缓存', 'redis'],
  ['权限', 'rbac', 'permission', '授权'],
  ['机器人', 'bot', 'bridge'],
  ['a股', '股票', '选股', '量化', 'a-share'],
];

/** Groups in effect: the seed list plus the knowledge base's own file, re-read when it changes. */
export async function loadSynonyms(knowledgeDir: string): Promise<readonly (readonly string[])[]> {
  const path = join(knowledgeDir, 'notes', 'global', '_synonyms.txt');
  try {
    const info = await stat(path);
    if (fileCache?.path === path && fileCache.mtimeMs === info.mtimeMs && fileCache.size === info.size) return fileCache.groups;
    const groups = [...SEED_SYNONYMS, ...parseSynonyms(await readFile(path, 'utf8'))];
    fileCache = { path, mtimeMs: info.mtimeMs, size: info.size, groups };
    return groups;
  } catch {
    return SEED_SYNONYMS;
  }
}

let fileCache: { path: string; mtimeMs: number; size: number; groups: readonly (readonly string[])[] } | undefined;

/** `a / b / c` per line; `#` starts a comment. Groups with fewer than two members are dropped. */
export function parseSynonyms(text: string): string[][] {
  const out: string[][] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const members = line
      .split(/\s*[/／|｜、,，]\s*/)
      .map((member) => member.trim().toLowerCase())
      .filter(Boolean);
    if (members.length >= 2) out.push([...new Set(members)]);
  }
  return out;
}

/**
 * A question's words with their weights: its own words count 1; the other
 * members of a synonym group one of its words belongs to count less; a frame
 * written `04 帧` also counts as `0x04`.
 */
export function queryWeights(text: string, synonyms: readonly (readonly string[])[] = SEED_SYNONYMS): Map<string, number> {
  const out = new Map<string, number>();
  for (const term of terms(text)) out.set(term, 1);
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(/(?<![0-9a-z])(?:0x)?([0-9a-f]{2})\s*(?:帧|包|报文)/g)) {
    out.set(`0x${match[1]}`, 1);
  }
  for (const group of synonyms) {
    if (!group.some((member) => mentions(lower, member))) continue;
    for (const member of group) {
      for (const term of terms(member)) {
        if ((out.get(term) ?? 0) < SYNONYM_WEIGHT) out.set(term, SYNONYM_WEIGHT);
      }
    }
  }
  return out;
}

/** Whether `lower` says `member`: Chinese anywhere, Latin as a whole word. */
function mentions(lower: string, member: string): boolean {
  if (!member) return false;
  if (/[㐀-鿿]/.test(member)) return lower.includes(member);
  const escaped = member.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(lower);
}
