'use strict';
const fs = require('fs');
const ExcelJS = require('exceljs');
const { getDb } = require('../db/connection');
const { E } = require('../plugins/error');
const P = require('./period.service');
const startSvc = require('./start.service');
const fileSvc = require('./file.service');
const statsSvc = require('./stats.service');
const deptTree = require('./dept-tree.service');
const workSvc = require('./workday.service');
const W = require('./workday-core');
const { byCode } = require('./device-code');
const { REC_SELECT, WS_SELECT, MS_SELECT } = require('./record.service');

function daysOfMonth(month) {
  const d = P.D(`${month}-01`); d.setMonth(d.getMonth() + 1); d.setDate(0);
  const n = d.getDate();
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}

function embedSign(wb, ws, fileId, row, col) {
  const f = fileSvc.getFile(fileId);
  if (!f || !fs.existsSync(f.abs)) return;
  const imgId = wb.addImage({ buffer: fs.readFileSync(f.abs), extension: 'png' });
  // tl 用 0-based 列/行；ext 像素定位
  ws.addImage(imgId, { tl: { col, row: row - 1 }, ext: { width: 110, height: 44 } });
  ws.getRow(row).height = 36;
}

/* 月报矩阵的设备行 = 该月在本科室实际巡检过的设备 ∪ 本科室当前在用、该月之前已建档的设备。
   ⚠ 旧版只取「当前台账里属于本科室的设备」：设备一调拨，它在原科室历史月报里的整行（连同 ✗）
   消失，同一份文件的异常清单却还有它；调入科室的历史月报又凭空多出一整行空白，像整月漏检。
   已月签归档的月报不能随台账变动而变。
   当前在用设备整月没有巡检记录会显示为空行（真实漏检）；但该月在别的科室被巡检过的
   （月中调拨进来的）不算本科室漏检，不出空行。 */
function monthDevices(deptId, month, monthEnd, itemMap) {
  const db = getDb();
  const seen = new Set([...itemMap.values()].map(it => it.device_id));
  const elsewhere = new Set(db.prepare(`SELECT DISTINCT ri.device_id FROM record_items ri JOIN records r ON r.id = ri.record_id
    WHERE r.dept_id <> ? AND r.date LIKE ? || '-%'`).all(deptId, month).map(r => r.device_id));
  const rows = [...seen].map(id => db.prepare(`SELECT v.*, d.name AS now_dept FROM devices v
    JOIN depts d ON d.id = v.dept_id WHERE v.id = ?`).get(id)).filter(Boolean);
  for (const v of db.prepare("SELECT * FROM devices WHERE dept_id = ? AND status = 'in_use'").all(deptId)) {
    if (seen.has(v.id) || elsewhere.has(v.id) || P.shDateOf(v.created_at) > monthEnd) continue;
    rows.push(v);
  }
  return rows
    .map(v => ({ ...v, label: v.dept_id !== deptId ? `${v.name}（现属${v.now_dept}）` : v.name }))
    .sort((a, b) => (a.dept_id !== deptId) - (b.dept_id !== deptId) || a.sort - b.sort || byCode(a, b));
}

/* 月报：设备×日期矩阵(✓/✗) + 异常清单 + 三级签名（嵌图） */
async function monthlyXlsx(deptId, month) {
  const db = getDb();
  deptId = +deptId;
  const dept = db.prepare('SELECT * FROM depts WHERE id = ?').get(deptId);
  if (!dept) throw E.notFound('科室不存在');
  if (!P.isMonth(month)) throw E.badInput('month 格式必须是 YYYY-MM（月份 01–12）');
  const wb = new ExcelJS.Workbook();
  addMonthSheets(wb, dept, month, '');
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* Excel 工作表名：最长 31 个字，不能有 []:*?/\ */
const sheetName = (prefix, base) => {
  const clean = String(prefix).replace(/[[\]:*?/\\]/g, '');
  return (clean ? clean.slice(0, 31 - base.length - 1) + '·' : '') + base;
};

/* 合并月报：某科室 + 全部下属科室（科室树）一个 Excel。
   第 1 张「汇总」：各科室和合计的应巡天数、已日签、台次、异常、周签、月签；后面每个科室各自的巡检记录、异常清单、签字。
   scopeIds：只含这些科室（护士长的范围）；null = 全院 */
async function monthlyTreeXlsx(rootId, month, scopeIds) {
  const db = getDb();
  const root = db.prepare('SELECT * FROM depts WHERE id = ?').get(+rootId);
  if (!root) throw E.notFound('科室不存在');
  if (!P.isMonth(month)) throw E.badInput('month 格式必须是 YYYY-MM（月份 01–12）');
  const ids = deptTree.expand([root.id]).filter(id => scopeIds == null || scopeIds.includes(id));
  const depts = ids.map(id => db.prepare('SELECT * FROM depts WHERE id = ?').get(id));
  // 层级缩进：汇总表里看得出谁是谁的下属
  const depth = new Map([[root.id, 0]]);
  for (const d of depts) if (d.id !== root.id) depth.set(d.id, (depth.get(d.parent_id) ?? 0) + 1);
  const comp = new Map(statsSvc.completion(ids, month).map(c => [+c.deptId, c]));
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('汇总');
  ws.addRow([`急救设备巡检月报（合并）· ${root.name}（含下属科室）· ${month}`]).font = { bold: true, size: 14 };
  ws.mergeCells(1, 1, 1, 7);
  ws.addRow(['科室', '应巡天数（不含休息日）', '已日签天数', '巡检台次', '异常台次', '周签', '月签']).font = { bold: true };
  [28, 10, 12, 10, 10, 10, 10].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  const sum = { due: 0, signed: 0, checked: 0, ng: 0, ws: 0, wt: 0, ms: 0 };
  for (const d of depts) {
    const c = comp.get(d.id) || { dueDays: 0, signedDays: 0, checked: 0, ng: 0, weekSigned: 0, weekTotal: 0, monthSigned: false };
    ws.addRow([`${'　'.repeat(depth.get(d.id) || 0)}${d.name}${d.status === 'off' ? '（已停用）' : ''}`, c.dueDays, c.signedDays, c.checked, c.ng,
      `${c.weekSigned}/${c.weekTotal}`, c.monthSigned ? '已月签' : '未月签']);
    sum.due += c.dueDays; sum.signed += c.signedDays; sum.checked += c.checked; sum.ng += c.ng;
    sum.ws += c.weekSigned; sum.wt += c.weekTotal; if (c.monthSigned) sum.ms++;
  }
  ws.addRow([`合计（${depts.length} 个科室）`, sum.due, sum.signed, sum.checked, sum.ng, `${sum.ws}/${sum.wt}`, `${sum.ms}/${depts.length} 已月签`]).font = { bold: true };
  ws.addRow([]);
  ws.addRow(['说明：每个科室各自日签、周签、月签；后面各张表是每个科室自己的巡检记录、异常清单和签字（表名前是科室名）。']);
  const used = new Set();
  depts.forEach((d, i) => {
    let prefix = d.name;   // 截断后重名（名字前 20 多个字一样）时加序号，Excel 不允许同名工作表
    if (used.has(sheetName(prefix, '巡检记录'))) prefix = `${i + 1}.${d.name}`;
    used.add(sheetName(prefix, '巡检记录'));
    addMonthSheets(wb, d, month, prefix);
  });
  return { buf: Buffer.from(await wb.xlsx.writeBuffer()), root, count: depts.length };
}

/* 往工作簿里加一个科室的月报三张表（prefix 不为空时加在表名前，合并月报用） */
function addMonthSheets(wb, dept, month, prefix) {
  const db = getDb();
  const deptId = dept.id;

  /* 巡检起算日以后才算：以前的日子当作系统还没启用，月报不列（整个月都在起算日以前的，按科室自己的起算日照实导出） */
  let start = startSvc.deptStart(dept);
  if (start > P.monthSpan(month).to) start = startSvc.ownStart(dept);
  const from = start > `${month}-01` ? start : `${month}-01`;
  const days = daysOfMonth(month).filter(d => d >= from);
  if (!days.length) days.push(...daysOfMonth(month).slice(-1));   // 起算日落在下个月初（月签覆盖范围内）：至少留一列
  const recs = db.prepare(`${REC_SELECT} WHERE r.dept_id = ? AND r.date LIKE ? || '-%' AND r.date >= ?`).all(deptId, month, from);
  const recByDate = new Map(recs.map(r => [r.date, r]));
  const itemMap = new Map(); // `${date}|${deviceId}` → result
  for (const r of recs) {
    for (const it of db.prepare('SELECT * FROM record_items WHERE record_id = ?').all(r.id)) {
      itemMap.set(`${r.date}|${it.device_id}`, it);
    }
  }
  const devices = monthDevices(deptId, month, days[days.length - 1], itemMap);
  /* 休息日（周末 / 节假日 / 科室安排休息）：列灰底、表头标「休」，不要求日签；有人巡检了照常记 */
  const info = workSvc.infoOf(deptId, db);
  const due = W.dueFn(info);
  const rest = new Set(days.filter(d => !due(d)));
  const WD = '日一二三四五六';
  const GREY = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };

  /* Sheet1 矩阵 */
  const ws = wb.addWorksheet(sheetName(prefix, '巡检记录'));
  ws.addRow([`急救设备巡检月报 · ${dept.name} · ${month}${from > `${month}-01` ? `（${from.slice(5)} 起）` : ''}`]);
  ws.mergeCells(1, 1, 1, 3 + days.length);
  ws.getRow(1).font = { bold: true, size: 14 };
  const head = ['设备编码', '设备名称', '品类', ...days.map(d => `${+d.slice(8, 10)}\n${WD[W.weekday(d)]}${rest.has(d) ? '\n休' : ''}`)];
  const hr = ws.addRow(head);
  hr.font = { bold: true };
  hr.height = rest.size ? 44 : 30;
  ws.getColumn(1).width = 14; ws.getColumn(2).width = 20; ws.getColumn(3).width = 12;
  for (let i = 0; i < days.length; i++) ws.getColumn(4 + i).width = 3.6;
  const paint = row => {
    days.forEach((d, i) => {
      const c = row.getCell(4 + i);
      c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      if (rest.has(d)) c.fill = GREY;
    });
  };
  paint(hr);
  for (const dv of devices) {
    paint(ws.addRow([dv.code, dv.label, dv.cat_name, ...days.map(d => {
      const it = itemMap.get(`${d}|${dv.id}`);
      return it ? (it.result === 'ok' ? '✓' : '✗') : '';
    })]));
  }
  paint(ws.addRow(['日签', '', '', ...days.map(d => { const r = recByDate.get(d); return r && r.sign_at ? '✓' : rest.has(d) ? '休' : ''; })]));
  /* 汇总与巡检日说明（与统计页、合并月报的「应巡天数 / 已日签」同一口径：截至今天、只算巡检日） */
  const c = statsSvc.completion([deptId], month)[0];
  ws.addRow([]);
  if (c) {
    ws.addRow([`应巡 ${c.dueDays} 天（不含休息日，截至今天）　已日签 ${c.signedDays} 天` +
      `${c.dueDays > c.signedDays ? `　缺 ${c.dueDays - c.signedDays} 天` : ''}　休息日 ${rest.size} 天${c.restSigned ? `（其中 ${c.restSigned} 天有人巡检并签字）` : ''}` +
      `　周签 ${c.weekSigned}/${c.weekTotal}　${c.monthSigned ? '已月签' : '未月签'}`]);
  }
  const modes = [...new Set(days.map(d => W.modeOn(info, d)))];
  const change = info.modes.find(m => m.from > days[0] && m.from <= days[days.length - 1]);
  ws.addRow([`巡检日：${modes.includes('workday')
    ? (modes.length > 1 ? `${change ? change.from.slice(5) + ' 起' : ''}改为工作日；` : '') + '工作日（周一到周五；法定节假日休息、调休上班日巡检），周末不要求日签'
    : '每天（节假日也要求日签）'}。灰色「休」列为休息日：不要求日签，有人巡检的照常记录。`]);
  const marks = days.filter(d => info.marks[d]).map(d => {
    const m = info.marks[d];
    return `${d.slice(5)} ${m.kind === 'rest' ? '休息' : '上班'}${m.by ? `（${m.by} 安排${m.note ? '：' + m.note : ''}）` : m.note ? `（${m.note}）` : ''}`;
  });
  if (marks.length) ws.addRow([`科室单独安排：${marks.join('；')}`]);
  const cal = modes.includes('workday') ? days.filter(d => info.cal[d] && !info.marks[d] && W.modeOn(info, d) === 'workday')
    .map(d => `${d.slice(5)} ${info.cal[d].name}${info.cal[d].kind === 'rest' ? '放假' : '调休上班'}`) : [];
  if (cal.length) ws.addRow([`工作日历：${cal.join('；')}`]);

  /* Sheet2 异常清单 */
  const ws2 = wb.addWorksheet(sheetName(prefix, '异常清单'));
  /* 「日签」列：月报随时都能导，月中导出时有些天还没签或签字被作废，异常要能看出是不是已签字确认的 */
  ws2.addRow(['日期', '设备编码', '设备名称', '品类', '异常说明', '巡检员', '日签']).font = { bold: true };
  [12, 14, 20, 12, 40, 12, 18].forEach((w, i) => { ws2.getColumn(i + 1).width = w; });
  for (const x of statsSvc.ngList(null, { from, to: `${month}-31`, deptId })) {
    ws2.addRow([x.date, x.deviceCode, x.deviceName, x.catName, x.note, x.inspectorName, statsSvc.NG_SIGN_TEXT(x)]);
  }

  /* Sheet3 签字（三级，嵌图） */
  const ws3 = wb.addWorksheet(sheetName(prefix, '签字'));
  [12, 12, 10, 24, 18, 20].forEach((w, i) => { ws3.getColumn(i + 1).width = w; });
  ws3.addRow(['级别', '周期', '签字人', '意见', '时间', '签名']).font = { bold: true };
  let r = 1;
  for (const d of days) {
    const rec = recByDate.get(d);
    if (!rec || !rec.sign_at) continue;
    r = ws3.addRow(['日签', d, rec.sign_user_live || rec.sign_name, rec.sign_opinion || '', rec.sign_at, '']).number;
    embedSign(wb, ws3, rec.sign_file_id, r, 5);
  }
  const reqW = new Set(P.requiredWeeks(month, start, due));
  for (const w of db.prepare(`${WS_SELECT} WHERE w.dept_id = ? AND w.week_start LIKE ? || '-%' ORDER BY w.week_start`).all(deptId, month).filter(x => reqW.has(x.week_start))) {
    r = ws3.addRow(['周签', `${w.week_start} 起`, w.member_live != null ? w.member_live : w.sign_name, w.sign_opinion || '', w.sign_at, '']).number;
    embedSign(wb, ws3, w.sign_file_id, r, 5);
  }
  const ms = db.prepare(`${MS_SELECT} WHERE ms.dept_id = ? AND ms.month = ?`).get(deptId, month);
  if (ms) {
    // 月签覆盖的是归属本月的各周（周一在本月），首尾可能跨到上月末、下月初，写明范围免得对不上
    const span = P.monthSpan(month); span.from = [...reqW][0] || span.from;
    r = ws3.addRow(['月签', `${month}（${span.from.slice(5)}～${span.to.slice(5)}）`, ms.signer_live || ms.sign_name,
      ms.sign_opinion || '', ms.sign_at, '']).number;
    embedSign(wb, ws3, ms.sign_file_id, r, 5);
  }
}

/* 异常清单表（deptId 可选：与页面上的科室筛选一致，旧版忽略科室条件、总是导出全院） */
async function ngXlsx(deptIds, { from, to, deptId, sign }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('异常清单');
  ws.addRow(['日期', '科室', '设备编码', '设备名称', '品类', '异常说明', '巡检员', '当日签字', '设备现状']).font = { bold: true };
  [12, 14, 14, 20, 12, 40, 12, 18, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  for (const x of statsSvc.ngList(deptIds, { from, to, deptId, sign })) {
    ws.addRow([x.date, x.deptName, x.deviceCode, x.deviceName, x.catName, x.note, x.inspectorName,
      statsSvc.NG_SIGN_TEXT(x), statsSvc.devStatusText(x.deviceStatus)]);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* 设备导入模板。示例行单独放第 2 张表：导入只读第 1 张表（import.service 取 worksheets[0]），
   用户忘删示例也不会凭空多出一台「JZ-CD-001」 */
const TPL_HEADER = ['科室名称', '设备品类', '设备编码', '设备名称', '型号', '位置', '状态', '有效期', '提醒提前天数', '序列号'];
const TPL_WIDTHS = [14, 14, 16, 20, 16, 16, 10, 14, 14, 20];
const TPL_SERIAL_COL = 10;

async function importTemplateXlsx() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('设备导入');
  ws.addRow(TPL_HEADER).font = { bold: true };
  TPL_WIDTHS.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  // 序列号整列设成文本：长数字不被改成科学计数法、不丢后几位，开头的 0 也保留
  ws.getColumn(TPL_SERIAL_COL).numFmt = '@';

  const demo = wb.addWorksheet('填写示例（勿改此表）');
  demo.addRow(TPL_HEADER).font = { bold: true };
  TPL_WIDTHS.forEach((w, i) => { demo.getColumn(i + 1).width = w; });
  demo.getColumn(TPL_SERIAL_COL).numFmt = '@';
  demo.addRow(['急诊科', '除颤仪', 'JZ-CD-001', '除颤监护仪', 'XD-100', '抢救室', '在用', '2027-03-15', 30, 'CD21A0458']);
  demo.addRow(['重症医学科', '呼吸机', 'ICU-HX-001', '有创呼吸机', 'Savina300', '1 床', '在用', '', '', '']);
  demo.addRow(['急诊科', '简易呼吸器', '/', '简易呼吸器（成人）', '', '抢救室', '在用', '', '', '/']);
  demo.addRow([]);
  demo.addRow(['说明：请把设备填进第 1 张表「设备导入」，本表仅供参照，导入时不会被读取。']);
  demo.addRow(['「科室名称」须与系统中已建科室完全一致。']);
  demo.addRow(['「设备编码」不能重复，重复导入会更新同编码的设备；没有编码的填「/」（可以多台都填「/」）。']);
  demo.addRow(['  编码是「/」的设备，重新导入时先按序列号、再按「科室 + 品类 + 名称 + 型号 + 位置」对应原来那台，不会重复新增；这几项要改请到后台「设备台账」里改。']);
  demo.addRow(['「状态」可填：在用 / 维修 / 停用 / 报废。留空：新设备默认为在用；系统里已有的设备不改动原状态。']);
  demo.addRow(['「有效期」填除颤电极片、急救药品等的到期日，格式 2027-03-15（必须年月日填全）；设备本身没有有效期就留空。']);
  demo.addRow(['「提醒提前天数」到期前多少天开始提醒，留空表示用默认 30 天。']);
  demo.addRow(['⚠ 重新导入时，有效期两列留空表示「本次不改动」，不会清掉系统里已录好的到期日；要清空请在该格填「无」。']);
  demo.addRow(['「状态」必须是上面四个词之一，写「正常」「使用中」这类同义词会整行导入失败并提示。']);
  demo.addRow(['「序列号」选填，填设备铭牌上的出厂序列号（S/N），不能重复；没有序列号的填「/」（可以重复）；留空表示本次不改动。']);
  demo.addRow(['  这一列已设成文本格式，长数字、开头的 0 都会原样保留；从别处粘贴时请用「选择性粘贴 → 数值」，以免把格式一起覆盖掉。']);

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* 科室导入模板（示例同样放第 2 张表，导入只读第 1 张） */
const DEPT_TPL_HEADER = ['科室名称', '编码', '排序', '状态'];
const DEPT_TPL_WIDTHS = [18, 14, 8, 8];
async function deptTemplateXlsx() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('科室导入');
  ws.addRow(DEPT_TPL_HEADER).font = { bold: true };
  DEPT_TPL_WIDTHS.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  const demo = wb.addWorksheet('填写示例（勿改此表）');
  demo.addRow(DEPT_TPL_HEADER).font = { bold: true };
  DEPT_TPL_WIDTHS.forEach((w, i) => { demo.getColumn(i + 1).width = w; });
  demo.addRow(['急诊科', 'JZ', 1, '启用']);
  demo.addRow(['重症医学科', 'ICU', 2, '启用']);
  demo.addRow([]);
  demo.addRow(['说明：请把科室填进第 1 张表「科室导入」，本表仅供参照，导入时不会被读取。']);
  demo.addRow(['「科室名称」是唯一标识：系统里已有同名科室就更新它，没有就新建。']);
  demo.addRow(['「编码」「排序」「状态」留空：新科室编码为空、排序 0、启用；已有科室不改动。要清空编码请填「无」。']);
  demo.addRow(['「状态」可填：启用 / 停用。「排序」填整数，数字小的排在前面。']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* 操作日志导出：一行一条，改动内容展开成「字段：改前 → 改后」 */
async function oplogXlsx(items, total) {
  const ROLE = { inspector: '巡检员', dept: '护士长', equip: '设备科', admin: '超级管理员' };
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('操作日志');
  const cols = [['时间', 20], ['操作人账号', 14], ['操作人姓名', 12], ['角色', 10], ['模块', 8], ['操作', 14], ['对象', 34],
    ['说明', 50], ['改动内容', 50], ['结果', 6], ['IP', 16], ['设备号', 20], ['浏览器 / 手机', 40]];
  ws.addRow(cols.map(c => c[0])).font = { bold: true };
  cols.forEach(([, w], i) => { ws.getColumn(i + 1).width = w; });
  const sh = iso => { const d = new Date(new Date(iso).getTime() + 8 * 3600e3); return d.toISOString().replace('T', ' ').slice(0, 19); };
  for (const a of items) {
    const row = ws.addRow([sh(a.createdAt), a.username, a.userName, ROLE[a.userRole] || a.userRole, a.module, a.op, a.target, a.summary,
      a.changes.map(c => `${c.f}：${c.from || '—'} → ${c.to || '—'}`).join('\n'), a.result === 'fail' ? '失败' : '成功', a.ip, a.device, a.ua]);
    row.alignment = { vertical: 'top', wrapText: true };
  }
  if (total > items.length) ws.addRow([`共 ${total} 条，这里只导出了最近的 ${items.length} 条；请缩小时间范围分几次导出`]);
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { monthlyXlsx, monthlyTreeXlsx, ngXlsx, importTemplateXlsx, deptTemplateXlsx, oplogXlsx };
