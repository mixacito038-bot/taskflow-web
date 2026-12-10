'use strict';
/* 回归测试：覆盖 2026-10 用户实测报出的问题，每个场景都按「业务规则」断言。
   起服务(:3110, 临时 DATA_DIR) → 造数据 → 逐项验证。全部通过输出 REGRESS PASS。
   用法：node scripts/regress.js

   覆盖：
   1. 改名同步：科室名 / 巡检员账号名 / 签字人名单姓名 / 设备科账号名，改名后
      记录、周签、月签、异常清单、签字人工作量、月报导出全部显示新名字
   2. 签字人身份由服务端认定：日签/月签取登录账号，周签必须是本科室名单内的在用成员
   3. 作废必须自上而下：周签还在时不能作废其中一天的日签；月签还在时不能作废其中的周签
   4. 有签字历史的签字人可以从名单删除，历史签字按签字当时的名字显示 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert/strict');
const ExcelJS = require('exceljs');
const P = require('../src/services/period.service');

const PORT = 3110;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'medops-regress-'));
const ENV = { ...process.env, PORT: String(PORT), DATA_DIR, JWT_SECRET: 'regress-secret',
  RL_GLOBAL: '100000', RL_LOGIN: '100000', LOG_LEVEL: 'silent' };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let server = null;
let step = '';
const ok = m => console.log('  ✓', m);

async function api(method, url, { token, body, raw } = {}) {
  const h = { 'x-device-id': 'regress-dev' };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(BASE + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  if (raw) return res;
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}
const okj = (r, msg) => { assert.ok(r.status >= 200 && r.status < 300, `${msg || step}：期望成功，实际 ${r.status} ${r.text}`); return r.json; };
const errj = (r, status, code, msg) => {
  assert.equal(r.status, status, `${msg || step}：期望 ${status}，实际 ${r.status} ${r.text}`);
  assert.equal(r.json && r.json.error && r.json.error.code, code, `${msg || step}：期望 ${code}，实际 ${r.text}`);
  return r.json.error;
};

async function startServer() {
  require('child_process').execFileSync('node', ['src/scripts/create-admin.js', 'admin', 'Admin@123'],
    { cwd: ROOT, env: ENV, stdio: 'ignore' });
  server = spawn('node', ['src/index.js'], { cwd: ROOT, env: ENV, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; server.stderr.on('data', d => { err += d; });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) return; } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('服务没起来：' + err);
}

async function xlsxRows(res, sheetName) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const out = [];
  wb.getWorksheet(sheetName).eachRow(r => out.push(r.values.slice(1).map(v => (v == null ? '' : String(v)))));
  return out;
}

async function main() {
  await startServer();
  ok(`服务已启动 :${PORT}`);
  const login = async (u, p = 'Pass@123') => okj(await api('POST', '/api/auth/login', { body: { username: u, password: p } }), `登录 ${u}`).accessToken;
  const A = await login('admin', 'Admin@123');
  const today = okj(await api('GET', '/api/time', { token: A })).date;

  step = '造数据';
  const dept = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '科室2' } }));
  const dev1 = okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: dept.id, catName: '生命监护类', code: 'LD-001', name: '心电监护仪' } }));
  const dev2 = okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: dept.id, catName: '生命监护类', code: 'LD-002', name: '心电监护仪' } }));
  const member = okj(await api('POST', '/api/admin/members', { token: A, body: { deptId: dept.id, name: '科室2', title: '' } }));
  const insp = okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'pjt', password: 'Pass@123', displayName: '潘金婷', role: 'inspector', deptIds: [dept.id] } }));
  okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'hn2', password: 'Pass@123', displayName: '科室2', role: 'dept', deptIds: [dept.id] } }));
  const equip = okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'sbk', password: 'Pass@123', displayName: '设备科', role: 'equip', deptIds: [] } }));
  const I = await login('pjt'), N = await login('hn2'), Q = await login('sbk');
  ok('科室2 / 2 台设备 / 签字人「科室2」/ 巡检员潘金婷 / 护士长账号 / 设备科账号');

  // 找最近一个「全部周都已结束」的月份，整月走完三级签字
  let M = P.prevMonth(P.moOf(today));
  while (!P.wksOfMonth(M).every(w => P.addDay(w, 6) < today)) M = P.prevMonth(M);
  const wks = P.wksOfMonth(M);
  const day = async d => {
    okj(await api('PUT', `/api/records/${dept.id}/${d}`, { token: I, body: { checks: { [dev1.id]: 'ok', [dev2.id]: 'ng' }, notes: { [dev2.id]: '电池不蓄电' } } }), `巡检 ${d}`);
    okj(await api('POST', `/api/records/${dept.id}/${d}/sign`, { token: I, body: { name: '随便写', title: '巡检员', dataUrl: PNG } }), `日签 ${d}`);
  };
  for (const w of wks) {
    for (const d of P.wkDays(w)) await day(d);
    okj(await api('POST', `/api/weeksigns/${dept.id}/${w}/sign`, { token: N, body: { memberId: member.id, dataUrl: PNG } }), `周签 ${w}`);
  }
  okj(await api('POST', `/api/monthsigns/${dept.id}/${M}/sign`, { token: Q, body: { name: '随便写', dataUrl: PNG } }), `月签 ${M}`);
  ok(`${M} 整月（${wks.length} 周）日签→周签→月签走通`);

  step = '签字人身份由服务端认定';
  let rec = okj(await api('GET', `/api/records/${dept.id}/${wks[0]}`, { token: A }));
  assert.equal(rec.sign.name, '潘金婷', '日签人应为登录的巡检员本人，不能用前端传的「随便写」');
  let ms = okj(await api('GET', `/api/monthsigns?deptId=${dept.id}`, { token: A }));
  assert.equal(ms[0].sign.name, '设备科', '月签人应为登录的设备科账号');
  ok('日签人 = 登录巡检员（忽略前端传的名字）；月签人 = 登录设备科账号');

  const thisWeek = P.wkOf(today), lastWeek = P.addDay(thisWeek, -7);
  if (!wks.includes(lastWeek)) {
    for (const d of P.wkDays(lastWeek)) await day(d);
    errj(await api('POST', `/api/weeksigns/${dept.id}/${lastWeek}/sign`, { token: N, body: { name: '路人甲', dataUrl: PNG } }), 400, 'BAD_INPUT', '名单外的人周签');
    errj(await api('POST', `/api/weeksigns/${dept.id}/${lastWeek}/sign`, { token: N, body: { dataUrl: PNG } }), 400, 'BAD_INPUT', '不选签字人周签');
    const off = okj(await api('POST', '/api/admin/members', { token: A, body: { deptId: dept.id, name: '已离职', title: '护士长' } }));
    okj(await api('PATCH', `/api/admin/members/${off.id}`, { token: A, body: { name: '已离职', title: '护士长', status: 'off', sort: 0 } }));
    errj(await api('POST', `/api/weeksigns/${dept.id}/${lastWeek}/sign`, { token: N, body: { memberId: off.id, dataUrl: PNG } }), 400, 'BAD_INPUT', '停用的签字人周签');
    ok('周签：名单外的人 / 未选签字人 / 已停用的签字人 → 全部拒绝');
  } else ok('上周与月签用例重叠，跳过名单校验分支（其余用例已覆盖）');

  step = '改名同步';
  okj(await api('PATCH', `/api/admin/depts/${dept.id}`, { token: A, body: { name: '六东护理抢救室' } }), '改科室名');
  okj(await api('PATCH', `/api/admin/users/${insp.id}`, { token: A, body: { displayName: '潘金婷（护师）' } }), '改巡检员显示名');
  okj(await api('PATCH', `/api/admin/members/${member.id}`, { token: A, body: { name: '王护士长', title: '护士长', status: 'on', sort: 0 } }), '改签字人姓名');
  okj(await api('PATCH', `/api/admin/users/${equip.id}`, { token: A, body: { displayName: '设备科·杨潇' } }), '改设备科显示名');

  rec = okj(await api('GET', `/api/records/${dept.id}/${wks[0]}`, { token: A }));
  assert.equal(rec.inspectorName, '潘金婷（护师）', '巡检记录的巡检人应显示新名字');
  assert.equal(rec.sign.name, '潘金婷（护师）', '日签人应显示新名字');
  const recs = okj(await api('GET', `/api/records?deptId=${dept.id}&from=${M}-01&to=${M}-31`, { token: A }));
  assert.ok(recs.every(x => x.inspectorName === '潘金婷（护师）' && x.sign.name === '潘金婷（护师）'), '记录列表应全部显示新名字');
  const ws = okj(await api('GET', `/api/weeksigns?deptId=${dept.id}&from=${wks[0]}&to=${wks[wks.length - 1]}`, { token: A }));
  assert.ok(ws.length === wks.length && ws.every(x => x.sign.name === '王护士长' && x.sign.title === '护士长'), '周签人应显示签字人名单里的新名字');
  ms = okj(await api('GET', `/api/monthsigns?deptId=${dept.id}`, { token: A }));
  assert.equal(ms[0].sign.name, '设备科·杨潇', '月签人应显示新名字');
  const depts = okj(await api('GET', '/api/depts', { token: A }));
  assert.equal(depts.find(d => d.id === dept.id).name, '六东护理抢救室');
  const ng = okj(await api('GET', `/api/stats/ng?from=${M}-01&to=${M}-31`, { token: A }));
  assert.ok(ng.length > 0 && ng.every(x => x.deptName === '六东护理抢救室' && x.inspectorName === '潘金婷（护师）'), '异常清单的科室、巡检人应显示新名字');
  const sg = okj(await api('GET', `/api/stats/signatures?month=${M}`, { token: A })).filter(x => x.deptId === dept.id);
  const byName = Object.fromEntries(sg.map(x => [x.name, x]));
  assert.deepEqual(Object.keys(byName).sort(), ['潘金婷（护师）', '王护士长', '设备科·杨潇'].sort(), '签字人工作量：改名后每人仍只有一行、显示新名字');
  // 日签按日期所在的自然月计数（与月报、完成率口径一致）；最后一周可能跨到下个月
  const daysInM = wks.flatMap(w => P.wkDays(w)).filter(d => P.moOf(d) === M).length;
  assert.equal(byName['潘金婷（护师）'].daySigns, daysInM);
  assert.equal(byName['王护士长'].weekSigns, wks.length);
  assert.equal(byName['设备科·杨潇'].monthSigns, 1);
  assert.ok(sg.every(x => x.deptName === '六东护理抢救室'));
  const comp = okj(await api('GET', `/api/stats/completion?month=${M}`, { token: A })).find(x => x.deptId === dept.id);
  assert.equal(comp.deptName, '六东护理抢救室');
  ok('记录 / 周签 / 月签 / 异常清单 / 签字人工作量 / 完成率：全部显示新名字，且改名不会把同一人拆成两行');

  step = '月报导出显示新名字';
  let res = await api('GET', `/api/export/monthly.xlsx?deptId=${dept.id}&month=${M}`, { token: Q, raw: true });
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  const load = async name => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf);
    const out = []; wb.getWorksheet(name).eachRow(r => out.push(r.values.slice(1).map(v => (v == null ? '' : String(v))))); return out; };
  const title = (await load('巡检记录'))[0][0];
  assert.ok(title.includes('六东护理抢救室'), '月报标题应为新科室名：' + title);
  const signRows = await load('签字');
  assert.ok(signRows.filter(r => r[0] === '日签').every(r => r[2] === '潘金婷（护师）'), '月报日签人应为新名字');
  assert.ok(signRows.filter(r => r[0] === '周签').every(r => r[2] === '王护士长'), '月报周签人应为新名字');
  assert.ok(signRows.filter(r => r[0] === '月签').every(r => r[2] === '设备科·杨潇'), '月报月签人应为新名字');
  assert.ok((await load('异常清单')).slice(1).every(r => r[5] === '潘金婷（护师）'), '月报异常清单巡检员应为新名字');
  res = await api('GET', `/api/export/ng.xlsx?from=${M}-01&to=${M}-31`, { token: Q, raw: true });
  const ngRows = await xlsxRows(res, '异常清单');
  assert.ok(ngRows.slice(1).every(r => r[1] === '六东护理抢救室' && r[6] === '潘金婷（护师）'), '异常清单导出应为新名字');
  ok('月报（标题/日周月签字人/异常清单）与异常清单导出：全部是新名字');

  step = '作废必须自上而下';
  const w0 = wks[0];
  errj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'day', deptId: dept.id, key: w0, reason: '测试' } }), 409, 'LOCKED', '周签还在时作废日签');
  errj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'week', deptId: dept.id, key: w0, reason: '测试' } }), 409, 'LOCKED', '月签还在时作废周签');
  okj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'month', deptId: dept.id, key: M, reason: '测试' } }), '作废月签');
  okj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'week', deptId: dept.id, key: w0, reason: '测试' } }), '作废周签');
  okj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'day', deptId: dept.id, key: w0, reason: '测试' } }), '作废日签');
  // 作废后可以重新补签，链条可以重新走通
  okj(await api('POST', `/api/records/${dept.id}/${w0}/sign`, { token: I, body: { dataUrl: PNG } }), '作废后重新日签');
  okj(await api('POST', `/api/weeksigns/${dept.id}/${w0}/sign`, { token: N, body: { memberId: member.id, dataUrl: PNG } }), '作废后重新周签');
  okj(await api('POST', `/api/monthsigns/${dept.id}/${M}/sign`, { token: Q, body: { dataUrl: PNG } }), '作废后重新月签');
  ok('周签在→不能作废日签；月签在→不能作废周签；自上而下作废后可完整重签');

  step = '删除有签字历史的签字人';
  const dup = okj(await api('POST', '/api/admin/members', { token: A, body: { deptId: dept.id, name: '李护士长', title: '护士长' } }));
  errj(await api('PATCH', `/api/admin/members/${dup.id}`, { token: A, body: { name: '王护士长' } }), 409, 'CONFLICT', '改成同科室已有的姓名');
  ok('签字人改成同科室已有的姓名 → 409 提示重名（以前是 500）');
  okj(await api('DELETE', `/api/admin/members/${member.id}`, { token: A }), '删除签字人（有签字历史）');
  const ws2 = okj(await api('GET', `/api/weeksigns?deptId=${dept.id}&from=${wks[0]}&to=${wks[wks.length - 1]}`, { token: A }));
  assert.ok(ws2.every(x => x.sign.name === '王护士长'), '签字人删除后，历史周签应显示其最新姓名（不是早已改掉的旧名「科室2」）');
  ok('有签字历史的签字人可以删除；历史周签显示其最新姓名');

  step = '账号管理：设备科不能越权';
  errj(await api('POST', '/api/admin/users', { token: Q, body: { username: 'evil', password: 'Pass@123', displayName: 'x', role: 'admin', deptIds: [] } }), 403, 'FORBIDDEN', '设备科新建管理员');
  errj(await api('PATCH', `/api/admin/users/${equip.id}`, { token: Q, body: { role: 'admin' } }), 403, 'FORBIDDEN', '设备科把自己改成管理员');
  const adminRow = okj(await api('GET', '/api/admin/users', { token: A })).find(u => u.username === 'admin');
  errj(await api('PATCH', `/api/admin/users/${adminRow.id}`, { token: Q, body: { status: 'off' } }), 403, 'FORBIDDEN', '设备科停用管理员');
  errj(await api('POST', `/api/admin/users/${adminRow.id}/reset-password`, { token: Q }), 403, 'FORBIDDEN', '设备科重置管理员密码');
  okj(await api('POST', '/api/admin/users', { token: Q, body: { username: 'insp2', password: 'Pass@123', displayName: '新巡检员', role: 'inspector', deptIds: [dept.id] } }), '设备科新建巡检员（允许）');
  ok('设备科：建管理员 / 自升管理员 / 改管理员 / 重置管理员密码 → 403；管理巡检员账号照常可用');

  step = '账号管理：校验与防自锁';
  errj(await api('PATCH', `/api/admin/users/${adminRow.id}`, { token: A, body: { status: 'off' } }), 400, 'BAD_INPUT', '管理员停用自己');
  errj(await api('PATCH', `/api/admin/users/${adminRow.id}`, { token: A, body: { role: 'equip' } }), 400, 'BAD_INPUT', '管理员改自己的角色');
  const d2 = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '  急诊科  ' } }));
  assert.equal(d2.name, '急诊科', '科室名首尾空格应去掉');
  const hn = okj(await api('GET', '/api/admin/users', { token: A })).find(u => u.username === 'hn2');
  okj(await api('PATCH', `/api/admin/users/${hn.id}`, { token: A, body: { deptIds: [dept.id, d2.id] } }), '护士长可以管 2 个科室');
  okj(await api('PATCH', `/api/admin/users/${hn.id}`, { token: A, body: { deptIds: [dept.id] } }), '改回 1 个科室');
  errj(await api('PATCH', `/api/admin/users/${insp.id}`, { token: A, body: { role: 'dept', deptIds: [] } }), 400, 'BAD_INPUT', '改成护士长但不给科室');
  errj(await api('PATCH', `/api/admin/users/${insp.id}`, { token: A, body: { displayName: '   ' } }), 400, 'BAD_INPUT', '显示名改成空白');
  errj(await api('PATCH', `/api/admin/depts/${dept.id}`, { token: A, body: { name: '  ' } }), 400, 'BAD_INPUT', '科室名改成空白');
  errj(await api('POST', '/api/admin/users', { token: A, body: { username: 'ghost', password: 'Pass@123', role: 'inspector', deptIds: [999999] } }), 400, 'BAD_INPUT', '指定不存在的科室');
  ok('不能停用自己/改自己角色；护士长可以多个科室、但不能没有科室；空白名称、不存在的科室 → 400');

  step = '重置密码后旧会话失效';
  const lr = okj(await api('POST', '/api/auth/login', { body: { username: 'insp2', password: 'Pass@123' } }));
  const insp2 = okj(await api('GET', '/api/admin/users', { token: A })).find(u => u.username === 'insp2');
  const np = okj(await api('POST', `/api/admin/users/${insp2.id}/reset-password`, { token: A }), '重置密码').password;
  errj(await api('POST', '/api/auth/refresh', { body: { refreshToken: lr.refreshToken } }), 401, 'UNAUTHORIZED', '重置密码后用旧 refreshToken 续期');
  okj(await api('POST', '/api/auth/login', { body: { username: 'insp2', password: np } }), '用新密码登录');
  ok('重置密码后，旧的登录续期被拒，新密码可登录');

  step = '跨月的周：月签只锁归属本月的周，不锁上月最后一周里的日子';
  // 找一个已经完全结束、且 1 号不是周一（月初几天属于上个月最后一周）的月份
  let X = P.prevMonth(P.moOf(today));
  while (!(P.monthSpan(X).to < today && P.wkOf(`${X}-01`) !== `${X}-01`)) X = P.prevMonth(X);
  const k3 = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '科室3' } }));
  const k3dev = okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: k3.id, catName: '除颤类', code: 'K3-001', name: '除颤仪' } }));
  const k3m = okj(await api('POST', '/api/admin/members', { token: A, body: { deptId: k3.id, name: '张三', title: '护士长' } }));
  okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'insp3', password: 'Pass@123', displayName: '巡检员三', role: 'inspector', deptIds: [k3.id] } }));
  okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'hn3', password: 'Pass@123', displayName: '护士长三', role: 'dept', deptIds: [k3.id] } }));
  const I3 = await login('insp3'), N3 = await login('hn3');
  const day3 = async (d, r = 'ok') => {
    okj(await api('PUT', `/api/records/${k3.id}/${d}`, { token: I3, body: { checks: { [k3dev.id]: r }, notes: r === 'ng' ? { [k3dev.id]: '电量低' } : {} } }), `科室3 巡检 ${d}`);
    okj(await api('POST', `/api/records/${k3.id}/${d}/sign`, { token: I3, body: { dataUrl: PNG } }), `科室3 日签 ${d}`);
  };
  const wksX = P.wksOfMonth(X);
  let wkChecked = 0;
  for (const w of wksX) {
    for (const d of P.wkDays(w)) await day3(d, d === P.addDay(w, 2) ? 'ng' : 'ok');
    wkChecked += okj(await api('POST', `/api/weeksigns/${k3.id}/${w}/sign`, { token: N3, body: { memberId: k3m.id, dataUrl: PNG } }), `科室3 周签 ${w}`).stat.checked;
  }
  const msX = okj(await api('POST', `/api/monthsigns/${k3.id}/${X}/sign`, { token: Q, body: { dataUrl: PNG } }), `科室3 月签 ${X}`);
  assert.equal(msX.stat.checked, wkChecked, `月签台次 ${msX.stat.checked} 应等于各周周签台次之和 ${wkChecked}`);
  assert.equal(msX.stat.ng, wksX.length);
  ok(`${X} 月签的台次（${msX.stat.checked}）= 各周周签之和；统计范围是 ${P.monthSpan(X).from} ～ ${P.monthSpan(X).to}`);

  const spillWeek = P.wkOf(`${X}-01`);                  // 上个月最后一周，月初几天落在 X 月
  const spillDays = P.wkDays(spillWeek);
  for (const d of spillDays.filter(d => P.moOf(d) === X)) {
    okj(await api('PUT', `/api/records/${k3.id}/${d}`, { token: I3, body: { checks: { [k3dev.id]: 'ok' } } }), `${X} 已月签后补录 ${d}`);
  }
  for (const d of spillDays) await day3(d);
  okj(await api('POST', `/api/weeksigns/${k3.id}/${spillWeek}/sign`, { token: N3, body: { memberId: k3m.id, dataUrl: PNG } }), `周签上月最后一周 ${spillWeek}`);
  ok(`${X} 已月签，${spillWeek} 起那一周（属 ${P.moOf(spillWeek)}）里落在 ${X} 的日子仍可补录、整周可以周签（旧版被锁死）`);
  const tail = P.wkDays(wksX[wksX.length - 1]).filter(d => P.moOf(d) !== X);
  for (const d of tail) {
    errj(await api('PUT', `/api/records/${k3.id}/${d}`, { token: I3, body: { checks: { [k3dev.id]: 'ok' } } }), 409, 'LOCKED', `${X} 最后一周落在下月的 ${d}`);
  }
  if (tail.length) {
    errj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'week', deptId: k3.id, key: wksX[wksX.length - 1], reason: '测试' } }), 409, 'LOCKED', '作废月签覆盖的最后一周');
    ok(`${X} 最后一周延伸到下月的 ${tail[0].slice(5)}～${tail[tail.length - 1].slice(5)} 由 ${X} 的月签锁定`);
  }

  step = '未签提醒：更早的月份也要提醒';
  const un = okj(await api('GET', '/api/stats/unsigned', { token: Q }));
  assert.ok(un.months.some(x => x.deptId === k3.id && x.month === P.moOf(spillWeek)),
    `${P.moOf(spillWeek)} 有记录、已结束、没月签，应出现在未签提醒里：${JSON.stringify(un.months)}`);
  assert.ok(!un.months.some(x => x.deptId === k3.id && x.month === X), '已月签的月份不应提醒');
  ok(`${P.moOf(spillWeek)}（不止上个月）未月签也会出现在首页提醒里`);

  step = '周签列表：起始日不是周一也不漏周';
  const wed = P.addDay(wksX[0], 2);
  const wl = okj(await api('GET', `/api/weeksigns?deptId=${k3.id}&from=${wed}&to=${wksX[0]}`, { token: A }));
  assert.equal(wl.length, 1, `从周三 ${wed} 查，应包含 ${wksX[0]} 那一周`);
  ok('周签查询从周三开始也包含当周');

  step = '月份参数校验';
  errj(await api('GET', `/api/stats/completion?month=2026-13`, { token: Q }), 400, 'BAD_INPUT', 'completion 2026-13');
  errj(await api('GET', `/api/stats/signatures?month=2026-00`, { token: Q }), 400, 'BAD_INPUT', 'signatures 2026-00');
  errj(await api('GET', `/api/export/monthly.xlsx?deptId=${k3.id}&month=2026-13`, { token: Q }), 400, 'BAD_INPUT', '导出 2026-13');
  errj(await api('POST', `/api/monthsigns/${k3.id}/2026-13/sign`, { token: Q, body: { dataUrl: PNG } }), 400, 'BAD_INPUT', '月签 2026-13');
  ok('2026-13 / 2026-00 → 400（以前返回 200 空报表或「这个月还没开始」）');

  step = '异常清单导出带科室条件、中文文件名';
  res = await api('GET', `/api/export/ng.xlsx?from=${P.monthSpan(X).from}&to=${P.monthSpan(X).to}&deptId=${k3.id}`, { token: Q, raw: true });
  assert.equal(res.status, 200);
  const cd = res.headers.get('content-disposition');
  const ngK3 = await xlsxRows(res, '异常清单');
  assert.ok(ngK3.length > 1 && ngK3.slice(1).every(r => r[1] === '科室3'), '只应导出科室3 的异常：' + JSON.stringify(ngK3.slice(0, 3)));
  assert.ok(decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(cd)[1]).startsWith('异常清单_科室3_'), cd);
  res = await api('GET', `/api/export/monthly.xlsx?deptId=${k3.id}&month=${X}`, { token: Q, raw: true });
  assert.equal(decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(res.headers.get('content-disposition'))[1]), `巡检月报_科室3_${X}.xlsx`);
  ok('异常清单导出只含所选科室；文件名为「巡检月报_科室3_月份.xlsx」这样的中文名');

  step = '设备调拨不改写历史月报';
  const before = await xlsxRows(await api('GET', `/api/export/monthly.xlsx?deptId=${dept.id}&month=${M}`, { token: Q, raw: true }), '巡检记录');
  const rowOf = (rows, code) => rows.find(r => r[0] === code);
  assert.ok(rowOf(before, 'LD-002'), '调拨前月报应有 LD-002');
  okj(await api('PATCH', `/api/admin/devices/${dev2.id}`, { token: A, body: { deptId: d2.id } }), '把 LD-002 调拨到急诊科');
  const after = await xlsxRows(await api('GET', `/api/export/monthly.xlsx?deptId=${dept.id}&month=${M}`, { token: Q, raw: true }), '巡检记录');
  const r2 = rowOf(after, 'LD-002');
  assert.ok(r2, '调拨后原科室历史月报仍应有 LD-002 这一行');
  assert.deepEqual(r2.slice(3), rowOf(before, 'LD-002').slice(3), 'LD-002 的 ✓/✗ 应原样保留');
  assert.ok(r2[1].includes('现属急诊科'), '应注明设备现属科室：' + r2[1]);
  const icu = await xlsxRows(await api('GET', `/api/export/monthly.xlsx?deptId=${d2.id}&month=${M}`, { token: Q, raw: true }), '巡检记录');
  assert.ok(!rowOf(icu, 'LD-002'), '调入科室的历史月报不应凭空多出一整行空白');
  okj(await api('PATCH', `/api/admin/devices/${dev2.id}`, { token: A, body: { deptId: dept.id } }), '调回');
  ok('设备调拨后：原科室历史月报保留该设备整行（注明现属科室），调入科室历史月报不出空行');

  step = '停用科室：历史统计保留、不能再录入、不再提醒';
  okj(await api('PATCH', `/api/admin/depts/${k3.id}`, { token: A, body: { status: 'off' } }), '停用科室3');
  const compX = okj(await api('GET', `/api/stats/completion?month=${X}`, { token: Q }));
  assert.ok(compX.find(x => x.deptId === k3.id && x.deptStatus === 'off' && x.monthSigned), `停用后 ${X} 的完成率里仍应有科室3`);
  assert.ok(okj(await api('GET', `/api/stats/signatures?month=${X}`, { token: Q })).some(x => x.deptId === k3.id), '签字人工作量仍应有科室3');
  errj(await api('PUT', `/api/records/${k3.id}/${today}`, { token: I3, body: { checks: { [k3dev.id]: 'ok' } } }), 400, 'BAD_INPUT', '停用科室录入巡检');
  const un2 = okj(await api('GET', '/api/stats/unsigned', { token: Q }));
  assert.ok(![...un2.days, ...un2.weeks, ...un2.months].some(x => x.deptId === k3.id), '停用科室不应再出现在未签提醒里');
  okj(await api('PATCH', `/api/admin/devices/${k3dev.id}`, { token: A, body: { expiryDate: P.addDay(today, -3) } }), '设置已过期');
  const exp = okj(await api('GET', '/api/stats/expiry', { token: Q })).find(x => x.code === 'K3-001');
  assert.ok(exp && exp.level === 'expired' && exp.deptName === '科室3（已停用）', '停用科室里在用的过期设备仍要提醒：' + JSON.stringify(exp));
  okj(await api('PATCH', `/api/admin/depts/${k3.id}`, { token: A, body: { status: 'on' } }), '重新启用');
  ok('停用科室：历史完成率/工作量照常显示；不能再录入；不再出现在未签提醒；过期设备仍提醒（注明已停用）');

  step = '新建科室不误报缺签';
  const kf = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '康复科' } }));
  let un3 = okj(await api('GET', '/api/stats/unsigned', { token: Q }));
  assert.ok(!un3.days.some(x => x.deptId === kf.id), '今天新建的科室不应有「前 7 天未日签」');
  okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: kf.id, catName: '监护类', code: 'KF-001', name: '监护仪' } }));
  un3 = okj(await api('GET', '/api/stats/unsigned', { token: Q }));
  assert.ok(!un3.days.some(x => x.deptId === kf.id), '加了设备也不应追溯建科室之前的日子');
  const compK = okj(await api('GET', `/api/stats/completion?month=${P.moOf(today)}&deptId=${kf.id}`, { token: Q }))[0];
  // 新建的科室从建好后的第一个周一起算：今天是周一就是 1 天，否则本月还没开始算（0）
  const kfStart = P.wkOf(today) === today ? today : P.addDay(P.wkOf(today), 7);
  assert.equal(compK.dueDays, kfStart === today ? 1 : 0, `今天新建的科室从 ${kfStart} 起算`);
  assert.equal(okj(await api('GET', `/api/depts/${kf.id}`, { token: Q })).startDate, kfStart, '科室起算日 = 建好后的第一个周一');
  ok('今天新建的科室：不追溯前 7 天缺签；从建好后的第一个周一起算（周中建的不会因为头一周凑不齐 7 天而周签、月签卡死）');

  /* ======================= 登录与会话安全 ======================= */
  const raw = async (method, url, { device = 'regress-dev', headers = {}, body } = {}) => {
    const h = device ? { 'x-device-id': device, ...headers } : { ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(BASE + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  const loginAs = (u, p, device, headers) => raw('POST', '/api/auth/login', { device, headers, body: { username: u, password: p } });
  const sidOf = r => (/(?:^|, )sid=([^;]+)/.exec(r.headers.get('set-cookie') || '') || [])[1];
  const Database = require('better-sqlite3');
  const sql = new Database(path.join(DATA_DIR, 'app.db'));
  sql.pragma('busy_timeout = 5000');

  step = '登录冷却按「设备+IP」：全院共用出口 IP 时不连坐';
  okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'nurseB', password: 'Pass@123', displayName: '护士B', role: 'inspector', deptIds: [k3.id] } }));
  const NAT = { 'x-forwarded-for': '203.0.113.7' };
  for (const [dev, n] of [['phone-A', 3], ['phone-C', 3], ['phone-D', 2]]) {
    for (let i = 0; i < n; i++) errj(await loginAs('insp3', 'wrong-pw', dev, NAT), 401, 'UNAUTHORIZED', `${dev} 输错`);
    // 每台设备各自输错几次后，换回正确密码登录，避免把 insp3 冻结
    if (dev !== 'phone-D') okj(await loginAs('insp3', 'Pass@123', dev, NAT), `${dev} 正确登录`);
  }
  okj(await loginAs('nurseB', 'Pass@123', 'phone-B', NAT), '同一出口 IP 下另一台手机正常登录');
  okj(await loginAs('admin', 'Admin@123', 'office-pc', NAT), '同一出口 IP 下管理员正常登录');
  ok('同一出口 IP 下 3 台手机共输错 8 次，其他手机和管理员照常登录（旧版全院 429）');

  step = '登录成功不清空本设备的失败计数';
  for (let i = 0; i < 7; i++) errj(await loginAs(`ghost${i}`, 'x', 'probe-pc', NAT), 401, 'UNAUTHORIZED', '不存在的账号');
  okj(await loginAs('nurseB', 'Pass@123', 'probe-pc', NAT), '中途用自己的账号登录一次');
  errj(await loginAs('ghost7', 'x', 'probe-pc', NAT), 401, 'UNAUTHORIZED', '第 8 次失败');
  errj(await loginAs('ghost8', 'x', 'probe-pc', NAT), 429, 'PROBE_COOLDOWN', '第 9 次应被冷却');
  ok('同一设备失败 7 次 → 登一次自己的号 → 再失败 1 次即冷却（旧版登录成功就清零，可无限试）');

  step = '只信一层代理：伪造的 X-Forwarded-For 前缀不算数';
  okj(await loginAs('nurseB', 'Pass@123', 'xff-pc', { 'x-forwarded-for': '6.6.6.6, 198.51.100.9' }));
  const lastLogin = okj(await api('GET', '/api/admin/audit', { token: A })).find(a => a.action === 'login');
  assert.equal(lastLogin.ip, '198.51.100.9', '应取代理追加的最后一项，实际：' + lastLogin.ip);
  ok('X-Forwarded-For「伪造, 真实」→ 记录的是代理追加的真实地址');

  step = 'refreshToken 被盗用';
  let L1 = okj(await loginAs('nurseB', 'Pass@123', 'legit-phone'));
  errj(await raw('POST', '/api/auth/refresh', { device: 'thief-pc', body: { refreshToken: L1.refreshToken } }), 401, 'UNAUTHORIZED', '换设备号来换 token');
  errj(await raw('POST', '/api/auth/refresh', { device: 'legit-phone', body: { refreshToken: L1.refreshToken } }), 401, 'UNAUTHORIZED', '被盗用后这组 token 已吊销');
  L1 = okj(await loginAs('nurseB', 'Pass@123', 'legit-phone'));
  const stolen = okj(await raw('POST', '/api/auth/refresh', { device: 'legit-phone', body: { refreshToken: L1.refreshToken } }), '盗用者伪造同一设备号先换走');
  errj(await raw('POST', '/api/auth/refresh', { device: 'legit-phone', body: { refreshToken: L1.refreshToken } }), 401, 'UNAUTHORIZED', '正主重放旧 token');
  errj(await raw('POST', '/api/auth/refresh', { device: 'legit-phone', body: { refreshToken: stolen.refreshToken } }), 401, 'UNAUTHORIZED', '盗用者换出来的新 token 应一并作废');
  // 登录时没带设备号的会话：轮换出来的新 token 也必须留在原来那一组里，重放时才能一起作废
  const L0 = okj(await loginAs('nurseB', 'Pass@123', ''));
  const L0b = okj(await raw('POST', '/api/auth/refresh', { device: 'some-pc', body: { refreshToken: L0.refreshToken } }));
  errj(await raw('POST', '/api/auth/refresh', { device: '', body: { refreshToken: L0.refreshToken } }), 401, 'UNAUTHORIZED', '重放');
  errj(await raw('POST', '/api/auth/refresh', { device: 'some-pc', body: { refreshToken: L0b.refreshToken } }), 401, 'UNAUTHORIZED', '同组新 token 应一并作废');
  ok('换设备号续期 → 拒绝并吊销；正主重放旧 token → 盗用者换出的新 token 一并作废（旧版盗用者会话一直有效）');

  step = 'sid Cookie 退出后失效';
  const L2 = await loginAs('insp3', 'Pass@123', 'sid-phone');
  const sid3 = sidOf(L2);
  const k3rec = okj(await api('GET', `/api/records/${k3.id}/${wksX[0]}`, { token: A }));
  assert.equal((await raw('GET', k3rec.sign.url, { device: 'sid-phone', headers: { cookie: `sid=${sid3}` } })).status, 200, '登录中 sid 可看签名图');
  errj(await raw('PUT', `/api/records/${k3.id}/${today}`, { device: 'sid-phone', headers: { authorization: `Bearer ${sid3}` }, body: { checks: {} } }), 401, 'UNAUTHORIZED', 'sid 当 Bearer 写记录');
  okj(await raw('POST', '/api/auth/logout', { device: 'sid-phone', body: { refreshToken: L2.json.refreshToken } }), '退出（不带 access token 也能退出）');
  assert.equal((await raw('GET', k3rec.sign.url, { device: 'sid-phone', headers: { cookie: `sid=${sid3}` } })).status, 401, '退出后 sid 应失效');
  ok('sid 不能当 Bearer 写数据；退出登录后 sid 立即失效（旧版 30 天内一直可用）');

  step = '自己改密码：其他设备的登录失效，当前设备保持登录';
  const onA = okj(await loginAs('nurseB', 'Pass@123', 'pw-phone-A'));
  const onB = okj(await loginAs('nurseB', 'Pass@123', 'pw-phone-B'));
  errj(await raw('POST', '/api/auth/change-password', { device: 'pw-phone-A', headers: { authorization: `Bearer ${onA.accessToken}` }, body: { oldPassword: 'Pass@123', newPassword: 'Pass@123' } }), 400, 'BAD_INPUT', '新旧密码相同');
  okj(await raw('POST', '/api/auth/change-password', { device: 'pw-phone-A', headers: { authorization: `Bearer ${onA.accessToken}` }, body: { oldPassword: 'Pass@123', newPassword: 'New@1234' } }), '在 A 上改密');
  errj(await raw('POST', '/api/auth/refresh', { device: 'pw-phone-B', body: { refreshToken: onB.refreshToken } }), 401, 'UNAUTHORIZED', 'B 的旧登录续期');
  okj(await raw('POST', '/api/auth/refresh', { device: 'pw-phone-A', body: { refreshToken: onA.refreshToken } }), 'A 继续使用');
  ok('改密后其他设备的旧登录不能再续期，改密的这台设备不用重新登录');

  step = '重置密码后必须先改密（服务端强制）';
  const nb = okj(await api('GET', '/api/admin/users', { token: A })).find(u => u.username === 'nurseB');
  const tmp = okj(await api('POST', `/api/admin/users/${nb.id}/reset-password`, { token: A })).password;
  const T = okj(await loginAs('nurseB', tmp, 'mc-phone'));
  assert.equal(T.user.mustChange, true);
  const auth = { authorization: `Bearer ${T.accessToken}` };
  errj(await raw('PUT', `/api/records/${k3.id}/${today}`, { device: 'mc-phone', headers: auth, body: { checks: {} } }), 403, 'MUST_CHANGE_PASSWORD', '未改密就录入');
  errj(await raw('GET', '/api/depts', { device: 'mc-phone', headers: auth }), 403, 'MUST_CHANGE_PASSWORD', '未改密就查科室');
  okj(await raw('GET', '/api/auth/me', { device: 'mc-phone', headers: auth }), '未改密可以取自己的信息');
  okj(await raw('GET', '/api/time', { device: 'mc-phone', headers: auth }), '未改密可以取服务器时间');
  okj(await raw('POST', '/api/auth/change-password', { device: 'mc-phone', headers: auth, body: { oldPassword: tmp, newPassword: 'Mine@2026' } }), '改密');
  okj(await raw('GET', '/api/depts', { device: 'mc-phone', headers: auth }), '改密后照常使用');
  ok('临时密码登录后：除「我的信息/改密/时间/退出」外一律 403，改完密码立即恢复（旧版前端可绕过）');

  step = '停用账号续期提示「已禁用」，不记虚假重放';
  const D1 = okj(await loginAs('nurseB', 'Mine@2026', 'off-phone'));
  okj(await api('PATCH', `/api/admin/users/${nb.id}`, { token: A, body: { status: 'off' } }));
  const lastAudit = Math.max(...okj(await api('GET', '/api/admin/audit', { token: A })).map(a => +a.id));
  errj(await raw('POST', '/api/auth/refresh', { device: 'off-phone', body: { refreshToken: D1.refreshToken } }), 401, 'KICKED', '停用后续期');
  assert.ok(!okj(await api('GET', '/api/admin/audit', { token: A })).some(a => +a.id > lastAudit && a.action === 'refresh_replay'), '不应记重放');
  okj(await api('PATCH', `/api/admin/users/${nb.id}`, { token: A, body: { status: 'on' } }));
  ok('停用账号续期 → 401 KICKED（提示已禁用），不再写一条虚假的重放审计');

  step = '冻结：可见、可解冻、登录成功后轮次清零';
  for (let i = 0; i < 4; i++) errj(await loginAs('nurseB', 'bad', 'fz-phone'), 401, 'UNAUTHORIZED');
  let fz = await loginAs('nurseB', 'bad', 'fz-phone');
  errj(fz, 423, 'FROZEN'); assert.equal(fz.json.error.retryAfter, 300);
  let row = okj(await api('GET', '/api/admin/users', { token: Q })).find(u => u.username === 'nurseB');
  assert.ok(row.frozenUntil && row.frozenSec > 0, '账号列表应显示冻结状态');
  errj(await api('POST', `/api/admin/users/${adminRow.id}/unfreeze`, { token: Q }), 403, 'FORBIDDEN', '设备科解冻管理员');
  row = okj(await api('POST', `/api/admin/users/${nb.id}/unfreeze`, { token: Q }), '设备科解冻巡检员');
  assert.equal(row.frozenUntil, null);
  okj(await loginAs('nurseB', 'Mine@2026', 'fz-phone'), '解冻后用原密码登录');
  // 模拟「冻结自然到期」：把冻结时间改到过去，但保留冻结轮次
  for (let i = 0; i < 5; i++) await loginAs('nurseB', 'bad', 'fz-phone2');
  sql.prepare("UPDATE users SET frozen_until = '2000-01-01T00:00:00.000Z' WHERE username = 'nurseB'").run();
  assert.equal(sql.prepare("SELECT freeze_level FROM users WHERE username = 'nurseB'").get().freeze_level, 1);
  okj(await loginAs('nurseB', 'Mine@2026', 'fz-phone3'), '冻结到期后正确登录');
  for (let i = 0; i < 4; i++) await loginAs('nurseB', 'bad', 'fz-phone4');
  fz = await loginAs('nurseB', 'bad', 'fz-phone4');
  assert.equal(fz.json.error.retryAfter, 300, '登录成功后再冻结应从 5 分钟重新算，实际 ' + fz.json.error.retryAfter);
  ok('账号列表显示冻结；设备科可解冻巡检员、不能解冻管理员；本人登录成功后冻结时长从 5 分钟重新算');

  step = '服务器上重置管理员密码：旧登录全部失效';
  const adm = okj(await loginAs('admin', 'Admin@123', 'adm-pc'));
  require('child_process').execFileSync('node', ['src/scripts/create-admin.js', 'admin', 'Reset@2026'], { cwd: ROOT, env: ENV, stdio: 'ignore' });
  errj(await raw('POST', '/api/auth/refresh', { device: 'adm-pc', body: { refreshToken: adm.refreshToken } }), 401, 'UNAUTHORIZED', '重置前的登录续期');
  okj(await loginAs('admin', 'Reset@2026', 'adm-pc'), '新密码登录');
  ok('manage.sh 重置管理员 → 之前的登录全部失效，新密码可登录');

  /* ======================= 输入校验与杂项 ======================= */
  step = '设备状态只认四个值';
  errj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: k3.id, catName: '药品', code: 'DRUG-1', name: '肾上腺素', status: '正常', expiryDate: P.addDay(today, -12) } }), 400, 'BAD_INPUT', '状态写「正常」');
  errj(await api('PATCH', `/api/admin/devices/${k3dev.id}`, { token: A, body: { status: 'abc' } }), 400, 'BAD_INPUT', '改成未知状态');
  errj(await api('PATCH', `/api/admin/devices/${k3dev.id}`, { token: A, body: { code: '  ' } }), 400, 'BAD_INPUT', '编码改成空白');
  ok('设备状态写「正常」等未知值 → 400（以前入库后从巡检清单和有效期提醒里消失）；编码不能改成空白');

  step = '导入：状态留空不改动已有设备';
  okj(await api('PATCH', `/api/admin/devices/${k3dev.id}`, { token: A, body: { status: 'scrapped' } }), '先报废');
  {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('设备导入');
    ws.addRow(['科室名称', '设备品类', '设备编码', '设备名称', '型号', '位置', '状态', '有效期', '提醒提前天数']);
    ws.addRow(['科室3', '除颤类', 'K3-001', '除颤仪', '', '抢救室2', '', '', '']);
    ws.addRow(['科室3', '除颤类', 'K3-NEW', '新除颤仪', '', '抢救室2', '', '', '']);
    const fd = new FormData();
    fd.append('file', new Blob([await wb.xlsx.writeBuffer()]), 'devices.xlsx');
    const r = await fetch(BASE + '/api/admin/devices/import', { method: 'POST', headers: { authorization: `Bearer ${A}`, 'x-device-id': 'regress-dev' }, body: fd });
    const out = await r.json();
    assert.equal(r.status, 200, JSON.stringify(out));
    assert.deepEqual([out.created, out.updated, out.errors.length], [1, 1, 0], JSON.stringify(out));
  }
  const devs3 = okj(await api('GET', `/api/admin/devices?deptId=${k3.id}`, { token: A }));
  assert.equal(devs3.find(d => d.code === 'K3-001').status, 'scrapped', '已报废设备导入时状态留空，应保持报废');
  assert.equal(devs3.find(d => d.code === 'K3-001').location, '抢救室2');
  assert.equal(devs3.find(d => d.code === 'K3-NEW').status, 'in_use', '新设备状态留空默认在用');
  okj(await api('PATCH', `/api/admin/devices/${k3dev.id}`, { token: A, body: { status: 'in_use' } }));
  ok('重导入只改位置、状态留空：已报废的仍是报废（以前被改回在用）；新设备默认在用');

  step = '巡检勾选的输入校验';
  for (const bad of [{ '02': 'ok' }, { '2.0': 'ok' }, { [k3dev.id]: 'ok', ['0' + k3dev.id]: 'ok' }]) {
    errj(await api('PUT', `/api/records/${k3.id}/${today}`, { token: I3, body: { checks: bad } }), 400, 'BAD_INPUT', '非规范设备 id：' + JSON.stringify(bad));
  }
  const huge = {}; for (let i = 1; i <= 40000; i++) huge[i] = 'ok';
  errj(await api('PUT', `/api/records/${k3.id}/${today}`, { token: I3, body: { checks: huge } }), 400, 'BAD_INPUT', '4 万个勾选');
  ok('「02」「2.0」这类设备 id、超大勾选 → 400（以前 500）');

  step = '排序号与名称校验';
  errj(await api('PATCH', `/api/admin/depts/${k3.id}`, { token: A, body: { sort: 'abc' } }), 400, 'BAD_INPUT', '科室排序 abc');
  errj(await api('PATCH', `/api/admin/devices/${k3dev.id}`, { token: A, body: { sort: 'abc' } }), 400, 'BAD_INPUT', '设备排序 abc');
  errj(await api('PATCH', `/api/admin/members/${k3m.id}`, { token: A, body: { sort: 'abc' } }), 400, 'BAD_INPUT', '签字人排序 abc');
  errj(await api('PATCH', `/api/admin/members/${k3m.id}`, { token: A, body: { deptId: d2.id } }), 400, 'BAD_INPUT', '签字人改科室');
  ok('排序号非整数 → 400（以前 500）；签字人改科室明确提示不支持（以前静默不生效）');

  step = '作废：原因不能是空白、审计留下原签字、时间格式统一、签名图范围';
  const vd = spillDays[0];
  errj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'week', deptId: k3.id, key: spillWeek, reason: '   ' } }), 400, 'BAD_INPUT', '空白原因');
  const vrec = okj(await api('GET', `/api/records/${k3.id}/${vd}`, { token: A }));
  okj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'week', deptId: k3.id, key: spillWeek, reason: '测试作废' } }));
  okj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'day', deptId: k3.id, key: vd, reason: '测试作废' } }));
  const voidLog = okj(await api('GET', '/api/admin/audit', { token: A })).filter(a => a.action === 'sign_void').slice(0, 2);
  assert.ok(voidLog.every(a => a.detail.includes('原签字：') && a.detail.includes('签名图=')), '作废审计应记下原签字：' + JSON.stringify(voidLog));
  const voided = okj(await api('GET', `/api/records/${k3.id}/${vd}`, { token: A }));
  assert.match(voided.updatedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, '作废后 updatedAt 应是上海时间格式：' + voided.updatedAt);
  okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'outsider', password: 'Pass@123', displayName: '外科室巡检员', role: 'inspector', deptIds: [d2.id] } }));
  const O = await login('outsider');
  assert.equal((await api('GET', vrec.sign.url, { token: O, raw: true })).status, 404, '别科室的人看作废后的签名图应 404');
  assert.equal((await api('GET', vrec.sign.url, { token: Q, raw: true })).status, 200, '设备科可以查看作废的签名图（核对用）');
  ok('作废原因不能只填空格；审计里留有原签字人/时间/签名图；作废后的签名图别科室看不到');

  step = '审计日志按上海日期筛选';
  sql.prepare("INSERT INTO audit_log (user_id, action, detail, ip, created_at) VALUES (NULL, 'probe_tz', '', '', '2026-10-12T16:30:00.000Z')").run();
  const day13 = okj(await api('GET', '/api/admin/audit?from=2026-10-13&to=2026-10-13', { token: A }));
  const day12 = okj(await api('GET', '/api/admin/audit?from=2026-10-12&to=2026-10-12', { token: A }));
  assert.ok(day13.some(a => a.action === 'probe_tz'), '上海 10-13 00:30 的操作应在 10-13 查到');
  assert.ok(!day12.some(a => a.action === 'probe_tz'), '不应落到 10-12');
  ok('凌晨 00:30（上海）的操作按当天日期能查到（以前落到前一天）');

  step = '删除科室：有签字/护士长时给出明确提示';
  const leg = okj(await api('POST', '/api/admin/import/legacy', { token: A, body: {
    depts: [{ id: 'x1', name: '导入科室' }],
    weeksigns: [{ deptId: 'x1', week: P.addDay(wksX[0], -7), sign: { name: '某人', dataUrl: PNG } }, { deptId: 'x1', week: P.addDay(wksX[0], -5), sign: { name: '某人', dataUrl: PNG } }],
    records: [{ deptId: 'x1', date: '2026-02-30', checks: {} }],
    monthsigns: [{ deptId: 'x1', month: '2026-13', sign: { name: '某人', dataUrl: PNG } }],
    users: [{ username: 'legacy-hn', role: 'dept', deptIds: [] }]
  } }));
  assert.equal(leg.imported.weeksigns, 1, '非周一的周签应被跳过');
  assert.ok(leg.errors.length >= 4, '非法日期/非周一/非法月份/护士长无科室都应报错：' + JSON.stringify(leg.errors));
  const impDept = okj(await api('GET', '/api/admin/depts', { token: A })).find(d => d.name === '导入科室');
  errj(await api('DELETE', `/api/admin/depts/${impDept.id}`, { token: A }), 409, 'CONFLICT', '有周签无记录的科室删除');
  const hd = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '待删科室' } }));
  okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'hn-del', password: 'Pass@123', displayName: '待删护士长', role: 'dept', deptIds: [hd.id] } }));
  errj(await api('DELETE', `/api/admin/depts/${hd.id}`, { token: A }), 409, 'CONFLICT', '有护士长的科室删除');
  ok('历史导入校验日期/周一/月份/护士长科室数；删除科室：有签字 → 409（以前 500），有护士长 → 409 提示先处理账号');

  step = '手机端需要的字段';
  const dl = okj(await api('GET', '/api/depts', { token: A }));
  assert.equal(dl.find(d => d.id === kf.id).startDate, kfStart, '今天新建、没有记录的科室，起算日是建好后的第一个周一');
  assert.equal(dl.find(d => d.id === k3.id).startDate, spillWeek, '导入/补录过更早记录的科室，起算日是最早一条记录');
  const signed = okj(await api('GET', `/api/records/${k3.id}/${wksX[1]}`, { token: A }));
  const i3 = okj(await api('GET', '/api/admin/users', { token: A })).find(u => u.username === 'insp3');
  assert.equal(signed.sign.userId, i3.id, '日签带上签字人账号 ID（手机端「我的签字记录」只算本人的）');
  for (let i = 0; i < 12; i++) {
    const r = await raw('GET', '/api/auth/login-state?username=insp3', { device: `ls-phone-${i}`, headers: { 'x-forwarded-for': '203.0.113.50' } });
    assert.equal(r.status, 200, `同一出口 IP 下第 ${i + 1} 台手机查登录状态不应被限流`);
  }
  ok('科室带起算日；日签带签字人账号 ID；同一出口 IP 下多台手机查登录状态不被限流（以前每分钟 10 次全院共用）');

  step = '签字数据体检脚本';
  // 模拟旧版留下的「提前周签」：本周只有部分天日签就有了周签
  const anyFile = sql.prepare('SELECT sign_file_id FROM week_signs LIMIT 1').get().sign_file_id;
  const curW = P.wkOf(today);
  sql.prepare(`INSERT INTO week_signs (dept_id, week_start, sign_name, sign_title, sign_opinion, sign_file_id,
    stat_checked, stat_ng, stat_days, sign_at) VALUES (?, ?, '旧版提前签', '', '', ?, 0, 0, 1, '2026-01-01 00:00')`).run(+k3.id, curW, anyFile);
  let report = require('child_process').execFileSync('node', ['src/scripts/check-signs.js'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.ok(report.includes(`✗ 周签 · 科室3 · ${curW} 起的一周`), '应报出提前签的周签：\n' + report);
  sql.prepare('DELETE FROM week_signs WHERE dept_id = ? AND week_start = ?').run(+k3.id, curW);
  report = require('child_process').execFileSync('node', ['src/scripts/check-signs.js'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.ok(!report.includes(`${curW} 起的一周`), '作废后不应再报');
  ok('体检脚本能找出旧版留下的提前周签，作废后不再报');

  step = '作废日签后的异常清单、报废设备的历史异常、删除被挡时的提示';
  {
    const kv = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '作废测试科' } }));
    const va = okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: kv.id, catName: '除颤类', code: 'VD-001', name: '除颤仪' } }));
    const vb = okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: kv.id, catName: '除颤类', code: 'VD-002', name: '吸引器' } }));
    okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'vdinsp', password: 'Pass@123', displayName: '作废测试员', role: 'inspector', deptIds: [kv.id] } }));
    const V = await login('vdinsp');
    const y1 = P.addDay(today, -1), y2 = P.addDay(today, -2);
    okj(await api('PUT', `/api/records/${kv.id}/${y2}`, { token: V, body: { checks: { [va.id]: 'ok', [vb.id]: 'ng' }, notes: { [vb.id]: '负压不足' } } }));
    okj(await api('POST', `/api/records/${kv.id}/${y2}/sign`, { token: V, body: { dataUrl: PNG } }));
    okj(await api('PUT', `/api/records/${kv.id}/${y1}`, { token: V, body: { checks: { [va.id]: 'ng', [vb.id]: 'ok' }, notes: { [va.id]: '电池不蓄电' } } }));
    okj(await api('POST', `/api/records/${kv.id}/${y1}/sign`, { token: V, body: { dataUrl: PNG } }));
    const ngOf = async (q = '') => okj(await api('GET', `/api/stats/ng?from=${y2}&to=${y1}&deptId=${kv.id}${q}`, { token: A }));
    const brief = l => l.map(x => [x.date, x.deviceCode, x.signed, x.signVoided, x.deviceStatus]);
    assert.deepEqual(brief(await ngOf()), [[y2, 'VD-002', true, false, 'in_use'], [y1, 'VD-001', true, false, 'in_use']]);

    // ① 作废日签：结果保留（异常还在），但标明「签字已作废」；可按签字状态筛选
    okj(await api('POST', '/api/admin/signs/void', { token: A, body: { type: 'day', deptId: kv.id, key: y1, reason: '测试' } }));
    assert.deepEqual(brief(await ngOf()), [[y2, 'VD-002', true, false, 'in_use'], [y1, 'VD-001', false, true, 'in_use']],
      '作废后异常仍在（巡检结果不删），但要标明这天的签字已作废');
    assert.deepEqual((await ngOf('&sign=signed')).map(x => x.date), [y2], '只看已日签：作废的那天不出现');
    assert.deepEqual((await ngOf('&sign=unsigned')).map(x => x.date), [y1], '只看未日签：只有作废的那天');
    errj(await api('GET', '/api/stats/ng?sign=abc', { token: A }), 400, 'BAD_INPUT', 'sign 参数非法');
    errj(await api('GET', '/api/stats/ng?from=2026-1-1', { token: A }), 400, 'BAD_INPUT', '日期格式非法');
    errj(await api('GET', '/api/export/ng.xlsx?sign=abc', { token: Q }), 400, 'BAD_INPUT', '导出 sign 参数非法');
    let rows = await xlsxRows(await api('GET', `/api/export/ng.xlsx?from=${y2}&to=${y1}&deptId=${kv.id}`, { token: Q, raw: true }), '异常清单');
    assert.deepEqual(rows[0].slice(-2), ['当日签字', '设备现状']);
    assert.deepEqual(rows.slice(1).map(r => r.slice(-2)), [['已日签', '在用'], ['签字已作废，待重签', '在用']]);
    rows = await xlsxRows(await api('GET', `/api/export/ng.xlsx?from=${y2}&to=${y1}&deptId=${kv.id}&sign=unsigned`, { token: Q, raw: true }), '异常清单');
    assert.equal(rows.length, 2, '导出与页面同一套「签字状态」筛选');
    const mrows = await xlsxRows(await api('GET', `/api/export/monthly.xlsx?deptId=${kv.id}&month=${P.moOf(y1)}`, { token: Q, raw: true }), '异常清单');
    assert.equal(mrows[0][6], '日签');
    assert.equal(mrows.find(r => r[0] === y1)[6], '签字已作废，待重签', '月报的异常清单也标出签字已作废');
    // 巡检员核对改正后重签：异常从清单消失
    okj(await api('PUT', `/api/records/${kv.id}/${y1}`, { token: V, body: { checks: { [va.id]: 'ok', [vb.id]: 'ok' }, notes: {} } }));
    okj(await api('POST', `/api/records/${kv.id}/${y1}/sign`, { token: V, body: { dataUrl: PNG } }));
    assert.deepEqual((await ngOf()).map(x => x.date), [y2], '改正为正常并重签后，那天的异常不再出现');

    // ② 报废设备：以前的异常作为历史保留，标出设备现状
    okj(await api('PATCH', `/api/admin/devices/${vb.id}`, { token: A, body: { status: 'scrapped' } }));
    assert.equal((await ngOf())[0].deviceStatus, 'scrapped');
    rows = await xlsxRows(await api('GET', `/api/export/ng.xlsx?from=${y2}&to=${y1}&deptId=${kv.id}`, { token: Q, raw: true }), '异常清单');
    assert.equal(rows[1][8], '已报废');

    // ③ 删除巡检过的设备：409，说明有几天记录、作废签字不删记录、该怎么做；改为停用可以
    let e = errj(await api('DELETE', `/api/admin/devices/${vb.id}`, { token: A }), 409, 'CONFLICT', '删除巡检过的设备');
    assert.ok(e.message.includes('有 2 天的巡检记录') && e.message.includes(`最近一次 ${y1}`)
      && e.message.includes('作废签字只撤销签字') && e.message.includes('已停用'), e.message);
    okj(await api('PATCH', `/api/admin/devices/${vb.id}`, { token: A, body: { status: 'retired' } }), '一键改为停用');
    const vc = okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: kv.id, catName: '除颤类', code: 'VD-003', name: '录错的设备' } }));
    okj(await api('DELETE', `/api/admin/devices/${vc.id}`, { token: A }), '没巡检过的设备可以删');
    assert.ok(okj(await api('GET', '/api/admin/audit', { token: A })).some(a => a.action === 'device_delete' && a.detail.includes('VD-003')), '删除设备记审计');

    // ④ 状态无效的旧数据：报错说清是哪个值；体检列出；改好后手机端能巡检
    e = errj(await api('PATCH', `/api/admin/devices/${va.id}`, { token: A, body: { status: 'active' } }), 400, 'BAD_INPUT', '改成 active');
    assert.ok(e.message.includes('「active」'), e.message);
    sql.prepare(`INSERT INTO devices (dept_id, cat_name, code, name, status, created_at, updated_at)
      VALUES (?, '除颤类', 'VD-010', '备用除颤仪', '备用', 'x', 'x')`).run(+kv.id);
    report = require('child_process').execFileSync('node', ['src/scripts/check-signs.js'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
    assert.ok(report.includes('✗ 设备状态无效 · 1 台') && report.includes('VD-010 备用除颤仪 · 状态「备用」'), report);
    let h5 = okj(await api('GET', `/api/devices?deptId=${kv.id}`, { token: V }));
    assert.ok(!h5.some(x => x.code === 'VD-010' && x.status === 'in_use'));
    const v10 = okj(await api('GET', '/api/admin/devices', { token: A })).find(x => x.code === 'VD-010');
    okj(await api('PATCH', `/api/admin/devices/${v10.id}`, { token: A, body: { ...v10, status: 'in_use' } }), '后台编辑：重新选了状态');
    report = require('child_process').execFileSync('node', ['src/scripts/check-signs.js'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
    assert.ok(!report.includes('设备状态无效'), report);
    h5 = okj(await api('GET', `/api/devices?deptId=${kv.id}`, { token: V }));
    assert.ok(h5.some(x => x.code === 'VD-010' && x.status === 'in_use'), '改好后手机端能巡检');

    // 旧数据导入：品类为空 → 未分类，状态认不出 → 在用
    okj(await api('POST', '/api/admin/import/legacy', { token: A, body: {
      depts: [{ id: 'c1', name: '作废测试科' }], devices: [{ id: 'v9', deptId: 'c1', code: 'VD-009', name: '吸痰器', status: 'active' }] } }));
    const v9 = okj(await api('GET', '/api/admin/devices', { token: A })).find(x => x.code === 'VD-009');
    assert.deepEqual([v9.catName, v9.status], ['未分类', 'in_use']);
  }
  ok('作废日签：异常保留并标「签字已作废，待重签」、可按签字状态筛选/导出，改正重签后消失；报废设备的历史异常标出现状');
  ok('删除巡检过的设备 → 409 说明记录天数与改停用的办法，一键停用可用；无效状态报出原值、体检列出、改好后手机端可巡检');

  step = '历史数据导入：手工编的 JSON（状态写法、缺项、未结束周期的签字、关联账号）';
  {
    const w = P.wkOf(today), lw = P.addDay(w, -7);
    const sg = (name, at) => ({ name, title: '', dataUrl: PNG, opinion: '', at });
    const recs = [];
    for (let d = lw; d <= P.addDay(lw, 6); d = P.addDay(d, 1)) {
      if (d === P.addDay(lw, 2)) continue; // 上周少一天日签 → 上周的周签不符合规则
      recs.push({ id: 'r' + d, deptId: 'h1', date: d, checks: { hv1: 'ok', hv2: 'ok', hvX: 'ok' },
        inspectorId: 'hu1', inspectorName: '导入巡检员', sign: sg('导入巡检员', d + ' 09:00') });
    }
    recs.push({ deptId: 'h1', date: P.addDay(today, 2), checks: { hv1: 'ok' }, sign: sg('导入巡检员', 'x') });
    const data = {
      depts: [{ id: 'h1', name: '导入一科', status: 'active' }, { id: 'h2', name: '导入二科', status: 'inactive' }, { id: 'h3' }],
      devices: [
        { id: 'hv1', deptId: 'h1', code: 'HX-001', name: '除颤仪', status: 'active' },
        { id: 'hv2', deptId: 'h1', code: 'HX-002', name: '监护仪', catName: '监护类', status: 'inactive' },
        { id: 'hv3', deptId: 'h1', code: 'HX-003', name: '吸引器', catName: '吸引类', status: '报废' },
        { id: 'hv4', deptId: 'h1', code: 'HX-004', catName: '吸引类', status: '借出' },
        { id: 'hv5', deptId: 'h1', name: '没编码' },
        { id: 'hv6', deptId: 'h1', catName: '吸引类' }
      ],
      members: [{ id: 'hm1', deptId: 'h1', name: '导入护士长', title: '护士长' }, { id: 'hm2', deptId: 'h1' }],
      users: [{ id: 'hu1', username: 'imp-insp', displayName: '导入巡检员', role: '巡检员', deptIds: ['h1'] }, { id: 'hu2', displayName: '无账号名' }],
      records: recs,
      weeksigns: [{ deptId: 'h1', week: lw, sign: sg('导入护士长', P.addDay(lw, 7) + ' 09:00') },
        { deptId: 'h1', week: w, sign: sg('导入护士长', today + ' 09:00') }],
      monthsigns: [{ deptId: 'h1', month: P.moOf(today), sign: sg('设备科', today + ' 10:00') }]
    };
    const cnt = () => ['devices', 'files', 'records', 'users'].map(t => sql.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c);
    const before = cnt();
    errj(await api('POST', '/api/admin/import/legacy?dryRun=1', { token: Q, body: data }), 403, 'FORBIDDEN', '设备科不能导入历史数据');
    const dry = okj(await api('POST', '/api/admin/import/legacy?dryRun=1', { token: A, body: data }));
    assert.equal(dry.dryRun, true);
    assert.deepEqual(cnt(), before, '先检查不应写入任何设备、签名图、记录、账号');
    assert.deepEqual(dry.passwords, {}, '先检查不生成密码');
    const res = okj(await api('POST', '/api/admin/import/legacy', { token: A, body: data }));
    assert.equal(res.dryRun, false);
    assert.deepEqual([res.imported, res.errors, res.warnings], [dry.imported, dry.errors, dry.warnings], '先检查与正式导入的结果应一致');
    assert.deepEqual(res.imported, { depts: 2, devices: 5, members: 1, users: 1, records: 6, weeksigns: 1, monthsigns: 0 });
    const msgs = l => l.map(e => `${e.where}：${e.message}`).join('\n');
    const has = (l, where, frag) => assert.ok(l.some(e => e.where.includes(where) && e.message.includes(frag)), `缺少「${where} … ${frag}」：\n${msgs(l)}`);
    has(res.errors, '科室 id=h3', '缺少科室名称');
    has(res.warnings, '设备编码', '1 台设备没有编码，已按「/」（没有编码）导入');
    has(res.errors, '设备 (没有编码)', '没有设备编码也没有设备名称');
    has(res.errors, '签字人', '缺少姓名');
    has(res.errors, '账号 无账号名', '缺少登录账号名');
    has(res.errors, `日巡检 导入一科 ${P.addDay(today, 2)}`, '不能提前录入');
    has(res.errors, `周签 导入一科 ${w} 起`, '不能提前周签');
    has(res.errors, `月签 导入一科 ${P.moOf(today)}`, '不能提前月签');
    has(res.warnings, '设备状态', '「active」→ 在用 1 台');
    has(res.warnings, '设备状态', '「inactive」→ 已停用 1 台');
    has(res.warnings, '设备状态', '「报废」→ 已报废 1 台');
    has(res.warnings, '设备 HX-004', '状态「借出」认不出');
    has(res.warnings, '设备 HX-004', '没有设备名称');
    has(res.warnings, '设备品类', '2 台设备没有品类');
    has(res.warnings, '日巡检 导入一科', '6 天的记录里共有 6 项结果对应不上设备');
    has(res.warnings, `周签 导入一科 ${lw} 起`, '有 1 天没有日签');
    const st = Object.fromEntries(sql.prepare("SELECT code, status, cat_name FROM devices WHERE code LIKE 'HX-%'").all().map(r => [r.code, `${r.status}/${r.cat_name}`]));
    assert.deepEqual(st, { 'HX-001': 'in_use/未分类', 'HX-002': 'retired/监护类', 'HX-003': 'scrapped/吸引类', 'HX-004': 'in_use/吸引类' },
      'active→在用、inactive→停用、报废→报废（以前一律变成在用）');
    assert.equal(sql.prepare("SELECT status FROM depts WHERE name = '导入二科'").get().status, 'off');
    const iu = sql.prepare("SELECT id FROM users WHERE username = 'imp-insp'").get().id;
    const hd = sql.prepare("SELECT id FROM depts WHERE name = '导入一科'").get().id;
    const r1 = sql.prepare('SELECT inspector_id, sign_user_id FROM records WHERE dept_id = ? AND date = ?').get(hd, lw);
    assert.deepEqual([r1.inspector_id, r1.sign_user_id], [iu, iu], '巡检人、日签人关联到导入的账号');
    const rec = okj(await api('GET', `/api/records?deptId=${hd}&from=${lw}&to=${lw}`, { token: A }))[0];
    assert.equal(rec.sign.userId, String(iu), '手机端「我的签字记录」按 sign.userId 认人');
    const ws = sql.prepare(`SELECT m.name, w.stat_checked, w.stat_ng, w.stat_days FROM week_signs w
      LEFT JOIN members m ON m.id = w.sign_member_id WHERE w.dept_id = ? AND w.week_start = ?`).get(hd, lw);
    assert.deepEqual([ws.name, ws.stat_checked, ws.stat_ng, ws.stat_days], ['导入护士长', 12, 0, 6], '周签人关联名单；没带统计时按记录算');
    assert.ok(!sql.prepare('SELECT 1 FROM week_signs WHERE dept_id = ? AND week_start = ?').get(hd, w), '本周的周签没有导入（不锁本周）');
    // 重新导入同一份：已有记录合并成一条提示；管理员改好的品类不被冲掉
    sql.prepare("UPDATE devices SET cat_name = '除颤仪' WHERE code = 'HX-001'").run();
    const again = okj(await api('POST', '/api/admin/import/legacy', { token: A, body: data }));
    assert.equal(again.imported.records, 0);
    has(again.errors, '日巡检 导入一科', '6 天系统里已有记录');
    assert.equal(sql.prepare("SELECT COUNT(*) AS c FROM devices WHERE name = '没编码' AND code = '/'").get().c, 1, '没编码的设备重新导入不重复新增');
    assert.equal(again.imported.devices, 0, JSON.stringify(again.imported));
    assert.equal(again.errors.filter(e => e.message.includes('系统里已有记录')).length, 1, '同一科室的重复记录合并成一条提示');
    assert.equal(sql.prepare("SELECT cat_name FROM devices WHERE code = 'HX-001'").get().cat_name, '除颤仪', '重新导入不冲掉管理员改好的品类');
    // 结构不对的整体数据：明确报错
    errj(await api('POST', '/api/admin/import/legacy', { token: A, body: [1, 2] }), 400, 'BAD_INPUT', '顶层是数组');
    // 某一条在数据库里意外出错：只跳过这一条，其余照常导入，已存的签名图不留孤儿文件
    sql.exec(`CREATE TRIGGER regress_boom_dev BEFORE INSERT ON devices WHEN NEW.code = 'BOOM-1'
      BEGIN SELECT RAISE(ABORT, '模拟数据库出错'); END;
      CREATE TRIGGER regress_boom_ws BEFORE INSERT ON week_signs WHEN NEW.sign_name = '炸'
      BEGIN SELECT RAISE(ABORT, '模拟数据库出错'); END;`);
    const pngs = () => { let n = 0; const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name)) : n++; }; walk(path.join(DATA_DIR, 'files')); return n; };
    const p0 = pngs();
    const boom = okj(await api('POST', '/api/admin/import/legacy', { token: A, body: {
      depts: [{ id: 'b1', name: '导入一科' }],
      devices: [{ id: 'x1', deptId: 'b1', code: 'BOOM-1', name: '炸' }, { id: 'x2', deptId: 'b1', code: 'BOOM-2', name: '好的' }],
      weeksigns: [{ deptId: 'b1', week: P.addDay(lw, -7), sign: sg('炸', 'x') }]
    } }), '单条出错不应让整单失败');
    sql.exec('DROP TRIGGER regress_boom_dev; DROP TRIGGER regress_boom_ws;');
    has(boom.errors, '设备 BOOM-1', '导入出错，已跳过：模拟数据库出错');
    has(boom.errors, `周签 导入一科 ${P.addDay(lw, -7)} 起`, '导入出错，已跳过');
    assert.equal(boom.imported.devices, 1, 'BOOM-2 照常导入');
    assert.equal(pngs(), p0, '出错那条的签名图已删除，不留孤儿文件');
  }
  ok('历史导入：先检查不写数据、与正式导入结果一致；缺项逐条跳过（以前整单 500）；active / inactive / 报废 按同义词换算');
  ok('今天以后的记录、未结束的周签月签不导入；不合规则的周签照导并提示；巡检人 / 日签人关联账号、周签人关联名单、统计按记录算；重复导入合并提示、不冲掉已改的品类');

  step = '设备台账批量处理';
  {
    const kb = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '批量测试科' } }));
    const ids = [];
    for (const code of ['PL-001', 'PL-002', 'PL-003', 'PL-004']) {
      ids.push(okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: kb.id, catName: '测试', code, name: code } })).id);
    }
    okj(await api('POST', '/api/admin/users', { token: A, body: { username: 'plinsp', password: 'Pass@123', displayName: '批量测试员', role: 'inspector', deptIds: [kb.id] } }));
    const B = await login('plinsp');
    okj(await api('PUT', `/api/records/${kb.id}/${today}`, { token: B, body: { checks: { [ids[0]]: 'ok' }, notes: {} } }), 'PL-001 巡检一次');
    const batch = (token, body) => api('POST', '/api/admin/devices/batch', { token, body });
    errj(await batch(A, { ids: [], action: 'delete' }), 400, 'BAD_INPUT', '没勾选');
    errj(await batch(A, { ids, action: 'move' }), 400, 'BAD_INPUT', '动作不对');
    errj(await batch(A, { ids, action: 'status', status: 'active' }), 400, 'BAD_INPUT', '状态不对');
    errj(await batch(A, { ids, action: 'status' }), 400, 'BAD_INPUT', '没选状态');
    errj(await batch(A, { ids: ['abc'], action: 'delete' }), 400, 'BAD_INPUT', 'id 不对');
    errj(await batch(A, { ids: Array.from({ length: 2001 }, (_, i) => i + 1), action: 'delete' }), 400, 'BAD_INPUT', '超过 2000 台');
    errj(await batch(B, { ids, action: 'delete' }), 403, 'FORBIDDEN', '巡检员批量处理');
    let r = okj(await batch(Q, { ids: [ids[2], ids[3]], action: 'status', status: 'retired' }), '设备科批量停用');
    assert.deepEqual(r.updated.map(x => x.code), ['PL-003', 'PL-004']);
    r = okj(await batch(A, { ids: [...ids, '999999'], action: 'delete' }));
    assert.deepEqual(r.deleted.map(x => x.code), ['PL-002', 'PL-003', 'PL-004'], '没巡检过的删掉（停用的也能删）');
    assert.deepEqual(r.blocked.map(x => [x.code, x.days, x.last]), [['PL-001', 1, today]], '巡检过的不删，带记录天数和最近日期');
    assert.deepEqual(r.missing, ['999999']);
    okj(await batch(A, { ids: r.blocked.map(x => x.id), action: 'status', status: 'retired' }), '删不掉的一键改停用');
    assert.equal(sql.prepare('SELECT status FROM devices WHERE id = ?').get(+ids[0]).status, 'retired');
    const audits = okj(await api('GET', '/api/admin/audit', { token: A })).filter(a => a.action.startsWith('device_batch_'));
    assert.ok(audits.some(a => a.action === 'device_batch_delete' && a.detail.includes('n=3') && a.detail.includes('PL-002')), JSON.stringify(audits));
    assert.ok(audits.some(a => a.action === 'device_batch_status' && a.detail.includes('status=retired') && a.detail.includes('PL-001')), JSON.stringify(audits));
  }
  ok('批量改状态 / 批量删除：巡检过的不删、列出天数和最近日期，可一键改停用；校验勾选、动作、状态、数量；记审计；巡检员无权');

  step = '科室管理：导入模板、Excel 批量导入、批量启用停用删除';
  {
    // 模板
    let res = await api('GET', '/api/admin/depts/import-template', { token: A, raw: true });
    assert.equal(res.status, 200);
    const tpl = await xlsxRows(res, '科室导入');
    assert.deepEqual(tpl[0], ['科室名称', '编码', '排序', '状态'], '模板第 1 张表只有表头');
    assert.equal(tpl.length, 1, '示例在第 2 张表，导入时不会被读到');
    // 导入：新增 / 更新（留空不改动）/ 逐行报错
    sql.prepare("UPDATE depts SET code = 'K2', sort = 3, status = 'on' WHERE id = ?").run(+dept.id);
    const d2name = sql.prepare('SELECT name FROM depts WHERE id = ?').get(+dept.id).name; // 前面「改名同步」改过名
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('科室导入');
    ws.addRow(['科室名称', '编码', '排序', '状态']);
    ws.addRow(['导入甲科', 'JA', 5, '启用']);
    ws.addRow(['导入乙科', '', '', '停用']);
    ws.addRow([d2name, '', 7, '']);            // 已有科室：只改排序，编码、状态不动
    ws.addRow(['', 'X', '', '']);               // 缺名称
    ws.addRow(['导入甲科', 'JB', '', '']);      // 文件内重复
    ws.addRow(['导入丙科', '', 'abc', '']);     // 排序不是整数
    ws.addRow(['导入丁科', '', '', '暂停']);    // 状态认不出
    ws.addRow([]);                              // 空行忽略
    const fd = new FormData();
    fd.append('file', new Blob([await wb.xlsx.writeBuffer()]), 'depts.xlsx');
    const r = await fetch(BASE + '/api/admin/depts/import', { method: 'POST', headers: { authorization: `Bearer ${Q}`, 'x-device-id': 'regress-dev' }, body: fd });
    const out = await r.json();
    assert.equal(r.status, 200, JSON.stringify(out));
    assert.deepEqual([out.created, out.updated, out.errors.map(e => e.row)], [2, 1, [5, 6, 7, 8]], JSON.stringify(out));
    assert.ok(out.errors[1].message.includes('与第 2 行的科室名称重复') && out.errors[3].message.includes('启用 / 停用'), JSON.stringify(out.errors));
    const dq = n => sql.prepare('SELECT code, sort, status FROM depts WHERE name = ?').get(n);
    assert.deepEqual(dq('导入甲科'), { code: 'JA', sort: 5, status: 'on' });
    assert.deepEqual(dq('导入乙科'), { code: '', sort: 0, status: 'off' });
    assert.deepEqual(dq(d2name), { code: 'K2', sort: 7, status: 'on' }, '已有科室：留空的编码、状态不改动');
    assert.ok(okj(await api('GET', '/api/admin/audit', { token: A })).some(a => a.action === 'depts_import' && a.detail.includes('created=2')));
    // 批量：校验
    const bat = (token, body) => api('POST', '/api/admin/depts/batch', { token, body });
    errj(await bat(A, { ids: [], action: 'delete' }), 400, 'BAD_INPUT', '没勾选');
    errj(await bat(A, { ids: [dept.id], action: 'move' }), 400, 'BAD_INPUT', '动作不对');
    errj(await bat(A, { ids: [dept.id], action: 'status', status: 'x' }), 400, 'BAD_INPUT', '状态不对');
    const I2 = await login('pjt');
    errj(await bat(I2, { ids: [dept.id], action: 'status', status: 'off' }), 403, 'FORBIDDEN', '巡检员批量处理科室');
    // 批量删除：没用过的删掉；有记录的、有护士长账号的不删并写明原因
    const ja = sql.prepare("SELECT id FROM depts WHERE name = '导入甲科'").get().id;
    const yi = sql.prepare("SELECT id FROM depts WHERE name = '导入乙科'").get().id;
    const hd2 = sql.prepare("SELECT id FROM depts WHERE name = '待删科室'").get().id;
    okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: String(ja), catName: '测试', code: 'JA-001', name: '没巡检过的设备' } }));
    res = okj(await bat(A, { ids: [ja, yi, dept.id, hd2, 999999], action: 'delete' }));
    assert.deepEqual(res.deleted.map(x => x.name).sort(), ['导入乙科', '导入甲科'], '没用过的科室删掉（连同没巡检过的设备）');
    assert.ok(!sql.prepare("SELECT 1 FROM devices WHERE code = 'JA-001'").get(), '科室下没巡检过的设备一并删除');
    const why = Object.fromEntries(res.blocked.map(x => [x.name, x.reason]));
    assert.ok(why[d2name] && why[d2name].includes('巡检或签字记录'), JSON.stringify(why));
    assert.ok(why['待删科室'] && why['待删科室'].includes('护士长账号'), JSON.stringify(why));
    assert.deepEqual(res.missing, ['999999']);
    // 删不掉的一键停用
    res = okj(await bat(Q, { ids: res.blocked.map(x => x.id), action: 'status', status: 'off' }));
    assert.equal(res.updated.length, 2);
    assert.equal(dq('待删科室').status, 'off');
    okj(await bat(A, { ids: [dept.id], action: 'status', status: 'on' }), '改回启用（后面不影响）');
    const audits = okj(await api('GET', '/api/admin/audit', { token: A })).filter(a => a.action.startsWith('dept_batch_'));
    assert.ok(audits.some(a => a.action === 'dept_batch_delete' && a.detail.includes('n=2')), JSON.stringify(audits));
    assert.ok(audits.some(a => a.action === 'dept_batch_status' && a.detail.includes('status=off')), JSON.stringify(audits));
  }
  ok('科室：导入模板只有表头；Excel 按名称新增 / 更新（留空不改动）、逐行报错；批量删除只删没用过的、写明原因，可一键停用；校验与权限；记审计');

  step = '设备序列号（选填）：新增、编辑、Excel 模板与导入、历史导入';
  {
    const ks = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '序列号科' } }));
    const list = async () => okj(await api('GET', '/api/admin/devices', { token: A }));
    const byCode = async code => (await list()).find(x => x.code === code);
    // 新增：去首尾空白；不填为空串；超长 400
    let v = okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: ks.id, catName: '除颤类', code: 'SN-D1', name: '除颤仪', serial: '  CD21A0458  ' } }));
    assert.equal(v.serial, 'CD21A0458', '序列号去首尾空白');
    const v2 = okj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: ks.id, catName: '除颤类', code: 'SN-D2', name: '除颤仪' } }));
    assert.equal(v2.serial, '', '不填序列号为空串');
    errj(await api('POST', '/api/admin/devices', { token: A, body: { deptId: ks.id, catName: '除颤类', code: 'SN-D3', name: '除颤仪', serial: 'X'.repeat(61) } }), 400, 'BAD_INPUT', '序列号超长');
    // 编辑：不传不动；传空串清空；改别的字段不影响序列号
    v = okj(await api('PATCH', `/api/admin/devices/${v.id}`, { token: A, body: { location: '抢救室 1' } }));
    assert.equal(v.serial, 'CD21A0458', '编辑别的字段，序列号不动');
    v = okj(await api('PATCH', `/api/admin/devices/${v.id}`, { token: A, body: { serial: 'NEW-SN' } }));
    assert.equal(v.serial, 'NEW-SN');
    v = okj(await api('PATCH', `/api/admin/devices/${v.id}`, { token: A, body: { serial: '' } }));
    assert.equal(v.serial, '', '传空串清空');
    errj(await api('PATCH', `/api/admin/devices/${v.id}`, { token: A, body: { serial: 'Y'.repeat(61) } }), 400, 'BAD_INPUT', '编辑时序列号超长');
    // 模板：序列号在最后一列，整列文本格式
    const tres = await api('GET', '/api/admin/devices/import-template', { token: A, raw: true });
    const twb = new ExcelJS.Workbook(); await twb.xlsx.load(Buffer.from(await tres.arrayBuffer()));
    const hdr = twb.worksheets[0].getRow(1).values.slice(1);
    assert.equal(hdr[hdr.length - 1], '序列号', '序列号是模板最后一列：' + hdr.join('/'));
    assert.equal(hdr.length, 10);
    assert.equal(twb.worksheets[0].getColumn(10).numFmt, '@', '序列号整列是文本格式（长数字、开头的 0 不会被 Excel 改掉）');
    // Excel 导入
    const up = async rows => {
      const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('设备导入');
      rows.forEach(r => ws.addRow(r));
      const fd = new FormData();
      fd.append('file', new Blob([await wb.xlsx.writeBuffer()]), 'devices.xlsx');
      const r = await fetch(BASE + '/api/admin/devices/import', { method: 'POST', headers: { authorization: `Bearer ${A}`, 'x-device-id': 'regress-dev' }, body: fd });
      return r.json();
    };
    const H10 = ['科室名称', '设备品类', '设备编码', '设备名称', '型号', '位置', '状态', '有效期', '提醒提前天数', '序列号'];
    await api('PATCH', `/api/admin/devices/${v2.id}`, { token: A, body: { serial: 'KEEP-ME' } });
    let out = await up([H10,
      ['序列号科', '监护类', 'SN-M1', '监护仪', 'ePM10', '', '', '', '', '0012345'],          // 新设备：带序列号（开头的 0 保留）
      ['序列号科', '除颤类', 'SN-D2', '除颤仪', '', '', '', '', '', ''],                      // 已有：留空不改动
      ['序列号科', '除颤类', 'SN-D1', '除颤仪', '', '', '', '', '', 'FROM-XLSX'],             // 已有：填了就更新
      ['序列号科', '监护类', 'SN-M2', '监护仪', '', '', '', '', '', 12345678901234567],       // 很长的纯数字被 Excel 当数字存 → 报错
      ['序列号科', '监护类', 'SN-M3', '监护仪', '', '', '', '', '', 'Z'.repeat(61)]           // 超长 → 报错
    ]);
    assert.deepEqual([out.created, out.updated, out.errors.map(e => e.row)], [1, 2, [5, 6]], JSON.stringify(out));
    assert.ok(out.errors[0].message.includes('文本') && out.errors[1].message.includes('60'), JSON.stringify(out.errors));
    assert.equal((await byCode('SN-M1')).serial, '0012345');
    assert.equal((await byCode('SN-D2')).serial, 'KEEP-ME', '导入时序列号留空不改动');
    assert.equal((await byCode('SN-D1')).serial, 'FROM-XLSX');
    out = await up([H10, ['序列号科', '除颤类', 'SN-D1', '除颤仪', '', '', '', '', '', '无']]);
    assert.equal((await byCode('SN-D1')).serial, '/', '填「无」记为「/」（没有序列号）');
    out = await up([H10, ['序列号科', '除颤类', 'SN-D1', '除颤仪', '', '', '', '', '', '清空']]);
    assert.equal((await byCode('SN-D1')).serial, '', '填「清空」清空');
    // 老模板（9 列，没有序列号这一列）：不碰已录的序列号
    out = await up([H10.slice(0, 9), ['序列号科', '除颤类', 'SN-D2', '除颤仪', '', '抢救室 9', '', '', '']]);
    assert.equal(out.updated, 1, JSON.stringify(out));
    const d2 = await byCode('SN-D2');
    assert.deepEqual([d2.serial, d2.location], ['KEEP-ME', '抢救室 9'], '老模板导入不碰序列号');
    // 历史 JSON 导入带序列号
    okj(await api('POST', '/api/admin/import/legacy', { token: A, body: {
      depts: [{ id: 's1', name: '序列号科' }],
      devices: [{ id: 'sv1', deptId: 's1', code: 'SN-L1', name: '吸引器', catName: '吸引类', serial: ' L-SN-1 ' }, { id: 'sv2', deptId: 's1', code: 'SN-D2', name: '除颤仪' }] } }));
    assert.equal((await byCode('SN-L1')).serial, 'L-SN-1');
    assert.equal((await byCode('SN-D2')).serial, 'KEEP-ME', '历史导入没带序列号时不动已有的');
  }
  ok('序列号：选填、去空白、限 60 字；编辑不传不动；模板最后一列、整列文本；导入留空不动、填「无」记为「/」、填「清空」清空、长数字被 Excel 截断的拦下；老模板与历史导入不碰已录的');

  step = '设备编码 / 序列号：「/」= 没有、可以重复；其他的不能重复';
  {
    const xg = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '斜杠科' } }));
    const devs = async () => okj(await api('GET', `/api/admin/devices?deptId=${xg.id}`, { token: A }));
    const add = body => api('POST', '/api/admin/devices', { token: A, body: { deptId: xg.id, ...body } });
    // 新增：「/」可以重复；「无」「、」「－」按「/」；不填报错并提示填「/」
    const a1 = okj(await add({ catName: '呼吸类', code: '/', name: '简易呼吸器', location: '抢救室' }));
    const a2 = okj(await add({ catName: '呼吸类', code: '/', name: '简易呼吸器', location: '抢救室' }));
    const a3 = okj(await add({ catName: '吸引类', code: ' 无 ', name: '吸痰器' }));
    const a3b = okj(await add({ catName: '吸引类', code: '、', name: '吸痰器（备用）' }));
    assert.deepEqual([a1.code, a2.code, a3.code, a3b.code], ['/', '/', '/', '/'], '「/」可以重复；「无」「、」统一成「/」');
    let e = errj(await add({ catName: '除颤类', code: '  ', name: '除颤仪' }), 400, 'BAD_INPUT', '编码为空');
    assert.ok(e.message.includes('「/」'), '提示没有编码填「/」：' + e.message);
    const a4 = okj(await add({ catName: '除颤类', code: 'XG-1', name: '除颤仪', serial: 'SN-X1' }));
    e = errj(await add({ catName: '除颤类', code: 'XG-1', name: '另一台除颤仪' }), 409, 'CONFLICT', '编码重复');
    assert.ok(e.message.includes('斜杠科') && e.message.includes('除颤仪') && e.message.includes('不能重复'), '说清楚被哪台占用：' + e.message);
    // 序列号：不区分大小写判重；「/」和空的可以重复
    e = errj(await add({ catName: '除颤类', code: 'XG-9', name: '除颤仪', serial: ' sn-x1 ' }), 409, 'CONFLICT', '序列号重复（大小写不同）');
    assert.ok(e.message.includes('XG-1 除颤仪') && e.message.includes('序列号不能重复'), e.message);
    const s1 = okj(await add({ catName: '监护类', code: 'XG-6', name: '监护仪', serial: '/' }));
    const s2 = okj(await add({ catName: '监护类', code: 'XG-7', name: '监护仪', serial: '暂无' }));
    const s3 = okj(await add({ catName: '监护类', code: 'XG-8', name: '监护仪' }));
    assert.deepEqual([s1.serial, s2.serial, s3.serial], ['/', '/', ''], '序列号「/」「暂无」→「/」；不填为空');
    // 编辑：改成别人的编码 / 序列号 → 409；改成「/」可以；不改编码序列号的编辑照常
    errj(await api('PATCH', `/api/admin/devices/${s1.id}`, { token: A, body: { code: 'XG-1' } }), 409, 'CONFLICT', '编辑成重复编码');
    errj(await api('PATCH', `/api/admin/devices/${s1.id}`, { token: A, body: { serial: 'SN-X1' } }), 409, 'CONFLICT', '编辑成重复序列号');
    assert.equal(okj(await api('PATCH', `/api/admin/devices/${s3.id}`, { token: A, body: { code: '/' } })).code, '/');
    assert.equal(okj(await api('PATCH', `/api/admin/devices/${a4.id}`, { token: A, body: { serial: 'sn-X1' } })).serial, 'sn-X1', '自己的序列号只改大小写不算重复');
    // 以前录进去的重号（这一版之前没判重）：不挡住改位置这类编辑；体检列出来
    sql.prepare('UPDATE devices SET serial = ? WHERE id = ?').run('SN-X1', +s2.id);
    assert.equal(okj(await api('PATCH', `/api/admin/devices/${s2.id}`, { token: A, body: { location: '2 床' } })).location, '2 床', '原有重号不挡别的编辑');
    const chk = require('child_process').spawnSync('node', ['src/scripts/check-signs.js'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
    assert.ok(chk.stdout.includes('✗ 序列号重复') && chk.stdout.includes('XG-7 监护仪') && chk.stdout.includes('XG-1 除颤仪'), '体检列出重号：' + chk.stdout);
    okj(await api('PATCH', `/api/admin/devices/${s2.id}`, { token: A, body: { serial: '/' } }));
    const chk2 = require('child_process').spawnSync('node', ['src/scripts/check-signs.js'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
    assert.ok(!chk2.stdout.includes('序列号重复'), chk2.stdout);
    // 排序：有编码的在前，「/」的在后按名称
    let codes = (await devs()).map(d => d.code + ':' + d.name);
    assert.deepEqual(codes, ['XG-1:除颤仪', 'XG-6:监护仪', 'XG-7:监护仪', '/:吸痰器', '/:吸痰器（备用）', '/:监护仪', '/:简易呼吸器', '/:简易呼吸器'], codes.join(' | '));
    assert.deepEqual(okj(await api('GET', `/api/devices?deptId=${xg.id}`, { token: A })).map(d => d.code + ':' + d.name), codes, '手机端同样的顺序');

    // Excel 导入
    const up = async rows => {
      const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('设备导入');
      rows.forEach(r => ws.addRow(r));
      const fd = new FormData();
      fd.append('file', new Blob([await wb.xlsx.writeBuffer()]), 'devices.xlsx');
      const r = await fetch(BASE + '/api/admin/devices/import', { method: 'POST', headers: { authorization: `Bearer ${A}`, 'x-device-id': 'regress-dev' }, body: fd });
      return r.json();
    };
    const H = ['科室名称', '设备品类', '设备编码', '设备名称', '型号', '位置', '状态', '有效期', '提醒提前天数', '序列号'];
    const R = (cat, code, name, loc, serial) => ['斜杠科', cat, code, name, '', loc, '', '', '', serial];
    const resp = () => R('呼吸类', '/', '简易呼吸器', '抢救室', '');
    const count = (code, name) => sql.prepare('SELECT COUNT(*) AS c FROM devices WHERE dept_id = ? AND code = ? AND name = ?').get(+xg.id, code, name).c;
    let out = await up([H,
      resp(), resp(),                                   // 2、3 行：对应台账里已有的两台「/」简易呼吸器
      R('呼吸类', '－', '简易呼吸器', '抢救室', ''),      // 4：「－」按「/」，台账里只有两台 → 新增第三台
      R('吸引类', '/', '吸引器', '', 'XS-001'),           // 5：新设备，带序列号
      R('吸引类', 'XG-2', '吸引器', '', 'XS-002'),        // 6：新设备
      R('吸引类', 'XG-2', '吸引器', '', ''),              // 7：同文件编码重复 → 报错
      R('吸引类', 'XG-3', '吸引器', '', 'xs-002'),        // 8：同文件序列号重复（大小写不同）→ 报错
      R('除颤类', 'XG-4', '除颤仪', '', 'SN-X1'),         // 9：序列号已是 XG-1 的 → 报错
      R('除颤类', '', '除颤仪', '', '')                   // 10：编码空 → 报错，提示填「/」
    ]);
    assert.deepEqual([out.created, out.updated, out.errors.map(x => x.row)], [3, 2, [7, 8, 9, 10]], JSON.stringify(out));
    const msg = row => out.errors.find(x => x.row === row).message;
    assert.ok(msg(7).includes('与第 6 行的设备编码「XG-2」重复') && msg(8).includes('与第 6 行的序列号「xs-002」重复') && msg(9).includes('XG-1 除颤仪') && msg(10).includes('「/」'), JSON.stringify(out.errors));
    assert.equal(count('/', '简易呼吸器'), 3);
    assert.ok(!sql.prepare("SELECT 1 FROM devices WHERE code IN ('XG-3', 'XG-4')").get(), '报错的行没有写入');
    // 同一张表（去掉报错的行）再导一遍：一台都不新增
    const fixed = [H, resp(), resp(), R('呼吸类', '/', '简易呼吸器', '抢救室', ''), R('吸引类', '/', '吸引器', '', 'XS-001'), R('吸引类', 'XG-2', '吸引器', '', 'XS-002')];
    out = await up(fixed);
    assert.deepEqual([out.created, out.updated, out.errors.length], [0, 5, 0], '重复导入不重复新增：' + JSON.stringify(out));
    // 表里比台账多一台一模一样的 → 只新增那一台
    out = await up([...fixed, resp()]);
    assert.deepEqual([out.created, out.updated], [1, 5], JSON.stringify(out));
    assert.equal(count('/', '简易呼吸器'), 4);
    // 有编码的一行，序列号是某台「/」设备的 → 就是那台，把编码补上
    out = await up([H, R('吸引类', 'XG-5', '吸引器', '', 'XS-001')]);
    assert.deepEqual([out.created, out.updated], [0, 1], JSON.stringify(out));
    assert.equal(sql.prepare("SELECT code FROM devices WHERE serial = 'XS-001'").get().code, 'XG-5', '按序列号认出、补上编码');
    // 「/」行带了新序列号：对应同名同位置、还没录序列号的那台；再导一遍按序列号认
    out = await up([H, R('吸引类', '/', '吸痰器', '', 'XT-9')]);
    assert.deepEqual([out.created, out.updated], [0, 1], JSON.stringify(out));
    assert.equal(sql.prepare('SELECT serial FROM devices WHERE id = ?').get(+a3.id).serial, 'XT-9');
    out = await up([H, R('吸引类', '/', '吸痰器', '', 'xt-9')]);
    assert.deepEqual([out.created, out.updated], [0, 1], JSON.stringify(out));
    // 同名同位置、但序列号是另一个的 → 是另一台设备，新增（不能把 XT-9 那台改成 XT-10）
    out = await up([H, R('吸引类', '/', '吸痰器', '', 'XT-10')]);
    assert.deepEqual([out.created, out.updated], [1, 0], JSON.stringify(out));
    assert.equal(sql.prepare('SELECT serial FROM devices WHERE id = ?').get(+a3.id).serial, 'xt-9', '原来那台的序列号没被改');
    sql.prepare("DELETE FROM devices WHERE serial = 'XT-10'").run();
    // 同一台设备在表里出现两次（一行没写序列号对上了它，另一行按序列号又对上它）→ 后一行报错
    out = await up([H, R('吸引类', '/', '吸痰器', '', ''), R('吸引类', '/', '吸痰器', '', 'XT-9')]);
    assert.deepEqual([out.updated, out.errors.map(x => x.row)], [1, [3]], JSON.stringify(out));
    assert.ok(out.errors[0].message.includes('第 2 行'), JSON.stringify(out.errors));

    // 历史 JSON 导入：同样的规则
    const L = { depts: [{ id: 'd', name: '斜杠科' }], devices: [
      { id: 'x1', deptId: 'd', code: '/', name: '简易呼吸器', catName: '呼吸类', location: '抢救室' },
      { id: 'x2', deptId: 'd', name: '老系统没编码的', catName: '呼吸类' },
      { id: 'x3', deptId: 'd', code: 'XG-1', name: '除颤仪', catName: '除颤类', serial: 'XS-002' }] };
    let res = okj(await api('POST', '/api/admin/import/legacy', { token: A, body: L }));
    assert.equal(res.imported.devices, 1, '只新增没编码的那台：' + JSON.stringify(res.imported));
    assert.equal(count('/', '简易呼吸器'), 4, '「/」设备对应上已有的');
    assert.equal(count('/', '老系统没编码的'), 1);
    assert.ok(res.warnings.some(w => w.where === '设备 XG-1' && w.message.includes('XS-002') && w.message.includes('这一项没有导入')), JSON.stringify(res.warnings));
    assert.equal(sql.prepare("SELECT serial FROM devices WHERE code = 'XG-1'").get().serial, 'sn-X1', '重复的序列号没导入');
    res = okj(await api('POST', '/api/admin/import/legacy', { token: A, body: L }));
    assert.equal(res.imported.devices, 0, '再导一遍不重复新增');
    assert.equal(count('/', '老系统没编码的'), 1);

    // 模板说明、示例
    const tres = await api('GET', '/api/admin/devices/import-template', { token: A, raw: true });
    const twb = new ExcelJS.Workbook(); await twb.xlsx.load(Buffer.from(await tres.arrayBuffer()));
    const demo = [];
    twb.worksheets[1].eachRow(r => demo.push(r.values.slice(1).join('|')));
    assert.ok(demo.some(t => t.includes('|/|简易呼吸器')) && demo.some(t => t.includes('没有编码的填「/」')) && demo.some(t => t.includes('没有序列号的填「/」')), demo.join('\n'));
    assert.equal(twb.worksheets[0].rowCount, 1, '第 1 张表只有表头');
  }
  ok('「/」= 没有编码 / 序列号，可以重复（「无」「、」「－」等同）；其他编码、序列号判重（序列号不分大小写），重了说清楚被哪台占用；同一文件内重复报错；「/」设备按序列号或科室+品类+名称+型号+位置对应，重复导入不重复新增、能补编码；历史导入同规则；排序、体检');

  step = '月度状态批量接口：与逐科室计算（手机端原来的算法）逐项一致';
  {
    /* 手机端 monthState 的算法原样搬过来：逐科室取周签、记录、月签再算 */
    const W = require('../src/services/workday-core');
    const h5State = async (tok, dept, month) => {
      const deptId = dept.id, start = dept.startDate || null;
      // 巡检日规则：科室的 work（/api/depts）+ 全院工作日历（/api/work-calendar），同手机端
      const cal = {}; okj(await api('GET', '/api/work-calendar', { token: tok })).forEach(c => { cal[c.date] = { kind: c.kind, name: c.name }; });
      const due = W.dueFn({ ...(dept.work || {}), cal });
      const allW = P.wksOfMonth(month), sp = P.monthSpan(month);
      const cs = start && start <= sp.to ? start : null;
      let wks = start ? allW.filter(w => P.addDay(w, 6) >= start) : allW; if (!wks.length) wks = allW;   // 起算日以前的周不要求
      const firstW = wks[0];
      wks = wks.filter(w => P.wkDays(w).some(due));   // 整周休息的周不要求
      const signs = okj(await api('GET', `/api/weeksigns?deptId=${deptId}`, { token: tok })).filter(x => wks.includes(x.week));
      const miss = wks.filter(w => !signs.find(x => x.week === w));
      const esp = { from: wks[0] || firstW, to: sp.to };
      const recs = okj(await api('GET', `/api/records?from=${esp.from}&to=${esp.to}&deptId=${deptId}`, { token: tok }));
      let checked = 0, ng = 0, dsign = 0, rsign = 0;
      recs.forEach(r => { const v = Object.values(r.checks || {}); checked += v.length; ng += v.filter(x => x === 'ng').length;
        if (r.sign && (!cs || r.date >= cs)) { if (due(r.date)) dsign++; else rsign++; } });
      const t = today, last = esp.to < t ? esp.to : t, from = cs && cs > esp.from ? cs : esp.from;
      const ms = okj(await api('GET', `/api/monthsigns?deptId=${deptId}&year=${month.slice(0, 4)}`, { token: tok })).find(x => x.month === month) || null;
      return { deptId: String(deptId), month, weeks: wks, allWeeks: allW, start, signedWeeks: signs.length, miss,
        missDue: miss.filter(w => P.addDay(w, 6) <= t), openWeeks: wks.filter(w => P.addDay(w, 6) > t),
        checked, ng, dsign, rsign, dueDays: P.countDue(from, last, due),
        span: esp, ms, started: month <= P.moOf(t), ended: sp.to < t, ready: wks.length > 0 && miss.length === 0, locked: !!ms };
    };
    const months = []; for (let m = P.moOf(today), i = 0; i < 6; i++, m = P.prevMonth(m)) months.push(m);
    const all = okj(await api('GET', `/api/stats/month-states?months=${months.join(',')}`, { token: Q }));
    const depts = okj(await api('GET', '/api/depts', { token: Q })).filter(d => d.status === 'on');
    assert.equal(all.length, depts.length * months.length, '每个启用中的科室 × 每个月各一条');
    let n = 0, busy = 0;
    for (const d of depts) for (const m of months) {
      const got = all.find(x => x.deptId === d.id && x.month === m);
      assert.deepEqual(got, await h5State(Q, d, m), `${d.name} ${m}`);
      n++; if (got.checked || got.signedWeeks || got.locked) busy++;
    }
    assert.ok(busy >= 3, '用来比对的数据里要有巡检、周签、月签：' + busy);
    // 范围：护士长只看到本科室；巡检员只看到负责的科室
    const mine = okj(await api('GET', `/api/stats/month-states?months=${months[1]}`, { token: N }));
    assert.deepEqual(mine.map(x => x.deptId), [String(dept.id)], '护士长只返回本科室');
    assert.deepEqual(mine[0], await h5State(N, depts.find(x => x.id === String(dept.id)), months[1]), '护士长看到的和逐科室算的一样');
    /* 科室换成「工作日」+ 工作日历（一整周放假、一个调休上班的周六）+ 护士长单天安排后再比一遍：
       休息日不算应巡天数、整周放假的周不要求周签，批量接口和手机端算法仍要逐项一致 */
    {
      const before = new Map(all.map(x => [`${x.deptId}|${x.month}`, x]));
      okj(await api('PUT', `/api/admin/depts/${dept.id}/schedule`, { token: Q, body: { mode: 'workday', from: `${months[5]}-01` } }));
      const hw = P.wkOf(`${months[2]}-15`);
      okj(await api('PUT', '/api/admin/work-calendar', { token: Q, body: { from: hw, to: P.addDay(hw, 4), kind: 'rest', name: '回归放假' } }));
      const sat = P.addDay(P.wkOf(P.addDay(today, 14)), 5);
      okj(await api('PUT', '/api/admin/work-calendar', { token: Q, body: { from: sat, to: sat, kind: 'work', name: '回归调休' } }));
      const mk = await api('PUT', '/api/admin/day-marks', { token: N, body: { deptId: dept.id, date: today, kind: 'rest', note: '回归' } });
      assert.ok([200, 409].includes(mk.status), '今天所在周已周签时 409，否则成功：' + mk.status);
      const all2 = okj(await api('GET', `/api/stats/month-states?months=${months.join(',')}`, { token: Q }));
      const depts2 = okj(await api('GET', '/api/depts', { token: Q })).filter(d => d.status === 'on');
      for (const d of depts2) for (const m of months)
        assert.deepEqual(all2.find(x => x.deptId === d.id && x.month === m), await h5State(Q, d, m), `休息日 ${d.name} ${m}`);
      const mine2 = m => all2.find(x => x.deptId === String(dept.id) && x.month === m);
      assert.ok(months.some(m => mine2(m).dueDays < before.get(`${dept.id}|${m}`).dueDays), '换成工作日后应巡天数变少');
      if (before.get(`${dept.id}|${months[2]}`).weeks.includes(hw)) assert.ok(!mine2(months[2]).weeks.includes(hw), '整周放假的周不要求周签');
      for (const d of depts2.filter(x => x.id !== String(dept.id)))
        for (const m of months) assert.equal(all2.find(x => x.deptId === d.id && x.month === m).dueDays, before.get(`${d.id}|${m}`).dueDays, `每天的科室不受工作日历影响：${d.name} ${m}`);
    }
    errj(await api('GET', '/api/stats/month-states?months=2026-13', { token: Q }), 400, 'BAD_INPUT', '非法月份');
    const m13 = []; for (let m = P.moOf(today), i = 0; i < 13; i++, m = P.prevMonth(m)) m13.push(m);
    errj(await api('GET', `/api/stats/month-states?months=${m13.join(',')}`, { token: Q }), 400, 'BAD_INPUT', '一次最多 12 个月');
    assert.equal(okj(await api('GET', `/api/stats/month-states?months=${m13.slice(1).join(',')}`, { token: Q })).length, depts.length * 12, '12 个月可以');
    // 记录列表只取最近 N 条、只要启用中的科室（手机端「记录」页）
    const from = P.addDay(today, -120);
    const full = okj(await api('GET', `/api/records?from=${from}&to=${today}`, { token: Q }));
    const on = new Set(depts.map(d => d.id));
    const want = full.filter(r => on.has(r.deptId)).sort((a, b) => b.date.localeCompare(a.date) || a.deptId - b.deptId).slice(0, 7);
    const lim = okj(await api('GET', `/api/records?from=${from}&to=${today}&limit=7&active=1`, { token: Q }));
    assert.deepEqual(lim.map(r => r.deptId + '|' + r.date), want.map(r => r.deptId + '|' + r.date), '最近 7 条、新的在前');
    assert.ok(full.length > 7, '比对的记录要多于 7 条');
    ok(`${depts.length} 个科室 × ${months.length} 个月（${busy} 项有巡检 / 签字）：批量接口与逐科室计算逐项一致（含换成工作日、节假日、单天安排后）；范围按角色收窄；记录可只取最近 N 条`);
  }

  step = '资产盘点：另一台电脑误选「使用本机数据」整份覆盖 → 服务器命令还原';
  {
    const amsPush = (dev, kv) => api('POST', '/api/ams/push', { token: A, body: { deviceId: dev, changes: kv } });
    const snapA = async () => okj(await api('GET', '/api/ams/snapshot', { token: A }));
    const verOf = async k => ((await snapA()).keys[k] || {}).version || 0;
    const arrN = n => JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: 'as' + i, code: 'ZC-' + i })));
    const good = { 'ams:assets': arrN(220), 'ams:sites': arrN(18), 'ams:movements': arrN(340) };
    okj(await amsPush('pc-main', Object.entries(good).map(([key, value]) => ({ key, value, baseVersion: 0 }))));
    await new Promise(r => setTimeout(r, 3200)); // 隔开，算两次改动
    // 另一台电脑：本机是很久以前的数据，选了「使用本机数据」——每份都按云端版本号推上来，覆盖
    const old = { 'ams:assets': arrN(12), 'ams:sites': arrN(3), 'ams:movements': arrN(5), 'ams:inventories': arrN(1) };
    const ups = [];
    for (const [key, value] of Object.entries(old)) ups.push({ key, value, baseVersion: await verOf(key) });
    okj(await amsPush('pc-old', ups));
    assert.equal(JSON.parse((await snapA()).keys['ams:assets'].value).length, 12, '云端被覆盖成 12 台（复现）');
    const run = a => require('child_process').spawnSync('node', ['src/scripts/ams-restore.js', ...a], { cwd: ROOT, env: ENV, encoding: 'utf8' });
    const list = run([]);
    assert.equal(list.status, 0, list.stderr);
    assert.ok(/\[1\][^\n]*电脑 pc-old/.test(list.stdout) && list.stdout.includes('电脑台账 220 → 12') && list.stdout.includes('最像误操作的就是这次'), list.stdout);
    assert.equal(run(['--suggest']).stdout.trim(), '1');
    const show = run(['--show', '1']);
    assert.ok(/电脑台账\s+现在\s+12 条\s+→\s+还原后\s+220 条/.test(show.stdout) && /部门\S*\s+现在\s+3 条\s+→\s+还原后\s+18 条/.test(show.stdout), show.stdout);
    assert.equal(JSON.parse((await snapA()).keys['ams:assets'].value).length, 12, '--show 只读');
    assert.equal(run(['--to', '1']).status, 2, '不加 --yes 不还原');
    assert.equal(run(['--show', '99']).status, 2, '编号不对 → 报错');
    const seq0 = (await snapA()).seq;
    const res = run(['--to', '1', '--yes']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(res.stdout.includes('✓ 已还原 4 份数据'), res.stdout);
    const s1 = await snapA();
    for (const [k, v] of Object.entries(good)) assert.equal(s1.keys[k].value, v, `${k} 与覆盖前一字不差`);
    assert.ok(!('ams:inventories' in s1.keys), '覆盖时带进来的盘点任务删掉');
    const ch = okj(await api('GET', `/api/ams/changes?since=${seq0}`, { token: A }));
    assert.ok(ch.keys['ams:assets'] && ch.keys['ams:inventories'] && ch.keys['ams:inventories'].value === null, '各电脑增量拉取能拉到还原后的数据');
    // 撤销还原：最上面那条就是还原操作
    const list2 = run([]);
    assert.ok(/\[1\][^\n]*服务器上的还原操作/.test(list2.stdout), list2.stdout);
    assert.equal(run(['--to', '1', '--yes']).status, 0);
    assert.equal(JSON.parse((await snapA()).keys['ams:assets'].value).length, 12, '撤销还原 = 回到 12 台');
    assert.equal(run(['--to', '1', '--yes']).status, 0, '再撤销一次 = 又回到 220 台');
    assert.equal(JSON.parse((await snapA()).keys['ams:assets'].value).length, 220);
    assert.ok(sql.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'ams_restore'").get().c >= 3, '记审计');
    // 覆盖之后又有人录了一台：选「保留之后的改动」→ 覆盖前的找回来，新录的那台也在
    await new Promise(r => setTimeout(r, 3200));
    const ups2 = [];
    for (const [key, value] of Object.entries(old)) ups2.push({ key, value, baseVersion: await verOf(key) });
    okj(await amsPush('pc-old', ups2));
    await new Promise(r => setTimeout(r, 3200));
    const later = JSON.stringify([...JSON.parse(old['ams:assets']), { id: 'new1', code: 'ZC-NEW' }]);
    okj(await amsPush('pc-main', [{ key: 'ams:assets', value: later, baseVersion: await verOf('ams:assets') }]));
    const sug2 = run(['--suggest']).stdout.trim();
    assert.equal(sug2, '2', '最新一次是之后的正常录入（条数增加），标出来的是它前面那次覆盖');
    assert.equal(run(['--count-later', sug2]).stdout.trim(), '1');
    const showK = run(['--show', sug2, '--keep-later']);
    assert.ok(showK.stdout.includes('保留这次之后的 1 次改动') && /电脑台账\s+现在\s+13 条\s+→\s+还原后\s+221 条/.test(showK.stdout)
      && showK.stdout.includes('保留之后新加的 1 条'), showK.stdout);
    const showP = run(['--show', sug2]);
    assert.ok(/还原后\s+220 条/.test(showP.stdout) && showP.stdout.includes('会一起撤销'), '不保留：220 台，之后那台撤销');
    assert.equal(run(['--to', sug2, '--yes', '--keep-later']).status, 0);
    const fin = JSON.parse((await snapA()).keys['ams:assets'].value);
    assert.ok(fin.length === 221 && fin.some(a => a.id === 'new1'), '还原后 221 台，含覆盖之后新录的那台');
    assert.equal((await snapA()).keys['ams:sites'].value, good['ams:sites'], '之后没人动过的份：直接退回覆盖前');
  }
  ok('资产盘点误覆盖：还原命令列出改动、标出那次、先看前后条数、只读不加 --yes 不动；还原后与覆盖前一字不差、各端能增量拉到；还原可撤销；记审计；可选保留覆盖之后的改动');

  /* 必须是最后一步：会清空数据 */
  step = '清空数据（只保留 admin）';
  {
    const reset = args => require('child_process').spawnSync('node', ['src/scripts/reset-data.js', ...args], { cwd: ROOT, env: ENV, encoding: 'utf8' });
    const T = ['depts', 'devices', 'members', 'users', 'user_depts', 'records', 'record_items', 'week_signs', 'month_signs', 'files', 'audit_log', 'auth_throttle'];
    const counts = () => Object.fromEntries(T.map(t => [t, sql.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c]));
    const sigDir = path.join(DATA_DIR, 'files', 'signatures');
    const sigFiles = () => { let n = 0; const walk = d => { if (!fs.existsSync(d)) return; for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name)) : n++; }; walk(sigDir); return n; };
    // 资产盘点的数据、附件不该被动
    sql.prepare("INSERT OR REPLACE INTO ams_kv (key, value, version, seq, updated_at) VALUES ('ams:assets', '[\"资产A\"]', 1, 999, 'x')").run();
    fs.mkdirSync(path.join(DATA_DIR, 'files', 'ams'), { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'files', 'ams', 'keep.bin'), 'ams');
    const migs = sql.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get().c;
    const before = counts();
    const nSig = sigFiles();
    assert.ok(before.depts > 3 && before.records > 10 && before.users > 5 && nSig > 5, '清空前应有一批数据：' + JSON.stringify(before) + ' 签名图 ' + nSig);
    const maxDept = sql.prepare('SELECT MAX(id) AS m FROM depts').get().m;
    // ① 不带 --yes：只列出，不改任何数据
    let r = reset([]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.includes('将清空以下数据') && r.stdout.includes(`科室`) && r.stdout.includes('没有改动任何数据'), r.stdout);
    assert.deepEqual(counts(), before, '只列出时不能改数据');
    // ② admin 被停用 / 不存在时拒绝（清空后就谁都进不来了）
    sql.prepare("UPDATE users SET status = 'off' WHERE username = 'admin'").run();
    r = reset(['--yes']);
    assert.equal(r.status, 2, r.stdout);
    assert.ok(r.stdout.includes('被停用') && r.stdout.includes('没有改动任何数据'), r.stdout);
    assert.deepEqual(counts(), before, 'admin 停用时不能清空');
    sql.prepare("UPDATE users SET status = 'on' WHERE username = 'admin'").run();
    sql.prepare("UPDATE users SET username = 'admin-x' WHERE username = 'admin'").run();
    r = reset(['--yes']);
    assert.equal(r.status, 2);
    assert.ok(r.stdout.includes('找不到原始管理员账号 admin'), r.stdout);
    sql.prepare("UPDATE users SET username = 'admin' WHERE username = 'admin-x'").run();
    // ③ 清空
    r = reset(['--yes']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.includes('清空完成') && r.stdout.includes(`签名图文件删除 ${nSig} 个`), r.stdout);
    const after = counts();
    assert.deepEqual(after, { depts: 0, devices: 0, members: 0, users: 1, user_depts: 0, records: 0, record_items: 0,
      week_signs: 0, month_signs: 0, files: 0, audit_log: 1, auth_throttle: 0 }, JSON.stringify(after));
    assert.equal(sql.prepare('SELECT username FROM users').get().username, 'admin');
    const log = sql.prepare('SELECT action, detail FROM audit_log').get();
    assert.ok(log.action === 'data_reset' && log.detail.includes(`科室=${before.depts}`), JSON.stringify(log));
    assert.equal(sigFiles(), 0, '签名图文件已删除');
    assert.equal(sql.prepare("SELECT value FROM ams_kv WHERE key = 'ams:assets'").get().value, '["资产A"]', '资产盘点数据不动');
    assert.ok(fs.existsSync(path.join(DATA_DIR, 'files', 'ams', 'keep.bin')), '资产盘点附件不动');
    assert.equal(sql.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get().c, migs, '数据库结构记录不动');
    // admin：原来的登录照常可用，密码没变
    assert.deepEqual(okj(await api('GET', '/api/admin/depts', { token: A })), [], 'admin 原来的登录照常可用，看到的是空的');
    okj(await loginAs('admin', 'Reset@2026', 'adm-after-reset'), 'admin 密码没变');
    // 其他账号的登录已失效
    errj(await api('GET', '/api/depts', { token: Q }), 401, 'UNAUTHORIZED', '被清掉的设备科账号');
    errj(await api('POST', '/api/auth/login', { body: { username: 'sbk', password: 'Pass@123' } }), 401, 'UNAUTHORIZED', '被清掉的账号不能再登录');
    // 新建的编号接着往后排，不和清空前重复（手机上残留的旧草稿对不上新科室）
    const nd = okj(await api('POST', '/api/admin/depts', { token: A, body: { name: '清空后新建的科室' } }));
    assert.ok(+nd.id > maxDept, `新科室编号 ${nd.id} 应大于清空前的最大编号 ${maxDept}`);
    // 再跑一次：没东西可清也照样成功
    r = reset(['--yes']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  ok('清空数据：只列出时不改数据；admin 停用 / 不存在时拒绝；清空后只剩 admin（原登录和密码照常），签名图文件删除，资产盘点不动；新编号不与旧的重复');
  sql.close();

  console.log('\nREGRESS PASS');
}

main()
  .catch(e => { console.error(`\n✗ 失败于「${step}」\n`, e); process.exitCode = 1; })
  .finally(() => { if (server) server.kill(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });
