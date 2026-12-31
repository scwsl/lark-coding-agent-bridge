// 收尾检查的规则（纯函数，bin/reply-check-hook.mjs 调用）：一轮要结束时，把最终回复
// 和这个会话里真实做过的查询比对，挑出反复犯过的五类错。只看文字和工具记录，不调模型。
//
// 宁可漏不可滥：每条规则都要求「说了这种话」并且「查询记录或回复里找不到依据」，
// 回复里已经写明范围、标了【猜测】的一律放过。

/** 去掉代码块、引用、链接地址和给 bridge 的标记：那些不是我下的结论。 */
export function prose(reply) {
  return reply
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    .replace(/「[^」]*」|“[^”]*”/g, '「」')
    .replace(/\*\*|`/g, '');
}

const sentences = (text) =>
  text
    .split(/[。！？；\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);

const HEDGED = /猜测|推测|可能|也许|疑似|未核实|未证实|没核实|待确认|待核实|不能确定|不确定|没查到|未查|没查|尚未|假设|如果|是否/;

/** 查询命令碰到了哪些数据源。 */
const SOURCES = [
  ['新平台库', /prodq\.sh\s+(?!nt\b)\S+\s+(?:mysql|td|redis)|antelope_(?:telemetry|asset|global|support|user)|device_commander/i],
  ['新平台日志', /efk-(?:prod|staging)|efk\.sh|es\.sh|gq\.py\s+es|discover-observability/i],
  ['老平台 6.1 日志', /efk61|efk-eur-61|efk\.alphaess\.com/i],
  ['老平台 6.1 业务库', /yq\.py|yearning|alphacloud_|ess_system|ess_fault/i],
  ['老平台历史归档', /tdarchive|td-archive|sys_coldata/i],
  ['南通', /prodq\.sh\s+nt\b|yq\.py\s+NT\b|mes\.alphaess|k3s-nantong/i],
];

export function sourcesQueried(commands) {
  const text = commands.join('\n');
  return SOURCES.filter(([, re]) => re.test(text)).map(([name]) => name);
}

const ABSENT = /查不到|没有(?:任何)?(?:查到|找到)?[^，,改动留下]{0,8}(?:记录|数据|日志|上报)|从未(?:上报|连接|连过|登录|发过|出现)|从来没有?(?:上报|连接|连过|登录|发过|出现)|没(?:有)?(?:连过|发过|上报过|登录过)/;
const PLATFORM_WIDE = /全平台|所有平台|所有环境|各平台|各区|三区|老平台|6\.1|历史(?:数据|记录|遥测)|从未|从来|没(?:有)?(?:连过|发过|上报过|登录过)/;

function checkAbsence(text, ctx) {
  const queried = sourcesQueried(ctx.commands);
  if (queried.length === 0) return undefined;
  if (queried.some((s) => s.startsWith('老平台'))) return undefined;
  const hit = sentences(text).find((s) => ABSENT.test(s) && PLATFORM_WIDE.test(s) && !HEDGED.test(s));
  if (!hit || /(?:老平台|6\.1|归档|南通)[^。\n]{0,12}(?:未查|没查|没有查)|只查了/.test(text)) return undefined;
  const missing = SOURCES.map(([n]) => n).filter((n) => !queried.includes(n));
  return {
    rule: 'absence',
    quote: hit,
    ask: `说了「没有 / 查不到」，但这个会话只查过：${queried.join('、')}；没查过：${missing.join('、')}。先判断数据会不会在没查过的地方，会就去查；不查就在回复里写明查了哪些、哪些没查。`,
  };
}

const TIMING = /时间(?:上|点)?(?:也|都)?(?:完全|正好|基本|刚好)?(?:吻合|对得上|重合)|时间对得上|(?:恰好|正好|刚好)(?:赶上|撞上|发生在)|(?:在|和|与)[^，。]{0,16}同一(?:时间|时刻|分钟)|紧接着|前后脚/;
const CAUSAL = /导致|造成|引起|触发|根因|原因是|是因为|所以|因此|说明是/;

function checkTimingCause(text) {
  const hit = sentences(text).find((s) => TIMING.test(s) && CAUSAL.test(s) && !HEDGED.test(s) && !/【(?:代码|实测)】/.test(s));
  if (!hit) return undefined;
  return {
    rule: 'timing-cause',
    quote: hit,
    ask: '因果只写了时间吻合。补上机制证据（发起方是谁、代码里的触发条件、对照组），补不出来就标【猜测】。',
  };
}

const METRIC = /请求量|日志量|流量|错误率|失败率|成功率|耗时|p9[059]|延迟|QPS|TPS|ERROR|掉线|离线|超时|慢查询|CPU|内存|消费积压/i;
const CHANGE = /(?:上升|上涨|增加|增长|升高|变多|变慢|翻倍|涨|多了|下降|降低|减少|变少|变快|降|少了)[^，。]{0,12}\d|\d[^，。]{0,8}(?:倍|→|涨到|降到|升到)/;
const BEFORE_AFTER = /(?:发布|发版|上线|升级|修复|重启|变更|切换|改动|合入)(?:之|以)?(?:前|后)|比(?:之前|平时|早上|上午|昨晚|凌晨)/;
const ALIGNED = /同(?:一)?(?:个)?(?:时段|小时|时刻|时间段|钟点)|同比|前一天|前一日|前两天|昨天同|昨日同|上周同|近 ?\d+ ?[天日]|基线|压测|对照/;

function checkWindow(text) {
  if (ALIGNED.test(text)) return undefined;
  const hit = sentences(text).find((s) => METRIC.test(s) && CHANGE.test(s) && BEFORE_AFTER.test(s) && !HEDGED.test(s));
  if (!hit) return undefined;
  return {
    rule: 'window',
    quote: hit,
    ask: '前后对比没写对照时段。改和前一天、上周同一时段比（避开昼夜和周末差异）；已经对齐的，在回复里写明对照的是哪个时段。',
  };
}

const CANNOT = /(?:没(?:有)?[^，。：]{0,8}权限(?![^，。]{0,4}(?:校验|检查|控制|的(?:用户|账号|人)))|查不了|登不上|(?:我|这边|本机|目前|暂时)[^，。你]{0,12}(?:查不到|连不上|访问不了|拿不到|取不到|读不到|无法(?:查询|访问|获取|登录|读取|验证|核对|核实)))/;
/** 说的是我自己，不是业务里谁没权限。 */
const MINE = /我|这边|本机|查不了|登不上|目前|暂时/;
const POLICY = /不对外开放|没对外开放|不支持|仅限|只限|主人|王仕龙|用户会|登录账号|组织账单/;

function checkCannot(text, ctx) {
  const hit = sentences(text).find((s) => CANNOT.test(s) && MINE.test(s) && !POLICY.test(s) && !/试过|实测|已试/.test(s));
  if (!hit) return undefined;
  if (ctx.failedCalls >= 2) return undefined;
  return {
    rule: 'cannot',
    quote: hit,
    ask: `说了「没权限 / 查不了」，但这一轮${ctx.failedCalls === 0 ? '没有任何一次失败的尝试' : '只有一次失败的尝试'}。换其他只读入口实际试一次（技能脚本、kbq 查现成办法、日志、监控、本机参考文件）；都走不通再这么说，并写明试过哪些。`,
  };
}

const COUNT = /(?<![\d.,:\-/#A-Za-z])(\d{1,3}(?:,\d{3})+|\d{2,})(?![\d.,:%\-/]*\d)(?! ?%)\s*(?:多)?\s*(?:台|条|次|个|人|单|行|笔|张|户|处|组|家|例)(?![一-龥]?(?:月|小时))/g;

/** 证据文本里出现过的整数（去掉千分位）。 */
export function numbersIn(text) {
  const out = new Set();
  for (const m of text.matchAll(/\d{1,3}(?:,\d{3})+|\d+/g)) out.add(m[0].replace(/,/g, '').replace(/^0+(?=\d)/, ''));
  return out;
}

function checkNumbers(text, ctx) {
  const seen = ctx.numbers;
  if (!seen || ctx.commands.length === 0) return undefined;
  const claimed = new Map();
  for (const s of sentences(text)) {
    if (/约|大约|大概|左右|预计|估|上下|不到|超过|以内|最多|至少|建议|计划/.test(s)) continue;
    for (const m of s.matchAll(COUNT)) {
      const n = m[1].replace(/,/g, '');
      if (Number(n) >= 11 && Number(n) % 100 !== 0 && !seen.has(n)) claimed.set(n, m[0]);
    }
  }
  // 几个有出处的数相加、相减得到的，也算有出处。
  const all = [...numbersIn(text)].filter((n) => seen.has(n)).map(Number);
  const derived = (n) => all.some((a, i) => all.some((b, j) => i !== j && (a + b === n || a - b === n || a * b === n)) );
  const sumRun = (n) => { for (let i = 0; i < all.length; i++) { let t = 0; for (let j = i; j < Math.min(all.length, i + 12); j++) { t += all[j]; if (t === n) return true; } } return false; };
  const bad = [...claimed].filter(([n]) => !derived(Number(n)) && !sumRun(Number(n)));
  if (bad.length === 0) return undefined;
  return {
    rule: 'numbers',
    quote: bad.slice(0, 6).map(([, raw]) => raw).join('、'),
    ask: '这几个数在本会话的查询结果里找不到，也不是其他数加减得来的。多半是手算或手敲的：用命令重新算一遍，或从输出里原样取；估出来的写「约」。',
  };
}

/**
 * @param reply 最终回复
 * @param ctx { commands: 工具命令文本[], failedCalls: 本轮失败的工具调用数, numbers: Set<string> 查询结果和用户消息里出现过的整数 }
 * @param off 关掉的规则名
 */
export function checkReply(reply, ctx, off = []) {
  if (!reply || reply.includes('[[NO_REPLY]]')) return [];
  const text = prose(reply);
  if (text.trim().length < 20) return [];
  return [checkAbsence(text, ctx), checkTimingCause(text), checkWindow(text), checkCannot(text, ctx), checkNumbers(text, ctx)].filter(
    (f) => f && !off.includes(f.rule),
  );
}

const FAILED = /error|exception|denied|refused|forbidden|unauthori|timed? ?out|not found|no such|失败|拒绝|超时|无权限|没有权限|\b(?:401|403|404|5\d\d)\b/i;

const partText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('\n') : '');

/** 从 Claude 的会话记录（JSONL 的行对象）取检查要的依据。命令和数字看整个会话，失败次数只看本轮。 */
export function contextOf(entries) {
  const commands = [];
  const numbers = new Set();
  let failedCalls = 0;
  const learn = (text) => { for (const n of numbersIn(text)) numbers.add(n); };
  for (const e of entries) {
    const content = e?.message?.content;
    if (e?.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b.type !== 'tool_use') continue;
        const input = JSON.stringify(b.input ?? {});
        commands.push(`${b.name} ${input}`);
        learn(input);
      }
    } else if (e?.type === 'user') {
      if (typeof content === 'string') { failedCalls = 0; learn(content); continue; }
      for (const b of content ?? []) {
        if (b.type === 'tool_result') {
          const out = partText(b.content);
          learn(out);
          if (b.is_error || FAILED.test(out.slice(0, 4000))) failedCalls++;
        } else if (b.type === 'text') {
          if (!e.isMeta) failedCalls = 0;
          learn(b.text ?? '');
        }
      }
    } else if (e?.type === 'attachment') learn(JSON.stringify(e.attachment ?? ''));
  }
  return { commands, numbers, failedCalls };
}
