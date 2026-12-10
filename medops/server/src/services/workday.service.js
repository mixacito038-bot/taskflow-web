'use strict';
/* 巡检日与休息日（数据读写 + 校验）。判定规则本身在 workday-core.js（服务器、手机端共用一份）。
   - 科室巡检日规则 dept_schedules：每天（默认）/ 工作日，按生效日期；改的时候「从某天起」改，之后的旧安排作废
   - 某天单独安排 dept_day_marks：休息 / 上班（护士长、设备科都能标；巡检员不能）
   - 全院工作日历 work_calendar：法定节假日、调休上班（设备科维护）
   不管改哪样，都不能把「已经周签 / 月签」的周改成缺签：改之前逐天比较改前改后，会多出没签的巡检日就拒绝。 */
const { getDb } = require('../db/connection');
const { E } = require('../plugins/error');
const P = require('./period.service');
const W = require('./workday-core');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = s => DATE_RE.test(String(s)) && P.fmt(P.D(s)) === s;
/* 还没执行迁移 011 的库（例如新后端启动前单独跑体检脚本）：当作没有任何安排（= 每天都要求，同以前） */
function safe(fn, dft) {
  try { return fn(); } catch (e) { if (/no such table/.test(e.message)) return dft; throw e; }
}

function calMap(db = getDb()) {
  return safe(() => {
    const m = {};
    for (const r of db.prepare('SELECT date, kind, name FROM work_calendar ORDER BY date').all()) m[r.date] = { kind: r.kind, name: r.name };
    return m;
  }, {});
}
function calList(db = getDb()) {
  return safe(() => db.prepare('SELECT date, kind, name FROM work_calendar ORDER BY date').all(), []);
}
/* 一次取齐多个科室：{ deptId: info }（info 的形状见 workday-core） */
function infos(deptIds, db = getDb(), cal = calMap(db)) {
  const out = new Map(deptIds.map(id => [+id, { modes: [], marks: {}, cal }]));
  if (!deptIds.length) return out;
  const qs = deptIds.map(() => '?').join(',');
  safe(() => {
    for (const r of db.prepare(`SELECT dept_id, from_date, mode FROM dept_schedules WHERE dept_id IN (${qs}) ORDER BY from_date`).all(...deptIds)) {
      const i = out.get(r.dept_id); if (i) i.modes.push({ from: r.from_date, mode: r.mode });
    }
    for (const r of db.prepare(`SELECT dept_id, date, kind, note, by_name, created_at FROM dept_day_marks WHERE dept_id IN (${qs})`).all(...deptIds)) {
      const i = out.get(r.dept_id); if (i) i.marks[r.date] = { kind: r.kind, note: r.note, by: r.by_name, at: r.created_at };
    }
  }, null);
  return out;
}
function infoOf(deptId, db = getDb()) { return infos([+deptId], db).get(+deptId); }
function dueOf(deptId, db = getDb()) { return W.dueFn(infoOf(deptId, db)); }
/* 给手机端 / 后台用的精简形状（日历单独取，见 /api/work-calendar） */
function publicInfo(info) {
  return { modes: info.modes, marks: info.marks, mode: W.modeOn(info, P.today()) };
}
const modeText = m => (m === 'workday' ? '工作日' : '每天');

/* ---------- 改动前的检查：不能把已签的周 / 月改成缺签 ----------
   dates：可能受影响的日期；before / after：deptId → info。
   某天改后要求日签、改前不要求、这天又没日签：所在周已周签 → 冲突；所在周没周签但所在月已月签 → 冲突。 */
function conflicts(deptIds, dates, before, after, db = getDb()) {
  const out = [];
  if (!deptIds.length || !dates.length) return out;
  const lo = dates[0], hi = dates[dates.length - 1];
  for (const id of deptIds) {
    const b = before.get(+id), a = after.get(+id);
    const changed = dates.filter(d => W.isDue(a, d) && !W.isDue(b, d));
    if (!changed.length) continue;
    const signedDays = new Set(db.prepare('SELECT date FROM records WHERE dept_id = ? AND date >= ? AND date <= ? AND sign_at IS NOT NULL')
      .all(+id, lo, hi).map(r => r.date));
    const ws = new Set(db.prepare('SELECT week_start FROM week_signs WHERE dept_id = ?').all(+id).map(r => r.week_start));
    const ms = new Set(db.prepare('SELECT month FROM month_signs WHERE dept_id = ?').all(+id).map(r => r.month));
    for (const d of changed) {
      if (signedDays.has(d)) continue;
      if (ws.has(P.wkOf(d))) out.push({ deptId: +id, date: d, why: 'week' });
      else if (ms.has(P.signMonthOf(d))) out.push({ deptId: +id, date: d, why: 'month' });
    }
  }
  return out;
}
function conflictMessage(list, db = getDb()) {
  const name = id => (db.prepare('SELECT name FROM depts WHERE id = ?').get(id) || {}).name || `科室#${id}`;
  const shown = list.slice(0, 6).map(c => `${name(c.deptId)} ${c.date.slice(5)}（${c.why === 'week' ? '那一周已周签' : '那个月已月签'}，这天没有日签）`);
  const lastWeek = list.map(c => P.wkOf(c.date)).sort().pop();
  return `改了以后这些已经签过字的日子会变成「缺日签」：${shown.join('；')}${list.length > 6 ? ` 等 ${list.length} 天` : ''}。` +
    `已签的周 / 月不能再改要求；生效日期请选 ${P.addDay(lastWeek, 7)}（之后的周一）或更晚，确需改以前的，请先作废对应的周签 / 月签。`;
}
const daysFrom = (from, to) => { const out = []; for (let d = from; d <= to; d = P.addDay(d, 1)) out.push(d); return out; };
const lastSignDate = (deptIds, db) => {
  if (!deptIds.length) return null;
  const qs = deptIds.map(() => '?').join(',');
  const w = db.prepare(`SELECT MAX(week_start) AS w FROM week_signs WHERE dept_id IN (${qs})`).get(...deptIds).w;
  const m = db.prepare(`SELECT MAX(month) AS m FROM month_signs WHERE dept_id IN (${qs})`).get(...deptIds).m;
  const a = w ? P.addDay(w, 6) : null, b = m ? P.monthSpan(m).to : null;
  return a && b ? (a > b ? a : b) : (a || b);
};

/* ---------- 科室巡检日规则 ---------- */
function getSchedule(deptId, db = getDb()) {
  const info = infoOf(deptId, db);
  return { deptId: String(deptId), mode: W.modeOn(info, P.today()), modes: info.modes,
    marks: Object.entries(info.marks).map(([date, m]) => ({ date, ...m })).sort((x, y) => x.date.localeCompare(y.date)) };
}
/* 从 from 起改成 mode：from 及以后的旧安排作废（以最后一次改动为准）。返回 { changed, before, after } */
function setSchedule(user, deptId, body, db = getDb()) {
  const mode = String((body || {}).mode || '');
  const from = String((body || {}).from || '').trim();
  if (!['daily', 'workday'].includes(mode)) throw E.badInput('巡检日只能选「每天」或「工作日」');
  if (!isDate(from)) throw E.badInput('生效日期格式应为 YYYY-MM-DD');
  if (from < '2000-01-01') throw E.badInput('生效日期太早了，请检查年份');
  const dept = db.prepare('SELECT id, name FROM depts WHERE id = ?').get(+deptId);
  if (!dept) throw E.notFound('科室不存在');
  const before = infos([dept.id], db);
  const cur = before.get(dept.id);
  const nextModes = cur.modes.filter(m => m.from < from).concat([{ from, mode }]);
  const after = new Map([[dept.id, { ...cur, modes: nextModes }]]);
  const end = lastSignDate([dept.id], db);
  if (end && end >= from) {
    const c = conflicts([dept.id], daysFrom(from, end), before, after, db);
    if (c.length) throw E.conflict(conflictMessage(c, db));
  }
  const oldMode = W.modeOn(cur, from);
  if (JSON.stringify(cur.modes) === JSON.stringify(nextModes)) return { changed: false, dept, from, mode, oldMode };
  db.transaction(() => {
    db.prepare('DELETE FROM dept_schedules WHERE dept_id = ? AND from_date >= ?').run(dept.id, from);
    db.prepare('INSERT INTO dept_schedules (dept_id, from_date, mode, created_at, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(dept.id, from, mode, new Date().toISOString(), user ? user.id : null);
  })();
  return { changed: true, dept, from, mode, oldMode };
}

/* ---------- 某天单独安排 ---------- */
/* kind = 'rest' | 'work' | ''（恢复默认）。这天所在的周已周签 / 所属月已月签：记录已锁定，不能再改 */
function setMark(user, deptId, date, body, db = getDb()) {
  const kind = String((body || {}).kind || '');
  const note = String((body || {}).note || '').trim().slice(0, 60);
  if (!isDate(date)) throw E.badInput('日期格式应为 YYYY-MM-DD');
  if (!['rest', 'work', ''].includes(kind)) throw E.badInput('只能设为「休息」「上班」或恢复默认');
  const dept = db.prepare('SELECT id, name FROM depts WHERE id = ?').get(+deptId);
  if (!dept) throw E.notFound('科室不存在');
  if (db.prepare('SELECT 1 FROM week_signs WHERE dept_id = ? AND week_start = ?').get(dept.id, P.wkOf(date))) {
    throw E.locked(`${date} 所在的周已经周签，不能再改这一天的安排（确需修改，请设备科先作废周签）`);
  }
  if (db.prepare('SELECT 1 FROM month_signs WHERE dept_id = ? AND month = ?').get(dept.id, P.signMonthOf(date))) {
    throw E.locked(`${date} 所属的月份已经月签，不能再改这一天的安排（确需修改，请设备科先作废月签）`);
  }
  const cur = infoOf(dept.id, db);
  const old = cur.marks[date] || null;
  const was = W.dayInfo(cur, date);
  if (!kind) db.prepare('DELETE FROM dept_day_marks WHERE dept_id = ? AND date = ?').run(dept.id, date);
  else {
    db.prepare(`INSERT INTO dept_day_marks (dept_id, date, kind, note, created_at, created_by, by_name) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dept_id, date) DO UPDATE SET kind = excluded.kind, note = excluded.note, created_at = excluded.created_at,
        created_by = excluded.created_by, by_name = excluded.by_name`)
      .run(dept.id, date, kind, note, new Date().toISOString(), user ? user.id : null, user ? (user.displayName || user.username || '') : '');
  }
  const now = W.dayInfo(infoOf(dept.id, db), date);
  return { dept, date, kind, note, old, was, now };
}

/* ---------- 全院工作日历 ---------- */
/* 一次改一段：from～to（最多 62 天）都设为 kind（'rest' 放假 / 'work' 调休上班 / '' 删除），name 如「春节」 */
function setCalendar(user, body, db = getDb()) {
  const b = body || {};
  const from = String(b.from || '').trim(), to = String(b.to || b.from || '').trim();
  const kind = String(b.kind || ''), name = String(b.name || '').trim().slice(0, 20);
  if (!isDate(from) || !isDate(to)) throw E.badInput('日期格式应为 YYYY-MM-DD');
  if (to < from) throw E.badInput('结束日期不能早于开始日期');
  if (P.countDue(from, to) > 62) throw E.badInput('一次最多设 62 天');
  if (!['rest', 'work', ''].includes(kind)) throw E.badInput('只能设为「放假」「调休上班」或删除');
  if (kind && !name) throw E.badInput('请写上名称，如「春节」「国庆节」');
  const dates = daysFrom(from, to);
  // 只影响「工作日」科室：逐个科室比较改前改后
  const ids = db.prepare('SELECT id FROM depts').all().map(r => r.id);
  const before = infos(ids, db);
  const cal = { ...calMap(db) };
  for (const d of dates) { if (kind) cal[d] = { kind, name }; else delete cal[d]; }
  const after = new Map([...before].map(([id, i]) => [id, { ...i, cal }]));
  const c = conflicts(ids, dates, before, after, db);
  if (c.length) throw E.conflict(conflictMessage(c, db));
  const at = new Date().toISOString();
  db.transaction(() => {
    for (const d of dates) {
      if (!kind) db.prepare('DELETE FROM work_calendar WHERE date = ?').run(d);
      else db.prepare(`INSERT INTO work_calendar (date, kind, name, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(date) DO UPDATE SET kind = excluded.kind, name = excluded.name, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
        .run(d, kind, name, at, user ? user.id : null);
    }
  })();
  return { from, to, kind, name, days: dates.length };
}

module.exports = { calMap, calList, infos, infoOf, dueOf, publicInfo, modeText, conflicts, getSchedule, setSchedule, setMark, setCalendar, isDate };
