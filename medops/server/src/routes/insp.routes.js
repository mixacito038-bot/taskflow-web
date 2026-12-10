'use strict';
const fs = require('fs');
const oplog = require('../services/oplog.service');
const { getDb } = require('../db/connection');
const { E } = require('../plugins/error');
const recSvc = require('../services/record.service');
const fileSvc = require('../services/file.service');
const statsSvc = require('../services/stats.service');
const DC = require('../services/device-code');

/* startDate：科室从哪天开始算「应巡」（建科室当天，或更早的第一条记录）。
   手机端的未签提醒据此不追溯建科室之前的日子 */
/* work：巡检日规则和单独安排（手机端据此判断哪天是休息日，工作日历另取 /api/work-calendar） */
const workSvc = require('../services/workday.service');
const deptJson = (d, info) => ({ id: String(d.id), name: d.name, parentId: d.parent_id != null ? String(d.parent_id) : '', code: d.code, sort: d.sort, status: d.status,
  startDate: statsSvc.deptStart(d), work: workSvc.publicInfo(info || workSvc.infoOf(d.id)) });
const deptsJson = rows => { const info = workSvc.infos(rows.map(r => r.id)); return rows.map(r => deptJson(r, info.get(r.id))); };
const deviceJson = v => ({ id: String(v.id), deptId: String(v.dept_id), catName: v.cat_name,
  code: v.code, name: v.name, model: v.model, location: v.location, status: v.status, sort: v.sort });
const memberJson = m => ({ id: String(m.id), deptId: String(m.dept_id), name: m.name, title: m.title,
  status: m.status, sort: m.sort });

module.exports = async function inspRoutes(app) {
  const db = () => getDb();

  /* ---------- 基础数据（按角色过滤范围） ---------- */
  app.get('/api/depts', { preHandler: [app.auth] }, async req => {
    const ids = app.visibleDeptIds(req.user);
    if (ids == null) return deptsJson(db().prepare('SELECT * FROM depts ORDER BY sort, id').all());
    if (!ids.length) return [];
    return deptsJson(db().prepare(`SELECT * FROM depts WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY sort, id`)
      .all(...ids));
  });
  /* 全院工作日历（法定节假日 / 调休上班）：所有登录角色都能读，手机端判断休息日用 */
  app.get('/api/work-calendar', { preHandler: [app.auth] }, async () => workSvc.calList());

  app.get('/api/depts/:id', { preHandler: [app.auth] }, async req => {
    app.assertDeptScope(req.user, +req.params.id);
    const d = db().prepare('SELECT * FROM depts WHERE id = ?').get(+req.params.id);
    if (!d) throw E.notFound('科室不存在');
    return deptJson(d);
  });

  app.get('/api/devices', { preHandler: [app.auth] }, async req => {
    const deptId = +(req.query.deptId || 0);
    if (!deptId) throw E.badInput('缺少 deptId');
    app.assertDeptScope(req.user, deptId);
    return db().prepare(`SELECT * FROM devices WHERE dept_id = ? ORDER BY sort, ${DC.SQL_ORDER()}`).all(deptId).map(deviceJson);
  });

  app.get('/api/members', { preHandler: [app.auth] }, async req => {
    const deptId = +(req.query.deptId || 0);
    if (!deptId) throw E.badInput('缺少 deptId');
    app.assertDeptScope(req.user, deptId);
    return db().prepare('SELECT * FROM members WHERE dept_id = ? ORDER BY sort, id').all(deptId).map(memberJson);
  });

  /* ---------- 日巡检记录 ---------- */
  /* limit=N：只要最近 N 条（按日期从新到旧，最多 1000）；active=1：只要启用中的科室。
     手机端「记录」页只显示最近 150 条，以前要把 120 天里全院的记录（含每台设备的勾选）全拉下来再挑 */
  app.get('/api/records', { preHandler: [app.auth] }, async req => {
    const { deptId, from, to } = req.query;
    const limit = /^\d+$/.test(String(req.query.limit || '')) ? Math.min(+req.query.limit, 1000) || null : null;
    const active = req.query.active === '1';
    if (deptId) {
      app.assertDeptScope(req.user, +deptId);
      return recSvc.listRecords({ deptId: +deptId, from, to, limit, active });
    }
    return recSvc.listRecords({ deptIds: app.visibleDeptIds(req.user), from, to, limit, active });
  });

  app.get('/api/records/:deptId/:date', { preHandler: [app.auth] }, async req => {
    app.assertDeptScope(req.user, +req.params.deptId);
    const r = recSvc.getRecord(+req.params.deptId, req.params.date);
    if (!r) throw E.notFound('该日无巡检记录');
    /* 这天勾过的设备的编码、名称（含后来调到别的科室的）：科室后台只能列本科室台账，
       不带上的话，调走的设备在明细里只能显示成「台账中已不存在」 */
    const ids = Object.keys(r.checks || {}).map(Number).filter(Boolean);
    r.deviceInfo = {};
    if (ids.length) {
      for (const v of db().prepare(`SELECT id, dept_id, code, name, cat_name, status FROM devices WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids)) {
        r.deviceInfo[String(v.id)] = { id: String(v.id), deptId: String(v.dept_id), code: v.code, name: v.name, catName: v.cat_name, status: v.status };
      }
    }
    return r;
  });

  app.put('/api/records/:deptId/:date', {
    preHandler: [app.auth, app.requireRole('inspector')]
  }, async req => {
    app.assertDeptScope(req.user, +req.params.deptId);
    return recSvc.putRecord(req.user, +req.params.deptId, req.params.date, req.body || {});
  });

  app.post('/api/records/:deptId/:date/sign', {
    preHandler: [app.auth, app.requireRole('inspector')]
  }, async req => {
    app.assertDeptScope(req.user, +req.params.deptId);
    const r = recSvc.signRecord(req.user, +req.params.deptId, req.params.date, req.body || {});
    const vals = Object.values(r.checks || {});
    oplog.write({ req, action: 'sign_day', target: `${oplog.deptNames([r.deptId])} · ${r.date} 日签`,
      summary: `日签：勾选 ${vals.length} 台，其中异常 ${vals.filter(v => v === 'ng').length} 台；这一天已锁定`, detail: `recordId=${r.id}` });
    return r;
  });

  /* ---------- 周签 ---------- */
  app.get('/api/weeksigns', { preHandler: [app.auth] }, async req => {
    const { deptId, from, to } = req.query;
    if (deptId) {
      app.assertDeptScope(req.user, +deptId);
      return recSvc.listWeekSigns({ deptId: +deptId, from, to });
    }
    return recSvc.listWeekSigns({ deptIds: app.visibleDeptIds(req.user), from, to });
  });

  app.post('/api/weeksigns/:deptId/:week/sign', {
    preHandler: [app.auth, app.requireRole('dept')]
  }, async req => {
    app.assertDeptScope(req.user, +req.params.deptId);
    const w = recSvc.signWeek(req.user, +req.params.deptId, req.params.week, req.body || {});
    oplog.write({ req, action: 'sign_week', target: `${oplog.deptNames([w.deptId])} · ${w.week} 起的一周 周签`,
      summary: `周签（确认人 ${w.sign.name}）：${w.stat.days} 天、${w.stat.checked} 台次、异常 ${w.stat.ng} 台次；这一周已锁定`, detail: `weekSignId=${w.id}` });
    return w;
  });

  /* ---------- 月签 ---------- */
  app.get('/api/monthsigns', { preHandler: [app.auth] }, async req => {
    const { deptId, year } = req.query;
    if (deptId) {
      app.assertDeptScope(req.user, +deptId);
      return recSvc.listMonthSigns({ deptId: +deptId, year });
    }
    return recSvc.listMonthSigns({ deptIds: app.visibleDeptIds(req.user), year });
  });

  app.post('/api/monthsigns/:deptId/:month/sign', {
    preHandler: [app.auth, app.requireRole('equip', 'admin')]
  }, async req => {
    const m = recSvc.signMonth(req.user, +req.params.deptId, req.params.month, req.body || {});
    oplog.write({ req, action: 'sign_month', target: `${oplog.deptNames([m.deptId])} · ${m.month} 月签`,
      summary: `月签：${m.stat.weeks} 周、${m.stat.checked} 台次、异常 ${m.stat.ng} 台次；整月已锁定`, detail: `monthSignId=${m.id}` });
    return m;
  });

  /* ---------- 签名图（Bearer 或 Cookie；范围校验） ---------- */
  app.get('/api/files/:id', { preHandler: [app.authAny] }, async (req, reply) => {
    const f = fileSvc.getFile(req.params.id);
    if (!f || !fs.existsSync(f.abs)) throw E.notFound('文件不存在');
    const deptId = fileSvc.fileDeptId(f.id);
    /* 没有任何签字引用的文件（签字已被作废）只有设备科/管理员能看（核对作废记录用）；
       以前对这类文件不做范围校验，任何登录用户知道文件号就能看别科室作废掉的签名 */
    if (deptId != null) app.assertDeptScope(req.user, deptId);
    else if (req.user.role !== 'equip' && req.user.role !== 'admin') throw E.notFound('文件不存在');
    const etag = `"${f.sha256}"`;
    reply.header('ETag', etag).header('Cache-Control', 'private, max-age=86400');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    reply.type(f.mime);
    return reply.send(fs.createReadStream(f.abs));
  });
};
