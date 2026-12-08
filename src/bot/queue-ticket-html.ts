import { createHash } from 'node:crypto';

/** What one 排队等候单 shows. Pure data: rendering lives in queue-ticket.ts. */
export interface TicketView {
  /** Today's number of the message the ticket answers (1-based). */
  no: number;
  /** When the message came in. */
  takenAt: Date;
  /** Runs going on right now, across the profile. */
  busy: number;
  /** Concurrent-run cap. */
  cap: number;
  /** Why the message waits: behind a run in its own conversation, or for a free slot. */
  reason: 'scope' | 'pool';
  /** Waiters ahead of it in the slot queue (`pool` only). */
  ahead: number;
  /** Estimated minutes until it starts. */
  etaMinutes: number;
  /** Today's finished tasks and their durations, in minutes. */
  doneToday: number;
  avgMinutes: number;
  medianMinutes: number;
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function ticketNumber(no: number): string {
  return `OC${pad(no, 3)}`;
}

export function ticketCode(view: Pick<TicketView, 'no' | 'takenAt'>): string {
  const d = view.takenAt;
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${ticketNumber(view.no)}`;
}

/** One decimal, without a trailing `.0`. */
const minutes = (n: number) => String(Math.round(n * 10) / 10);

function aheadText(view: TicketView): string {
  if (view.reason === 'scope') return '本会话 1 单进行中';
  return view.ahead === 0 ? '0 人 · 下一个就是你' : `${view.ahead} 人`;
}

function tipText(view: TicketView): string {
  return view.reason === 'scope'
    ? '上一单做完就接着处理你这条；<br>不用重发，过号不作废 🤖'
    : `Occam ${view.cap} 个窗口都在忙，空出一个就轮到你；<br>不用重发，过号不作废 🤖`;
}

/** Rows of the ticket body, label → value. Shared by the image and the text fallback. */
export function ticketRows(view: TicketView): Array<[string, string]> {
  const t = view.takenAt;
  return [
    ['取号时间', `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`],
    ['受理窗口', `${view.busy} / ${view.cap} 在忙`],
    ['前面等候', aheadText(view)],
    ['预计等待', `约 ${Math.max(1, Math.round(view.etaMinutes))} 分钟`],
  ];
}

export function ticketStatsLine(view: TicketView): string {
  return view.doneToday > 0
    ? `今日已办 ${view.doneToday} 单 · 平均 ${minutes(view.avgMinutes)} 分钟 · 中位 ${minutes(view.medianMinutes)} 分钟`
    : '今日第一单，还没有耗时统计';
}

/** Plain-text ticket, for when the image cannot be rendered. */
export function ticketMarkdown(view: TicketView): string {
  const rows = ticketRows(view).map(([k, v]) => `${k}：**${v}**`);
  return [`🎫 **Occam 工作排队等候单 · ${ticketNumber(view.no)}**（今日第 ${view.no} 位）`, ...rows, tipText(view).replace('<br>', '')].join('\n');
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Decorative barcode: bars derived from the ticket code, so each ticket looks its own. */
export function barcodeSvg(code: string): string {
  const bytes = createHash('sha256').update(code).digest().subarray(0, 14);
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  let x = 0;
  const rects: string[] = [];
  for (let i = 0; i < bits.length; i++) {
    const w = bits[i] === '1' ? 4 : 2;
    if (i % 2 === 0) rects.push(`<rect x="${x}" y="0" width="${w}" height="70"/>`);
    x += w + 1;
  }
  return `<svg viewBox="0 0 ${x} 70" width="${x}" height="70" fill="#1f2328">${rects.join('')}</svg>`;
}

/** Ticket page, 800 px wide; rendered to PNG by a headless browser. */
export function ticketHtml(view: TicketView): string {
  const d = view.takenAt;
  const code = ticketCode(view);
  const rows = ticketRows(view)
    .map(([k, v]) => `<div class="row"><span>${k}</span><b>${escapeHtml(v)}</b></div>`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{width:800px;background:#e9edf2;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;padding:24px 0}
.t{width:720px;margin:0 auto;background:#fbfcfd;
  -webkit-mask:radial-gradient(circle 9px at 50% 0,#0000 98%,#000) 0 0/24px 51% repeat-x,
  radial-gradient(circle 9px at 50% 100%,#0000 98%,#000) 0 100%/24px 51% repeat-x}
.hd{background:#0b3d6e;color:#fff;text-align:center;padding:34px 0 18px}
.hd h1{font-size:52px;font-weight:900;letter-spacing:4px}
.hd p{font:600 17px/1 Menlo,monospace;color:#7fd0ff;letter-spacing:3px;margin-top:12px}
.date{text-align:center;font-size:30px;color:#3a4552;padding:26px 0}
.cut{border-top:2px dashed #a8b3bf;margin:0 48px}
.lbl{text-align:center;font-size:28px;color:#6b7785;letter-spacing:8px;margin-top:26px}
.no{text-align:center;font:900 176px/1 "DIN Condensed",Impact,sans-serif;color:#0b3d6e;letter-spacing:4px;margin-top:8px}
.nth{text-align:center;font-size:30px;color:#3a4552;margin:4px 0 28px}
.rows{padding:22px 92px}
.row{display:flex;justify-content:space-between;align-items:baseline;font-size:30px;padding:12px 0}
.row span{color:#6b7785}.row b{color:#1f2328;font-size:32px}
.stat{text-align:center;color:#8a95a3;font-size:20px;margin:-6px 0 14px}
.tip{text-align:center;font-size:24px;line-height:1.7;color:#4a5562;padding:26px 40px 18px}
.bc{text-align:center;padding:4px 0 6px}.bc svg{width:440px;height:70px}
.code{text-align:center;font:18px Menlo,monospace;color:#6b7785;padding-bottom:40px}
</style></head><body><div class="t">
<div class="hd"><h1>Occam 工作排队等候单</h1><p>OCCAM · AI DUTY QUEUE TICKET</p></div>
<div class="date">${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}&nbsp;&nbsp;星期${WEEKDAYS[d.getDay()]}</div>
<div class="cut"></div>
<div class="lbl">您的号码</div>
<div class="no">${ticketNumber(view.no)}</div>
<div class="nth">今日第 ${view.no} 位</div>
<div class="cut"></div>
<div class="rows">${rows}</div>
<div class="stat">${ticketStatsLine(view)}</div>
<div class="cut"></div>
<div class="tip">温馨提示：${tipText(view)}</div>
<div class="bc">${barcodeSvg(code)}</div>
<div class="code">${code}</div>
</div></body></html>`;
}

/** Viewport the page above fits in exactly. */
export const TICKET_VIEWPORT = { width: 800, height: 1266 } as const;
