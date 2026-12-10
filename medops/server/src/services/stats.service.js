'use strict';
const { getDb } = require('../db/connection');
const P = require('./period.service');
const { SQL_ORDER } = require('./device-code');
const recSvc = require('./record.service');
const startSvc = require('./start.service');
const workSvc = require('./workday.service');
const W = require('./workday-core');

/* 数据范围：deptIds=null 表示全院。
   month 给定时（按月的统计），全院范围除了启用中的科室，还要带上「该月有巡检记录」的停用科室——
   停用而不删除就是为了保留历史；旧版只取启用科室，科室一停用，它过去几个月的完成率、
   签字工作量就整体从统计里消失了。 */
function scopedDepts(deptIds, month) {
  const db = getDb();
  if (deptIds == null) {
    if (!month) return db.prepare("SELECT * FROM depts WHERE status = 'on' ORDER BY sort, id").all();
    return db.prepare(`SELECT * FROM depts d WHERE d.status = 'on'
        OR EXISTS (SELECT 1 FROM records r WHERE r.dept_id = d.id AND r.date LIKE ? || '-%')
      ORDER BY d.sort, d.id`).all(month);
  }
  if (!deptIds.length) return [];
  const qs = deptIds.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM depts WHERE id IN (${qs}) ORDER BY sort, id`).all(...deptIds);
}

/* 科室从哪天开始算「应巡」：科室建立日（或更早的第一条记录）与巡检起算日取晚的，见 start.service */
const deptStart = d => startSvc.deptStart(d);
const inUseCount = deptId =>
  getDb().prepare("SELECT COUNT(*) AS c FROM devices WHERE dept_id = ? AND status = 'in_use'").get(deptId).c;

/* GET /api/stats/unsigned：最近 7 天未日签 / 上周及更早未周签 / 已结束但未月签的月 */
function unsigned(deptIds) {
  const db = getDb();
  const t = P.today();
  // 提醒只针对启用中的科室（停用科室不再有人巡检，提醒了也没人处理）
  const depts = scopedDepts(deptIds).filter(d => d.status === 'on');
  const days = [], weeks = [], months = [];
  const curWeek = P.wkOf(t);
  const info = workSvc.infos(depts.map(d => d.id));
  for (const d of depts) {
    const start = deptStart(d);
    const due = W.dueFn(info.get(d.id));
    // 日：最近 7 天、且在科室起算日之后、是巡检日（休息日不提醒）；没有在用设备的科室无事可做，不提醒
    if (inUseCount(d.id) > 0) {
      for (let i = 1; i <= 7; i++) {
        const date = P.addDay(t, -i);
        if (date < start) break;
        if (!due(date)) continue;
        const r = db.prepare('SELECT sign_at FROM records WHERE dept_id = ? AND date = ?').get(d.id, date);
        if (!r || !r.sign_at) days.push({ deptId: String(d.id), date });
      }
    }
    // 周：自该科室最早记录所在周起（最多回溯 12 周），到上周为止，缺周签的
    const first = db.prepare('SELECT MIN(date) AS d FROM records WHERE dept_id = ?').get(d.id).d;
    if (first) {
      let w = P.wkOf(first);
      const floor = P.addDay(curWeek, -7 * 12);
      if (w < floor) w = floor;
      if (w < P.wkOf(start)) w = P.wkOf(start);   // 起算日以前的周不提醒
      const signed = new Set(db.prepare('SELECT week_start FROM week_signs WHERE dept_id = ?').all(d.id).map(r => r.week_start));
      while (w < curWeek) {
        // 整周都是休息日（如春节）的周不用周签，不提醒
        if (!signed.has(w) && P.wkDays(w).some(due)) weeks.push({ deptId: String(d.id), week: w });
        w = P.addDay(w, 7);
      }
      /* 月：最后一周已经结束（可以月签了）、覆盖范围内有巡检记录、却还没月签的月。
         旧版只看「上个月」：8 月没签、到了 10 月，提醒里就再也看不到 8 月了。最多回溯 12 个月。 */
      const signedMo = new Set(db.prepare('SELECT month FROM month_signs WHERE dept_id = ?').all(d.id).map(r => r.month));
      let m = P.moOf(t);
      for (let i = 0; i < 12; i++) {
        m = P.prevMonth(m);
        const span = P.monthSpan(m);
        if (span.to < P.wkOf(first) || span.to < start) break;   // 整个月都在起算日以前：不提醒
        if (span.to >= t || signedMo.has(m)) continue;
        const from = span.from > start ? span.from : start;     // 只看起算日以后有没有巡检
        if (db.prepare('SELECT 1 FROM records WHERE dept_id = ? AND date >= ? AND date <= ? LIMIT 1').get(d.id, from, span.to)) {
          months.push({ deptId: String(d.id), month: m });
        }
      }
    }
  }
  months.sort((a, b) => a.month.localeCompare(b.month) || a.deptId - b.deptId);
  return { days, weeks, months };
}

/* GET /api/stats/completion?month=&deptId= */
function completion(deptIds, month, deptId) {
  const db = getDb();
  const t = P.today();
  let depts = scopedDepts(deptIds, month);
  if (deptId != null) depts = depts.filter(d => d.id === +deptId);
  /* 周签进度的分母 = 归属该月、起算日及以后的全部周（requiredWeeks，与月签就绪条件一致）；
     旧版只算已开始的周，本月中途会显示 1/2 这种"看着快齐了"的假进度 */
  /* 应巡天数：该月内、科室起算日（含巡检起算日）之后、≤今天 的天数（按科室分别算：月中新建的科室不该按整月算缺签） */
  const monthEnd = (() => { const d = P.D(`${month}-01`); d.setMonth(d.getMonth() + 1); d.setDate(0); return P.fmt(d); })();
  const g = startSvc.inspectStart();
  const info = workSvc.infos(depts.map(d => d.id));
  return depts.map(d => {
    let start = startSvc.deptStart(d, g);
    // 整个月都在巡检起算日以前（看以前的月份）：按科室自己的起算日照实统计，不把以前签的天数抹成 0
    if (start > P.monthSpan(month).to) start = startSvc.ownStart(d);
    const from = start > `${month}-01` ? start : `${month}-01`, to = monthEnd < t ? monthEnd : t;
    /* 应巡天数只算巡检日（休息日不算）；已日签也只算巡检日，休息日有人巡检签了的另算 restSigned */
    const due = W.dueFn(info.get(d.id));
    const dueDays = P.countDue(from, to, due);
    const wks = P.requiredWeeks(month, start, due);
    // 起算日以前的记录当作系统还没启用，不计入（看以前的月份时 start 已换回科室自己的起算日，照实统计）
    const rows = db.prepare("SELECT * FROM records WHERE dept_id = ? AND date LIKE ? || '-%' AND date >= ?").all(d.id, month, start);
    const signedDays = rows.filter(r => r.sign_at && due(r.date)).length;
    const restSigned = rows.filter(r => r.sign_at && !due(r.date)).length;
    let checked = 0, ng = 0;
    if (rows.length) {
      const qs = rows.map(() => '?').join(',');
      const its = db.prepare(`SELECT result, COUNT(*) AS c FROM record_items WHERE record_id IN (${qs}) GROUP BY result`)
        .all(...rows.map(r => r.id));
      for (const it of its) { checked += it.c; if (it.result === 'ng') ng = it.c; }
    }
    const weekSigned = wks.filter(w =>
      db.prepare('SELECT 1 FROM week_signs WHERE dept_id = ? AND week_start = ?').get(d.id, w)).length;
    const monthSigned = !!db.prepare('SELECT 1 FROM month_signs WHERE dept_id = ? AND month = ?').get(d.id, month);
    return {
      deptId: String(d.id), deptName: d.name, deptStatus: d.status, parentId: d.parent_id != null ? String(d.parent_id) : "",
      dueDays, signedDays, restSigned, checked, ng,
      weekSigned, weekTotal: wks.length, monthSigned, workMode: W.modeOn(info.get(d.id), t)
    };
  });
}

/* GET /api/stats/ng?from=&to=&deptId= —— 异常明细 */
/* 被作废过日签的「科室|日期」。作废会清空记录上的签字字段，痕迹只留在审计日志里
   （detail 以 `type=day deptId=<id> key=<日期> ` 开头，见 admin.routes 作废接口） */
function voidedDays() {
  const out = new Set();
  for (const a of getDb().prepare("SELECT detail FROM audit_log WHERE action = 'sign_void' AND detail LIKE 'type=day %'").all()) {
    const m = /^type=day deptId=(\d+) key=(\d{4}-\d{2}-\d{2}) /.exec(a.detail);
    if (m) out.add(`${m[1]}|${m[2]}`);
  }
  return out;
}

/* GET /api/stats/ng：巡检员记下的全部「异常」结果。
   ⚠ 作废日签只撤销签字、不删巡检结果（结果是巡检员当天看到的事实，由他核对改正后重签）；
   设备停用/报废后，它以前的异常作为历史保留。为免误会「作废了怎么还在」「报废了怎么还在」，
   每条带上当天的签字状态和设备现在的状态，页面和导出都显示出来。
   sign：'signed' 只看已日签的，'unsigned' 只看还没签（含签字被作废）的，不传为全部。 */
function ngList(deptIds, { from, to, deptId, sign }) {
  const db = getDb();
  const cond = ["ri.result = 'ng'"]; const args = [];
  if (deptId != null) { cond.push('r.dept_id = ?'); args.push(+deptId); }
  else if (deptIds) { cond.push(`r.dept_id IN (${deptIds.map(() => '?').join(',') || 'NULL'})`); args.push(...deptIds); }
  if (from) { cond.push('r.date >= ?'); args.push(from); }
  if (to) { cond.push('r.date <= ?'); args.push(to); }
  if (sign === 'signed') cond.push('r.sign_at IS NOT NULL');
  if (sign === 'unsigned') cond.push('r.sign_at IS NULL');
  const rows = db.prepare(`
    SELECT r.date, r.dept_id, dp.name AS dept_name, dv.code, dv.name AS dev_name, dv.cat_name,
           dv.status AS dev_status, r.sign_at,
           ri.note, COALESCE(iu.display_name, r.inspector_name) AS inspector_name
    FROM record_items ri
    JOIN records r ON r.id = ri.record_id
    JOIN devices dv ON dv.id = ri.device_id
    JOIN depts dp ON dp.id = r.dept_id
    LEFT JOIN users iu ON iu.id = r.inspector_id
    WHERE ${cond.join(' AND ')}
    ORDER BY r.date, r.dept_id, ${SQL_ORDER('dv.')}`).all(...args);
  const voided = rows.some(x => !x.sign_at) ? voidedDays() : null;
  return rows.map(x => ({
    date: x.date, deptId: String(x.dept_id), deptName: x.dept_name,
    deviceCode: x.code, deviceName: x.dev_name, catName: x.cat_name, deviceStatus: x.dev_status,
    note: x.note, inspectorName: x.inspector_name || '',
    signed: !!x.sign_at,
    signVoided: !x.sign_at && voided.has(`${x.dept_id}|${x.date}`)
  }));
}
/* 签字状态 / 设备状态的中文（导出用；页面上的写法与此一致） */
const NG_SIGN_TEXT = x => (x.signed ? '已日签' : x.signVoided ? '签字已作废，待重签' : '未日签');
const DEV_STATUS_TEXT = { in_use: '在用', repair: '维修中', retired: '已停用', scrapped: '已报废' };
const devStatusText = s => DEV_STATUS_TEXT[s] || `状态无效（${s || '空'}）`;

/* GET /api/stats/signatures?month= —— 各科室签字人 × 日/周/月签次数
   按「人」聚合（账号 ID / 签字人名单 ID），显示当前名字；改名后不会被拆成两行。
   关联不上的历史签字（对象已删除）按签字当时的姓名单独成行。 */
function signatures(deptIds, month) {
  const db = getDb();
  const depts = scopedDepts(deptIds, month);
  const out = [];
  for (const d of depts) {
    const acc = new Map(); // key → {name, title, day, week, month}
    const bump = (key, name, title, kind) => {
      if (!name) return;
      if (!acc.has(key)) acc.set(key, { name, title: title || '', day: 0, week: 0, month: 0 });
      acc.get(key)[kind]++;
    };
    for (const r of db.prepare(`SELECT r.sign_user_id AS uid, COALESCE(u.display_name, r.sign_name) AS name, r.sign_title AS title
        FROM records r LEFT JOIN users u ON u.id = r.sign_user_id
        WHERE r.dept_id = ? AND r.sign_at IS NOT NULL AND r.date LIKE ? || '-%'`).all(d.id, month)) {
      bump(r.uid != null ? `u${r.uid}` : `n:${r.name}`, r.name, r.title, 'day');
    }
    for (const r of db.prepare(`SELECT w.sign_member_id AS mid, COALESCE(m.name, w.sign_name) AS name,
        CASE WHEN m.id IS NULL THEN w.sign_title ELSE m.title END AS title
        FROM week_signs w LEFT JOIN members m ON m.id = w.sign_member_id
        WHERE w.dept_id = ? AND w.week_start LIKE ? || '-%'`).all(d.id, month)) {
      bump(r.mid != null ? `m${r.mid}` : `n:${r.name}`, r.name, r.title, 'week');
    }
    for (const r of db.prepare(`SELECT ms.signed_by AS uid, COALESCE(u.display_name, ms.sign_name) AS name, ms.sign_title AS title
        FROM month_signs ms LEFT JOIN users u ON u.id = ms.signed_by
        WHERE ms.dept_id = ? AND ms.month = ?`).all(d.id, month)) {
      bump(r.uid != null ? `u${r.uid}` : `n:${r.name}`, r.name, r.title, 'month');
    }
    for (const v of acc.values()) {
      out.push({ deptId: String(d.id), deptName: d.name, name: v.name, title: v.title,
        daySigns: v.day, weekSigns: v.week, monthSigns: v.month });
    }
  }
  return out;
}

/* GET /api/stats/month-states?months=YYYY-MM,YYYY-MM —— 各科室的月度状态，一次取齐。
   手机端设备科首页要看全院每个科室本月、上月、上上月的状态。以前按科室逐个查（每科室每月 3 个请求）：
   40 个科室打开一次首页就是 365 个请求，来回切两三次「看上月 / 看本月」就超过每分钟 1200 次的限流，
   页面显示「请求过于频繁」（同一个出口 IP 的其他人也一起被挡）。
   口径与手机端 monthState（h5/index.html）逐项一致：
     weeks 归属该月的全部周；signedWeeks / miss / missDue / openWeeks 按周签；
     checked / ng / dsign 统计月签覆盖范围 monthSpan（第一周周一～最后一周周日）内的记录；
     dueDays = 覆盖范围起点到 min(终点, 今天) 的天数；ended = 覆盖范围最后一天已过；ms = 月签（契约 JSON）。
   全院范围只返回启用中的科室（手机端本来就不显示停用科室）。 */
function monthStates(deptIds, months) {
  const db = getDb();
  const t = P.today();
  const depts = scopedDepts(deptIds);
  if (!depts.length || !months.length) return [];
  const ids = depts.map(d => d.id), inIds = `(${ids.map(() => '?').join(',')})`;
  const per = months.map(m => ({ m, all: P.wksOfMonth(m), sp: P.monthSpan(m) }));
  const g = startSvc.inspectStart();
  const starts = new Map(depts.map(d => [d.id, startSvc.deptStart(d, g)]));
  const from = per.map(x => x.sp.from).sort()[0], to = per.map(x => x.sp.to).sort().pop();
  const ws = new Set(db.prepare(`SELECT dept_id, week_start FROM week_signs
      WHERE dept_id IN ${inIds} AND week_start >= ? AND week_start <= ?`).all(...ids, from, to)
    .map(r => `${r.dept_id}|${r.week_start}`));
  const days = new Map(); // dept_id → [{date, signed, checked, ng}]
  for (const r of db.prepare(`SELECT r.dept_id, r.date, r.sign_at IS NOT NULL AS signed,
        COUNT(ri.device_id) AS checked, COALESCE(SUM(ri.result = 'ng'), 0) AS ng
      FROM records r LEFT JOIN record_items ri ON ri.record_id = r.id
      WHERE r.dept_id IN ${inIds} AND r.date >= ? AND r.date <= ?
      GROUP BY r.id`).all(...ids, from, to)) {
    if (!days.has(r.dept_id)) days.set(r.dept_id, []);
    days.get(r.dept_id).push(r);
  }
  const want = new Set(months);
  const ms = new Map(recSvc.listMonthSigns({ deptIds: ids })
    .filter(x => want.has(x.month)).map(x => [`${x.deptId}|${x.month}`, x]));
  const out = [];
  const info = workSvc.infos(ids);
  for (const { m, all, sp } of per) {
    const last = sp.to < t ? sp.to : t;
    for (const d of depts) {
      /* 起算日以前的周不要求、不算应巡天数；休息日不算应巡天数、整周休息的周不要求（与手机端 monthState 同一规则） */
      const start = starts.get(d.id);
      const due = W.dueFn(info.get(d.id));
      const wks = P.requiredWeeks(m, start, due);
      const cs = start <= sp.to ? start : null;   // 整个月都在起算日以前：照实统计（同手机端）
      const esp = { from: P.firstWeek(m, start, due), to: sp.to };   // 起算日以前的周当作系统还没启用：范围从要求的第一周算
      const from = cs && cs > esp.from ? cs : esp.from;
      const dueDays = P.countDue(from, last, due);
      const openWeeks = wks.filter(w => P.addDay(w, 6) > t);
      const miss = wks.filter(w => !ws.has(`${d.id}|${w}`));
      let checked = 0, ng = 0, dsign = 0, rsign = 0;
      for (const r of days.get(d.id) || []) {
        if (r.date < esp.from || r.date > esp.to) continue;
        checked += r.checked; ng += r.ng;
        if (r.signed && (!cs || r.date >= cs)) { if (due(r.date)) dsign++; else rsign++; }
      }
      const msj = ms.get(`${d.id}|${m}`) || null;
      out.push({
        deptId: String(d.id), month: m, weeks: wks, allWeeks: all, start, signedWeeks: wks.length - miss.length,
        miss, missDue: miss.filter(w => P.addDay(w, 6) <= t), openWeeks,
        checked, ng, dsign, rsign, dueDays, span: esp, ms: msj,
        started: m <= P.moOf(t), ended: sp.to < t,
        ready: wks.length > 0 && miss.length === 0, locked: !!msj
      });
    }
  }
  return out;
}

module.exports = { unsigned, completion, ngList, NG_SIGN_TEXT, devStatusText, signatures, scopedDepts, deptStart, monthStates };
