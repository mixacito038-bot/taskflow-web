'use strict';
/* =========================================================================
   周期归属与递进就绪判定
   日期工具与 H5 index.html 中的同名函数保持一致；weekState/monthState 的
   就绪规则以「业务规则」为准（不是以旧版 H5 为准——旧版本身就允许提前签），
   H5 端的同名函数必须与这里保持同一规则。数据由调用方查好传入、today 一律
   显式传参，保持纯函数便于单测。
   ========================================================================= */

const pad = n => String(n).padStart(2, '0');
const D = s => new Date(String(s).replace(/-/g, '/') + ' 00:00:00');
const fmt = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDay = (s, n) => { const d = D(s); d.setDate(d.getDate() + n); return fmt(d); };

/* 周以「周一日期」为标识，避免跨年周号问题 */
const wkOf = s => { const d = D(s); const off = (d.getDay() + 6) % 7; d.setDate(d.getDate() - off); return fmt(d); };
const wkDays = w => Array.from({ length: 7 }, (_, i) => addDay(w, i));
const moOf = s => s.slice(0, 7);
/* 某月包含的周（以周一归属月份计）。
   不传 today → 该月全部的周（月签就绪、周签进度分母用这个）；
   传 today   → 只返回已开始的周（周一 ≤ today）。 */
const wksOfMonth = (m, today) => {
  const out = []; let w = wkOf(m + '-01');
  if (moOf(w) !== m) w = addDay(w, 7);
  while (moOf(w) === m) { if (!today || w <= today) out.push(w); w = addDay(w, 7); }
  return out;
};
const prevMonth = m => { let y = +m.slice(0, 4), mm = +m.slice(5, 7) - 1; if (mm < 1) { mm = 12; y--; } return `${y}-${pad(mm)}`; };
/* 合法月份 YYYY-MM（01–12）。只用正则会放过 2026-13、2026-00 */
const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m));
/* 某天的记录归哪个月的月签管：看它所在的周归哪个月（周一所在月份），不是看日期本身。
   例：2026-08-01（周六）属于 07-27 那一周 → 归 7 月；2026-09-02 属于 08-31 那一周 → 归 8 月。
   ⚠ 旧版按日期本身的月份加锁：8 月月签后 08-01/08-02 被锁死，而它们所在的 7 月最后一周
   因此永远补不齐日签、永远周签不了，7 月也就永远月签不了。 */
const signMonthOf = date => moOf(wkOf(date));
/* 月签覆盖的日期范围：归属该月的第一周周一 ～ 最后一周周日（可能从上月末开始、到下月初结束） */
const monthSpan = m => { const w = wksOfMonth(m); return { from: w[0], to: addDay(w[w.length - 1], 6) }; };
/* 月签要求的周：归属该月、且在起算日 start 所在周及以后的周（start 取科室起算日，见 start.service）。
   起算日以前的周不要求（设备早就录了、从起算日才真正开始巡检）；没有 start 或整个月都在起算日以前的
   （例如补签以前的月份），仍按原规则要求全部周。H5 requiredWeeks 同一规则。 */
const requiredWeeks = (m, start, due) => {
  const wks = wksOfMonth(m);
  let req = start ? wks.filter(w => addDay(w, 6) >= start) : wks;
  if (!req.length) req = wks;
  /* due(date)：这一天要不要日签（巡检日规则，见 workday-core）。一整周都是休息日（如春节）的周不要求周签 */
  return due ? req.filter(w => wkDays(w).some(due)) : req;
};
/* [from, to] 之间要求日签的天数（due 省略 = 每天都要求 = 日历天数） */
const countDue = (from, to, due) => {
  if (!from || !to || from > to) return 0;
  if (!due) return Math.round((D(to) - D(from)) / 864e5) + 1;
  let n = 0;
  for (let d = from; d <= to; d = addDay(d, 1)) if (due(d)) n++;
  return n;
};

/* ---------- 业务时钟：只按 Asia/Shanghai 计算，不依赖进程 TZ ---------- */
const SH_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false
});
function shNow() {
  const p = {};
  for (const it of SH_FMT.formatToParts(new Date())) p[it.type] = it.value;
  const hour = p.hour === '24' ? '00' : p.hour; // 部分 ICU 会输出 24:xx
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${hour}:${p.minute}` };
}
const today = () => shNow().date;
const stamp = () => { const n = shNow(); return `${n.date} ${n.time}`; };
/* 库里 created_at 等字段存的是 UTC ISO 时刻，换算成上海日期（零点到八点之间差一天） */
const SH_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
function shDateOf(iso) {
  const t = Date.parse(iso);
  if (isNaN(t)) return String(iso || '').slice(0, 10);
  return SH_DATE.format(new Date(t));
}
/* 上海日期 YYYY-MM-DD 的 [起, 止] → UTC ISO 区间（审计日志等按 UTC 存的字段按上海日期筛选用） */
const shDayStartIso = d => new Date(`${d}T00:00:00+08:00`).toISOString();
const shDayEndIso = d => new Date(Date.parse(`${d}T00:00:00+08:00`) + 864e5 - 1).toISOString();

/* ---------- 递进关系判定（H5 620-650 行移植） ---------- */
/* 日签是否完成 */
function dayDone(rec) { return !!(rec && rec.sign); }

/* 某周状态。周签前提：该周的「巡检日」全部完成日签（due 省略 = 周一到周日 7 天都是巡检日，同以前）。
   休息日（周末 / 节假日 / 科室安排休息）不要求：可以照常录、签（signedAll 里有），不签也不算缺。
   ⚠ 旧版只检查「今天及以前」的天：周一日签完当天就能签本周，违反「不可提前签」。
   未来的巡检日不能日签，所以巡检日齐了最早也是最后一个巡检日当天（周末休息的科室：周五）。
   一整周都是休息日（如春节）：noDue，不用周签（也不能签）。
   recs: [{date, sign, checks}]（该科室该周范围内记录）；ws: 已存在的周签或 null
   返回里区分两种"没齐"：missDue = 已经到了却没日签（可以补签）；future = 还没到的巡检日。 */
function weekState({ week, today: t, recs, ws, due }) {
  const isDue = due || (() => true);
  const days = wkDays(week);
  const map = new Map(recs.map(r => [r.date, r]));
  const signedAll = days.filter(d => { const r = map.get(d); return r && r.sign; });
  const dueDays = days.filter(isDue);
  const rest = days.filter(d => !isDue(d));
  const signed = dueDays.filter(d => signedAll.includes(d));
  const miss = dueDays.filter(d => !signed.includes(d));
  const future = dueDays.filter(d => d > t);
  const missDue = miss.filter(d => d <= t);
  let checked = 0, ng = 0;
  recs.forEach(r => { const v = Object.values(r.checks || {}); checked += v.length; ng += v.filter(x => x === 'ng').length; });
  return { week, days, due: dueDays, rest, signed, signedAll, miss, missDue, future, checked, ng, ws,
    started: week <= t, ended: addDay(week, 6) < t, noDue: dueDays.length === 0,
    ready: dueDays.length > 0 && miss.length === 0, locked: !!ws };
}

/* 某月状态。月签前提：归属该月的「全部」周都已周签（周按周一所在月份归属）。
   ⚠ 旧版只要求「已开始的周」：月初签完第一周就能把整月签掉，而月签会锁定整月记录，
   导致当月后面的日子再也录不了巡检。
   weekSignWeeks: 该科室已周签的周一列表；ms: 已存在的月签或 null
   recs: 月签覆盖范围 monthSpan(m) 内的记录（第一周周一～最后一周周日）。
         ⚠ 旧版取自然月 [m-01, m-31]：月签的台次和组成它的各周周签加起来对不上
         （8 月：5 个周签合计 35 天的台次，月签只算了 8/1–8/31 的 31 天）。
   openWeeks = 周日还没到的周（本月还没结束）；missDue = 已经可以签却没周签的周。
   start：科室起算日（含巡检起算日），只要求 requiredWeeks(month, start)；weeks = 要求的周，allWeeks = 该月全部周。 */
function monthState({ month, today: t, weekSignWeeks, recs, ms, start = null, due = null }) {
  const isDue = due || (() => true);
  const wks = requiredWeeks(month, start, due);
  // 整个月都在起算日以前（看以前的月份）：照实统计，不按起算日把以前签的天数抹成 0
  const cs = start && start <= monthSpan(month).to ? start : null;
  const signs = weekSignWeeks.filter(w => wks.includes(w));
  const miss = wks.filter(w => !signs.includes(w));
  const openWeeks = wks.filter(w => addDay(w, 6) > t);
  const missDue = miss.filter(w => addDay(w, 6) <= t);
  let checked = 0, ng = 0, dsign = 0, rsign = 0;
  // 起算日以前的周当作系统还没启用：台次、异常、日签天数都只算要求的周（从 first 起）
  const first = firstWeek(month, start, due);
  recs.filter(r => r.date >= first).forEach(r => { const v = Object.values(r.checks || {}); checked += v.length;
    ng += v.filter(x => x === 'ng').length;
    if (r.sign && (!cs || r.date >= cs)) { if (isDue(r.date)) dsign++; else rsign++; } });
  return { month, weeks: wks, allWeeks: wksOfMonth(month), signedWeeks: signs.length, miss, missDue, openWeeks, checked, ng, dsign, rsign, ms,
    started: month <= moOf(t), ended: month < moOf(t),
    ready: wks.length > 0 && miss.length === 0, locked: !!ms };
}
/* 统计范围从哪周起：要求的第一周（起算日以前的周不算）；整月都是休息周时退回起算日规则下的第一周 */
function firstWeek(month, start, due) {
  return requiredWeeks(month, start, due)[0] || requiredWeeks(month, start)[0];
}

module.exports = {
  pad, D, fmt, addDay, wkOf, wkDays, moOf, wksOfMonth, prevMonth, isMonth, signMonthOf, monthSpan, requiredWeeks, countDue, firstWeek,
  shNow, today, stamp, shDateOf, shDayStartIso, shDayEndIso, dayDone, weekState, monthState
};
