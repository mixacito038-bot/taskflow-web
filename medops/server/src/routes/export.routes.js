'use strict';
const { E } = require('../plugins/error');
const exportSvc = require('../services/export.service');
const oplog = require('../services/oplog.service');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const { getDb } = require('../db/connection');
/* 中文文件名：filename* 放在前面（RFC 5987，浏览器与后台下载函数都优先认它），filename 留 ASCII 兜底 */
const disposition = (ascii, zh) =>
  `attachment; filename*=UTF-8''${encodeURIComponent(zh)}; filename="${ascii}"`;
const deptName = id => { const d = getDb().prepare('SELECT name FROM depts WHERE id = ?').get(+id); return d ? d.name : String(id); };

/* 导出：equip/admin；Bearer 或 Cookie（供 <a> 直接下载）；限流 20/min/用户 */
module.exports = async function exportRoutes(app, opts) {
  const cfg = opts.cfg;
  const guard = [app.authAny, app.requireRole('dept', 'equip', 'admin')];   // 护士长（科室后台）只能导出本科室
  const rl = {
    rateLimit: {
      max: cfg.rl.export, timeWindow: '1 minute',
      keyGenerator: req => req.headers.authorization || (req.headers.cookie || req.ip)
    }
  };

  app.get('/api/export/monthly.xlsx', { preHandler: guard, config: rl }, async (req, reply) => {
    const { deptId, month } = req.query;
    if (!deptId || !month) throw E.badInput('deptId 与 month 必填');
    app.assertDeptScope(req.user, +deptId);
    const buf = await exportSvc.monthlyXlsx(+deptId, month);
    oplog.write({ req, action: 'export_monthly', target: `${deptName(deptId)} · ${month} 月报`, summary: '导出巡检月报（Excel）', detail: `deptId=${+deptId} month=${month}` });
    reply.header('Content-Disposition', disposition(`monthly-${+deptId}-${month}.xlsx`, `巡检月报_${deptName(deptId)}_${month}.xlsx`)).type(XLSX_MIME);
    return reply.send(buf);
  });

  /* 合并月报：某科室 + 全部下属科室（科室树）一个 Excel；护士长只含自己范围内的 */
  app.get('/api/export/monthly-tree.xlsx', { preHandler: guard, config: rl }, async (req, reply) => {
    const { deptId, month } = req.query;
    if (!deptId || !month) throw E.badInput('deptId 与 month 必填');
    app.assertDeptScope(req.user, +deptId);
    const out = await exportSvc.monthlyTreeXlsx(+deptId, month, app.visibleDeptIds(req.user));
    oplog.write({ req, action: 'export_monthly', target: `${out.root.name}（含下属 ${out.count} 个科室）· ${month} 合并月报`,
      summary: '导出合并月报（Excel，含下属科室）', detail: `deptId=${+deptId} month=${month} tree=1 n=${out.count}` });
    reply.header('Content-Disposition', disposition(`monthly-tree-${+deptId}-${month}.xlsx`, `巡检月报_${out.root.name}（含下属科室）_${month}.xlsx`)).type(XLSX_MIME);
    return reply.send(out.buf);
  });

  app.get('/api/export/ng.xlsx', { preHandler: guard, config: rl }, async (req, reply) => {
    const { from, to } = req.query;
    for (const v of [from, to]) if (v && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw E.badInput('日期格式应为 YYYY-MM-DD');
    const deptId = req.query.deptId ? +req.query.deptId : null;
    if (deptId != null && !getDb().prepare('SELECT 1 FROM depts WHERE id = ?').get(deptId)) throw E.notFound('科室不存在');
    const sign = req.query.sign || undefined;
    if (sign && !['signed', 'unsigned'].includes(sign)) throw E.badInput('sign 只能是 signed / unsigned');
    if (deptId != null) app.assertDeptScope(req.user, deptId);
    const buf = await exportSvc.ngXlsx(app.visibleDeptIds(req.user), { from, to, deptId, sign });
    const span = `${from || '全部'}_${to || '全部'}`;
    oplog.write({ req, action: 'export_ng', target: `异常清单 ${deptId != null ? deptName(deptId) : '全部科室'} ${from || '最早'} ~ ${to || '至今'}`,
      summary: `导出异常清单（Excel）${sign ? (sign === 'signed' ? '，只含已签字' : '，只含未签字') : ''}`, detail: `deptId=${deptId ?? ''} from=${from || ''} to=${to || ''} sign=${sign || ''}` });
    reply.header('Content-Disposition', disposition(`ng-${deptId || 'all'}-${from || 'all'}-${to || 'all'}.xlsx`,
      `异常清单_${deptId != null ? deptName(deptId) + '_' : ''}${span}.xlsx`)).type(XLSX_MIME);
    return reply.send(buf);
  });
};
