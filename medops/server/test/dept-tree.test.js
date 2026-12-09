'use strict';
/* 科室树（上级科室 / 下属科室）：
   - 任何科室可以选另一个科室当上级；不能成环；有下属的科室不能删
   - 护士长绑了上级科室 = 自动管全部下属（新建的下属也立刻包含）；巡检员不继承
   - 下属科室各自日签、互不锁定；上级科室的护士长能给每个下属分别周签
   - 批量调拨；合并月报（含下属）；新建科室从建好后的第一个周一起算
   起一个真实的后端进程测。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const ExcelJS = require('exceljs');
const P = require('../src/services/period.service');

const ROOT = path.join(__dirname, '..');
const PORT = 3297;
const BASE = `http://127.0.0.1:${PORT}`;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
let server, admin, nurse, nurse2, inspMz, inspMen, inspJi, today;
let mz, men, ji, other, devMz, devMen1, devMen2, devJi, devOther;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtree-'));
const ENV = { ...process.env, DATA_DIR: dir, JWT_SECRET: 'dtree-test', PORT: String(PORT),
  RL_GLOBAL: '100000', RL_LOGIN: '100000', RL_IP: '0', RL_EXPORT: '100000', LOG_LEVEL: 'silent' };

async function api(method, url, { token, body } = {}) {
  const h = { 'x-device-id': 'dtree-dev' };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(BASE + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null; try { json = JSON.parse(buf.toString()); } catch { /* 文件 */ }
  return { status: res.status, json, buf };
}
const ok = (r, msg) => { assert.ok(r.status === 200, `${msg || ''} 期望 200，实际 ${r.status} ${JSON.stringify(r.json)}`); return r.json; };
const no = (r, code, msg) => assert.equal(r.status, code, `${msg || ''} 期望 ${code}，实际 ${r.status} ${JSON.stringify(r.json)}`);
const login = async (u, p = 'pass123') => ok(await api('POST', '/api/auth/login', { body: { username: u, password: p } })).accessToken;
const mkDept = async (name, parentId) => ok(await api('POST', '/api/admin/depts', { token: admin, body: { name, parentId } }));
const mkDev = async (deptId, code) => ok(await api('POST', '/api/admin/devices', { token: admin, body: { deptId, catName: '除颤仪', code, name: '设备' + code } })).id;
const mkUser = async (username, role, deptIds) => ok(await api('POST', '/api/admin/users', { token: admin, body: { username, password: 'pass123', displayName: username, role, deptIds } }));

test.before(async () => {
  execFileSync('node', ['src/scripts/create-admin.js', 'admin', 'admin123'], { cwd: ROOT, env: ENV });
  server = spawn('node', ['src/index.js'], { cwd: ROOT, stdio: 'ignore', env: ENV });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  admin = await login('admin', 'admin123');
  today = ok(await api('GET', '/api/time', { token: admin })).date;
  mz = (await mkDept('麻醉科')).id;
  other = (await mkDept('急诊科')).id;
  devMz = await mkDev(mz, 'MZ-1');
  devMen1 = await mkDev(mz, 'MZ-MZ-1');   // 先都在麻醉科，后面批量调拨到门诊
  devMen2 = await mkDev(mz, 'MZ-MZ-2');
  devOther = await mkDev(other, 'JZ-1');
  ok(await api('POST', '/api/admin/members', { token: admin, body: { deptId: mz, name: '麻醉护士长' } }));
  await mkUser('mz_hsz', 'dept', [mz]);
  nurse = await login('mz_hsz');
});
test.after(() => { if (server) server.kill(); });

test('建下属科室：上级必须存在、不能成环；列表带 parentId', async () => {
  men = (await mkDept('麻醉科（门诊）', mz)).id;
  ji = (await mkDept('麻醉科（急救）', mz)).id;
  const list = ok(await api('GET', '/api/admin/depts', { token: admin }));
  assert.equal(list.find(d => d.id === men).parentId, mz);
  assert.equal(list.find(d => d.id === mz).parentId, '');
  no(await api('POST', '/api/admin/depts', { token: admin, body: { name: 'x', parentId: 999999 } }), 400, '上级不存在');
  no(await api('PATCH', `/api/admin/depts/${mz}`, { token: admin, body: { parentId: men } }), 400, '把下属设成自己的上级');
  no(await api('PATCH', `/api/admin/depts/${mz}`, { token: admin, body: { parentId: mz } }), 400, '上级设成自己');
  // 三层也行，再改回来
  const deep = (await mkDept('门诊三楼', men)).id;
  no(await api('PATCH', `/api/admin/depts/${mz}`, { token: admin, body: { parentId: deep } }), 400, '隔代成环');
  ok(await api('DELETE', `/api/admin/depts/${deep}`, { token: admin }));
  // 改名、清空上级
  ok(await api('PATCH', `/api/admin/depts/${ji}`, { token: admin, body: { parentId: '' } }));
  assert.equal(ok(await api('GET', `/api/depts/${ji}`, { token: admin })).parentId, '');
  ok(await api('PATCH', `/api/admin/depts/${ji}`, { token: admin, body: { parentId: mz } }));
  const log = ok(await api('GET', '/api/admin/oplog?size=0&module=%E7%A7%91%E5%AE%A4', { token: admin }));
  assert.ok(log.items.some(x => x.changes.some(c => c.f === '上级科室' && c.to === '麻醉科')), '操作日志记下上级科室的改动');
});

test('有下属的科室不能删', async () => {
  const r = await api('DELETE', `/api/admin/depts/${mz}`, { token: admin });
  no(r, 409); assert.match(r.json.error.message, /下属科室/);
});

test('护士长绑上级科室：自动管全部下属；新建的下属立刻包含；巡检员不继承', async () => {
  const mine = ok(await api('GET', '/api/depts', { token: nurse })).map(d => d.id).sort();
  assert.deepEqual(mine, [mz, men, ji].sort());
  const me = ok(await api('GET', '/api/auth/me', { token: nurse }));
  assert.deepEqual([...me.deptIds].sort(), [mz, men, ji].sort(), '手机端拿到的科室包含下属');
  assert.equal(me.deptId, mz);
  no(await api('GET', `/api/admin/devices?deptId=${other}`, { token: nurse }), 403, '别的科室照样不行');
  // 新建下属：不用改账号、不用重新登录
  const tmp = (await mkDept('麻醉科（临时）', mz)).id;
  assert.ok(ok(await api('GET', '/api/depts', { token: nurse })).some(d => d.id === tmp));
  ok(await api('DELETE', `/api/admin/depts/${tmp}`, { token: admin }));
  // 巡检员绑麻醉科：只有麻醉科本身
  await mkUser('mz_xj', 'inspector', [mz]);
  inspMz = await login('mz_xj');
  assert.deepEqual(ok(await api('GET', '/api/depts', { token: inspMz })).map(d => d.id), [mz]);
  no(await api('GET', `/api/devices?deptId=${men}`, { token: inspMz }), 403);
  // 账号列表里只显示绑定的科室（不展开），改账号时不会把下属写进去
  const u = ok(await api('GET', '/api/admin/users', { token: admin })).find(x => x.username === 'mz_hsz');
  assert.deepEqual(u.deptIds, [mz]);
});

test('护士长可以绑多个不相关的科室', async () => {
  await mkUser('two_hsz', 'dept', [men, other]);
  nurse2 = await login('two_hsz');
  assert.deepEqual(ok(await api('GET', '/api/depts', { token: nurse2 })).map(d => d.id).sort(), [men, other].sort());
  no(await api('POST', '/api/admin/users', { token: admin, body: { username: 'zero', password: 'pass123', displayName: 'z', role: 'dept', deptIds: [] } }), 400, '护士长没有科室');
});

test('批量调拨：设备搬到门诊；越权 403；每台记一条调拨日志', async () => {
  const r = ok(await api('POST', '/api/admin/devices/batch', { token: admin, body: { ids: [devMen1, devMen2], action: 'transfer', deptId: men } }));
  assert.equal(r.updated.length, 2);
  const menDevs = ok(await api('GET', `/api/admin/devices?deptId=${men}`, { token: admin })).map(d => d.code).sort();
  assert.deepEqual(menDevs, ['MZ-MZ-1', 'MZ-MZ-2']);
  devJi = await mkDev(ji, 'MZ-JJ-1');
  // 护士长 two_hsz 管门诊和急诊科，不管急救：不能调到急救，也不能动急救的设备
  no(await api('POST', '/api/admin/devices/batch', { token: nurse2, body: { ids: [devMen1], action: 'transfer', deptId: ji } }), 403);
  no(await api('POST', '/api/admin/devices/batch', { token: nurse2, body: { ids: [devJi], action: 'transfer', deptId: men } }), 403);
  no(await api('POST', '/api/admin/devices/batch', { token: admin, body: { ids: [devJi], action: 'transfer', deptId: 999999 } }), 400);
  const log = ok(await api('GET', '/api/admin/oplog?size=0&q=MZ-MZ-1', { token: admin }));
  assert.ok(log.items.some(x => x.op === '调拨' && /麻醉科 → 麻醉科（门诊）/.test(x.summary)), JSON.stringify(log.items.map(x => x.summary)));
});

test('下属科室同一天各自日签、互不锁定；上级护士长分别周签', async () => {
  await mkUser('men_xj', 'inspector', [men]);
  await mkUser('ji_xj', 'inspector', [ji]);
  inspMen = await login('men_xj');
  inspJi = await login('ji_xj');
  // 找一个已经过完的整周（下属科室是今天建的，周签需要 7 天都日签，补录过去的日子）
  const week = P.addDay(P.wkOf(today), -7);
  for (const d of P.wkDays(week)) {
    ok(await api('PUT', `/api/records/${men}/${d}`, { token: inspMen, body: { checks: { [devMen1]: 'ok', [devMen2]: 'ok' } } }), d);
    ok(await api('POST', `/api/records/${men}/${d}/sign`, { token: inspMen, body: { opinion: '门诊正常', dataUrl: PNG } }), d);
    // 门诊先签了，急救同一天照样能录、能签
    ok(await api('PUT', `/api/records/${ji}/${d}`, { token: inspJi, body: { checks: { [devJi]: 'ng' }, notes: { [devJi]: '电池低' } } }), d);
    ok(await api('POST', `/api/records/${ji}/${d}/sign`, { token: inspJi, body: { opinion: '急救有异常', dataUrl: PNG } }), d);
  }
  no(await api('PUT', `/api/records/${ji}/${week}`, { token: inspMen, body: { checks: {} } }), 403, '门诊的巡检员不能录急救');
  // 护士长（只绑了麻醉科）给两个下属分别周签；签字人名单按科室
  for (const d of [men, ji]) {
    const m = ok(await api('POST', '/api/admin/members', { token: nurse, body: { deptId: d, name: '麻醉护士长' } }));
    ok(await api('POST', `/api/weeksigns/${d}/${week}/sign`, { token: nurse, body: { memberId: m.id, opinion: '本周正常', dataUrl: PNG } }), `周签 ${d}`);
  }
  const ws = ok(await api('GET', `/api/weeksigns?from=${week}&to=${week}`, { token: nurse }));
  assert.deepEqual(ws.map(x => x.deptId).sort(), [men, ji].sort());
  no(await api('POST', `/api/weeksigns/${other}/${week}/sign`, { token: nurse, body: { memberId: 1, opinion: '', dataUrl: PNG } }), 403, '别的科室不能周签');
});

test('统计带 parentId；合并月报含下属、汇总合计正确；护士长只含自己范围', async () => {
  const month = P.moOf(P.addDay(P.wkOf(today), -7));
  const comp = ok(await api('GET', `/api/stats/completion?month=${month}`, { token: admin }));
  assert.equal(comp.find(c => c.deptId === men).parentId, mz);
  assert.equal(comp.find(c => c.deptId === mz).parentId, '');
  const r = await api('GET', `/api/export/monthly-tree.xlsx?deptId=${mz}&month=${month}`, { token: nurse });
  assert.equal(r.status, 200, r.buf.toString().slice(0, 200));
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.buf);
  const names = wb.worksheets.map(w => w.name);
  assert.equal(names[0], '汇总');
  for (const n of ['麻醉科·巡检记录', '麻醉科（门诊）·巡检记录', '麻醉科（急救）·异常清单', '麻醉科（急救）·签字']) assert.ok(names.includes(n), names.join(' | '));
  const rows = []; wb.worksheets[0].eachRow(row => rows.push(row.values.slice(1)));
  const total = rows.find(x => String(x[0]).startsWith('合计'));
  const sub = rows.filter(x => /麻醉科/.test(String(x[0])) && !String(x[0]).startsWith('合计') && !String(x[0]).includes('合并'));
  assert.equal(sub.length, 3, JSON.stringify(rows));
  assert.equal(total[3], sub.reduce((a, x) => a + (+x[3] || 0), 0), '台次合计 = 各科室之和');
  // 统计按自然月：那一周落在这个月里的天数，急救每天 1 台异常
  const inMonth = P.wkDays(P.addDay(P.wkOf(today), -7)).filter(d => d.startsWith(month)).length;
  assert.equal(total[4], inMonth, '异常合计 = 急救在这个月里的天数');
  assert.ok(String(sub.find(x => String(x[0]).includes('门诊'))[0]).startsWith('　'), '下属科室缩进');
  // 急诊科不在麻醉科的树里，护士长也不能拿它当根
  no(await api('GET', `/api/export/monthly-tree.xlsx?deptId=${other}&month=${month}`, { token: nurse }), 403);
  // two_hsz 只管门诊，导出麻醉科合并月报 → 403（根不在范围）
  no(await api('GET', `/api/export/monthly-tree.xlsx?deptId=${mz}&month=${month}`, { token: nurse2 }), 403);
});

test('新建科室从建好后的第一个周一起算', async () => {
  const d = await mkDept('新科室');
  const want = P.wkOf(today) === today ? today : P.addDay(P.wkOf(today), 7);
  assert.equal(ok(await api('GET', `/api/depts/${d.id}`, { token: admin })).startDate, want);
  const u = ok(await api('GET', '/api/stats/unsigned', { token: admin }));
  assert.ok(!u.days.some(x => x.deptId === d.id), '建好当周不提醒');
});
