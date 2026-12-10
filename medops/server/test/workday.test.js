'use strict';
/* 巡检日与休息日：周末 / 法定节假日不上班的科室，休息日不要求日签（可以照常录、签，不强制）。
   - 判定顺序：单独安排（休息 / 上班）→ 科室巡检日规则（每天 / 工作日，按生效日期）→ 工作日规则下看全院工作日历（节假日休、调休上班）
   - 周签只要求这一周的巡检日；整周休息的周不用周签；月签只要求有巡检日的周
   - 不能把已签的周 / 月改成缺签；巡检日规则、工作日历只有设备科能改，单天安排护士长也能改（只限本科室），巡检员不能改
   起一个真实的后端进程测。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync, spawnSync } = require('child_process');
const P = require('../src/services/period.service');
const W = require('../src/services/workday-core');

const ROOT = path.join(__dirname, '..');
const PORT = 3297;
const BASE = `http://127.0.0.1:${PORT}`;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workday-'));
const ENV = { ...process.env, DATA_DIR: dir, JWT_SECRET: 'workday-test', PORT: String(PORT),
  RL_GLOBAL: '100000', RL_LOGIN: '100000', RL_IP: '0', LOG_LEVEL: 'silent' };
let server, admin, nurse, insp, inspB, A, B, devA, devB, memA, today, cur, W0, W1, W2, W3;

async function api(method, url, { token, body } = {}) {
  const h = { 'x-device-id': 'workday-dev' };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(BASE + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  let json = null; try { json = await res.json(); } catch { /* 空 */ }
  return { status: res.status, json, res };
}
const ok = (r, msg) => { assert.ok(r.status === 200, `${msg || ''} 期望 200，实际 ${r.status} ${JSON.stringify(r.json)}`); return r.json; };
const login = async (u, p) => ok(await api('POST', '/api/auth/login', { body: { username: u, password: p } })).accessToken;
const signDay = async (date, dept = A, dev = devA, tok = insp) => {
  ok(await api('PUT', `/api/records/${dept}/${date}`, { token: tok, body: { checks: { [dev]: 'ok' } } }), date);
  ok(await api('POST', `/api/records/${dept}/${date}/sign`, { token: tok, body: { opinion: '正常', dataUrl: PNG } }), date);
};
const signWeek = (week, dept = A) => api('POST', `/api/weeksigns/${dept}/${week}/sign`, { token: nurse, body: { memberId: memA, opinion: '本周正常', dataUrl: PNG } });
const days = w => P.wkDays(w);
const weekdays = w => days(w).slice(0, 5);
const setSched = (mode, from, token = admin, dept = A) => api('PUT', `/api/admin/depts/${dept}/schedule`, { token, body: { mode, from } });
const setCal = (body, token = admin) => api('PUT', '/api/admin/work-calendar', { token, body });
const mark = (date, kind, token = nurse, dept = A, note = '') => api('PUT', '/api/admin/day-marks', { token, body: { deptId: dept, date, kind, note } });

test.before(async () => {
  execFileSync('node', ['src/scripts/create-admin.js', 'admin', 'admin123'], { cwd: ROOT, env: ENV });
  server = spawn('node', ['src/index.js'], { cwd: ROOT, stdio: 'ignore', env: ENV });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  admin = await login('admin', 'admin123');
  A = ok(await api('POST', '/api/admin/depts', { token: admin, body: { name: '麻醉科（门诊）' } })).id;
  B = ok(await api('POST', '/api/admin/depts', { token: admin, body: { name: '急诊科' } })).id;
  devA = ok(await api('POST', '/api/admin/devices', { token: admin, body: { deptId: A, catName: '监护仪', code: 'MZ-1', name: '监护仪' } })).id;
  devB = ok(await api('POST', '/api/admin/devices', { token: admin, body: { deptId: B, catName: '除颤仪', code: 'JZ-1', name: '除颤仪' } })).id;
  memA = ok(await api('POST', '/api/admin/members', { token: admin, body: { deptId: A, name: '王护士长', title: '护士长' } })).id;
  for (const [u, role, deptIds] of [['xj01', 'inspector', [A]], ['xj02', 'inspector', [B]], ['hsz01', 'dept', [A]]]) {
    ok(await api('POST', '/api/admin/users', { token: admin, body: { username: u, password: 'pass123', displayName: u, role, deptIds } }));
  }
  insp = await login('xj01', 'pass123');
  inspB = await login('xj02', 'pass123');
  nurse = await login('hsz01', 'pass123');
  today = ok(await api('GET', '/api/time', { token: admin })).date;
  cur = P.wkOf(today);
  [W0, W1, W2, W3] = [28, 21, 14, 7].map(n => P.addDay(cur, -n));
  // 很早以前补录过一天：两个科室的起算日都提前到那天（否则新建科室从下周一才算）
  await signDay(P.addDay(W0, -7));
  await signDay(P.addDay(W0, -7), B, devB, inspB);
});
test.after(() => { if (server) server.kill(); });

test('判定顺序：单独安排 → 巡检日规则 → 工作日历；每天的科室节假日也要求', () => {
  const info = { modes: [{ from: '2026-12-07', mode: 'workday' }], marks: { '2026-12-19': { kind: 'work' }, '2026-12-16': { kind: 'rest' } },
    cal: { '2027-01-01': { kind: 'rest', name: '元旦' }, '2027-01-02': { kind: 'work', name: '元旦' } } };
  assert.equal(W.isDue(info, '2026-12-05'), true, '12-07 以前还是每天：周六也要求');
  assert.equal(W.isDue(info, '2026-12-11'), true, '工作日周五要求');
  assert.equal(W.dayInfo(info, '2026-12-12').why, 'weekend');
  assert.equal(W.isDue(info, '2026-12-19'), true, '周六单独安排上班');
  assert.equal(W.isDue(info, '2026-12-16'), false, '周三单独安排休息');
  assert.equal(W.dayInfo(info, '2027-01-01').label, '元旦', '法定节假日');
  assert.equal(W.isDue(info, '2027-01-02'), true, '调休上班的周六要求');
  const daily = { modes: [], marks: {}, cal: info.cal };
  assert.equal(W.isDue(daily, '2027-01-01'), true, '每天的科室节假日也要求');
  assert.equal(W.modeOn({ modes: [{ from: '2026-12-07', mode: 'workday' }, { from: '2027-03-01', mode: 'daily' }] }, '2027-03-05'), 'daily');
  // period：休息日不要求；整周休息 noDue；未到的休息日不挡周签
  const due = W.dueFn(info);
  const st = P.weekState({ week: '2026-12-07', today: '2026-12-11', recs: weekdaysRec('2026-12-07'), ws: null, due });
  assert.equal(st.ready, true, '周末休息：周五签完就能周签');
  assert.deepEqual(st.rest, ['2026-12-12', '2026-12-13']);
  assert.equal(P.countDue('2026-12-07', '2026-12-13', due), 5);
  const allRest = d => false;
  assert.equal(P.weekState({ week: '2026-12-07', today: '2026-12-20', recs: [], ws: null, due: allRest }).noDue, true);
  assert.deepEqual(P.requiredWeeks('2026-12', null, d => d < '2026-12-14'), ['2026-11-30', '2026-12-07'].filter(w => P.moOf(w) === '2026-12'));
});
function weekdaysRec(w) { return weekdays(w).map(d => ({ date: d, sign: true, checks: {} })); }

test('手机端的判定代码和服务器逐字一致（WORKDAY-CORE-BEGIN … END）；手机端的 requiredWeeks / countDue 同口径', () => {
  const cut = s => { const b = s.indexOf('/* WORKDAY-CORE-BEGIN'), e = s.indexOf('/* WORKDAY-CORE-END */');
    assert.ok(b >= 0 && e > b, '找不到 WORKDAY-CORE 标记'); return s.slice(b, e); };
  const srv = fs.readFileSync(path.join(ROOT, 'src/services/workday-core.js'), 'utf8');
  const h5 = fs.readFileSync(path.join(ROOT, '../h5/index.html'), 'utf8');
  assert.equal(cut(h5), cut(srv), '改了 workday-core.js 要把同一段复制到 h5/index.html');
  /* 把手机端的几个纯函数抠出来跑一遍，和服务器对比 */
  /* 从 const name= 起取到这条语句结束（括号配平后的第一个换行） */
  const pick = name => { const b = h5.search(new RegExp(`^const ${name}=`, 'm')); assert.ok(b >= 0, name);
    let depth = 0, i = b; for (; i < h5.length; i++) { const c = h5[i];
      if ('({['.includes(c)) depth++; else if (')}]'.includes(c)) depth--; else if (c === '\n' && depth === 0) break; }
    return h5.slice(b, i); };
  const src = ['pad', 'D', 'fmt', 'addDay', 'wkOf', 'wkDays', 'moOf', 'wksOfMonth', 'requiredWeeks', 'daysBetween', 'countDue'].map(pick).join('\n');
  const h = new Function(src + '\nreturn {requiredWeeks, countDue};')();
  const info = { modes: [{ from: '2026-12-07', mode: 'workday' }], marks: { '2026-12-19': { kind: 'work' } },
    cal: { '2027-01-01': { kind: 'rest', name: '元旦' }, '2027-02-15': { kind: 'rest' }, '2027-02-16': { kind: 'rest' }, '2027-02-17': { kind: 'rest' },
      '2027-02-18': { kind: 'rest' }, '2027-02-19': { kind: 'rest' } } };
  const due = W.dueFn(info);
  for (const m of ['2026-11', '2026-12', '2027-01', '2027-02']) for (const st of [null, '2026-11-23', '2026-12-09'])
    assert.deepEqual(h.requiredWeeks(m, st, due), P.requiredWeeks(m, st, due), `${m} ${st}`);
  assert.ok(!P.requiredWeeks('2027-02', null, due).includes('2027-02-15'), '整周放假的周不要求周签');
  for (const [a, b] of [['2026-12-01', '2026-12-31'], ['2027-02-01', '2027-02-28'], ['2026-12-10', '2026-12-09']])
    assert.equal(h.countDue(a, b, due), P.countDue(a, b, due), `${a}~${b}`);
});

test('巡检日规则：只有设备科能改；校验模式和日期；改了记操作日志', async () => {
  assert.equal((await setSched('workday', W0, nurse)).status, 403, '护士长不能改巡检日规则');
  assert.equal((await setSched('workday', W0, insp)).status, 403, '巡检员不能改');
  assert.equal((await setSched('weekly', W0)).status, 400);
  assert.equal((await setSched('workday', '2026-02-30')).status, 400);
  const s = ok(await setSched('workday', W0));
  assert.equal(s.modes.length, 1);
  assert.deepEqual(s.modes[0], { from: W0, mode: 'workday' });
  const list = ok(await api('GET', '/api/admin/depts', { token: admin }));
  assert.equal(list.find(d => d.id === A).workMode, 'workday');
  assert.equal(list.find(d => d.id === B).workMode, 'daily', '没设的科室默认每天');
  const d = ok(await api('GET', `/api/depts/${A}`, { token: insp }));
  assert.equal(d.work.mode, 'workday', '手机端拿得到巡检日规则');
});

test('工作日科室：周一到周五签完就能周签，周末不要求；每天的科室照旧 7 天', async () => {
  for (const d of weekdays(W1).slice(0, 4)) await signDay(d);
  let r = await signWeek(W1);
  assert.equal(r.status, 409); assert.match(r.json.error.message, /1 个巡检日没有日签/);
  await signDay(weekdays(W1)[4]);
  const ws = ok(await signWeek(W1), '周五签完：周签');
  assert.equal(ws.stat.days, 5);
  // 急诊科（每天）：只签周一到周五不能周签
  for (const d of weekdays(W1)) await signDay(d, B, devB, inspB);
  r = await api('POST', `/api/weeksigns/${B}/${W1}/sign`, { token: admin, body: { opinion: 'x', dataUrl: PNG, signerName: '设备科' } });
  assert.notEqual(r.status, 200, '每天的科室周末没签不能周签');
});

test('休息日有人巡检：照常录、签，进统计的「休息日巡检」，不影响周签', async () => {
  await signDay(days(W2)[5]);   // 周六有人来巡检
  for (const d of weekdays(W2)) await signDay(d);
  ok(await signWeek(W2));
  const m = P.moOf(days(W2)[5]);
  const c = ok(await api('GET', `/api/stats/completion?month=${m}&deptId=${A}`, { token: admin }))[0];
  assert.ok(c.restSigned >= 1, '周六的签字记在 restSigned');
  const from = [P.addDay(W0, -7), `${m}-01`].sort().pop();
  const end = (() => { const x = P.D(`${m}-01`); x.setMonth(x.getMonth() + 1); x.setDate(0); return P.fmt(x); })();
  const info = { ...ok(await api('GET', `/api/depts/${A}`, { token: admin })).work, cal: {} };
  assert.equal(c.dueDays, P.countDue(from, end < today ? end : today, W.dueFn(info)), '应巡天数只算巡检日');
});

test('工作日历：节假日不要求、调休上班的周六要求；只有设备科能改；不影响每天的科室', async () => {
  const wed = days(W3)[2], sat = days(W3)[5];
  assert.equal((await setCal({ from: wed, to: wed, kind: 'rest', name: '测试节' }, nurse)).status, 403);
  assert.equal((await setCal({ from: wed, to: wed, kind: 'rest' })).status, 400, '要写名称');
  ok(await setCal({ from: wed, to: wed, kind: 'rest', name: '测试节' }));
  ok(await setCal({ from: sat, to: sat, kind: 'work', name: '测试节' }));
  for (const d of [0, 1, 3, 4].map(i => days(W3)[i])) await signDay(d);
  let r = await signWeek(W3);
  assert.equal(r.status, 409, '调休上班的周六没签');
  assert.match(r.json.error.message, new RegExp(sat.slice(5)));
  await signDay(sat);
  ok(await signWeek(W3), '周三放假不用签');
  const cal = ok(await api('GET', '/api/work-calendar', { token: insp }));
  assert.ok(cal.find(c => c.date === wed && c.kind === 'rest'), '巡检员也能读工作日历');
});

test('整周放假（如春节）：不用周签、不提醒；每天的科室照常要求', async () => {
  ok(await setCal({ from: weekdays(W0)[0], to: weekdays(W0)[4], kind: 'rest', name: '春节' }));
  const r = await signWeek(W0);
  assert.equal(r.status, 409); assert.match(r.json.error.message, /全部是休息日/);
  const un = ok(await api('GET', '/api/stats/unsigned', { token: admin }));
  assert.ok(!un.weeks.find(w => w.deptId === A && w.week === W0), '门诊这周不提醒周签');
  assert.ok(un.weeks.find(w => w.deptId === B && w.week === W0), '急诊（每天）这周照常提醒');
  assert.ok(!un.days.find(x => x.deptId === A && W.weekday(x.date) % 6 === 0), '周末不提醒日签');
});

test('不能把已签的周改成缺签：改巡检日 / 工作日历会冲突时拒绝，并提示最早能从哪天起', async () => {
  let r = await setSched('daily', W1);
  assert.equal(r.status, 409);
  assert.match(r.json.error.message, new RegExp(`生效日期请选 ${cur}`));
  ok(await setSched('daily', cur), '从本周一起改：以前签的周不受影响');
  ok(await setSched('workday', cur));
  const s = ok(await api('GET', `/api/admin/workdays?deptId=${A}&month=${P.moOf(cur)}`, { token: admin }));
  assert.ok(s.modes.length >= 1);
  r = await setCal({ from: days(W1)[6], to: days(W1)[6], kind: 'work', name: '调休' });
  assert.equal(r.status, 409, 'W1 已周签、周日没签：不能改成调休上班');
  assert.match(r.json.error.message, /麻醉科（门诊）/);
});

test('单天安排：护士长能改本科室、不能改别的科室；巡检员不能改；已周签的周不能改', async () => {
  const sat = days(cur)[5];
  assert.equal((await mark(sat, 'work', insp)).status, 403, '巡检员不能改');
  assert.equal((await mark(sat, 'work', nurse, B)).status, 403, '护士长不能改别的科室');
  assert.equal((await mark(days(W1)[1], 'rest')).status, 409, '已周签的周不能改');
  const m = ok(await mark(sat, 'work', nurse, A, '周六门诊加班'));
  assert.equal(m.due, true);
  const d = ok(await api('GET', `/api/depts/${A}`, { token: insp }));
  assert.equal(d.work.marks[sat].kind, 'work');
  assert.equal(d.work.marks[sat].note, '周六门诊加班');
  const wd = ok(await api('GET', `/api/admin/workdays?deptId=${A}&month=${P.moOf(sat)}`, { token: nurse })).days.find(x => x.date === sat);
  assert.equal(wd.why, 'markWork'); assert.equal(wd.by, 'hsz01');
  assert.equal((await api('GET', `/api/admin/workdays?deptId=${B}&month=${P.moOf(sat)}`, { token: nurse })).status, 403);
  ok(await mark(sat, ''), '恢复默认');
  assert.equal(ok(await api('GET', `/api/depts/${A}`, { token: insp })).work.marks[sat], undefined);
});

test('月报：休息日列标「休」、灰底；汇总写应巡天数和巡检日规则', async () => {
  const m = P.moOf(days(W1)[6]);
  const res = await fetch(`${BASE}/api/export/monthly.xlsx?deptId=${A}&month=${m}`, { headers: { authorization: `Bearer ${admin}`, 'x-device-id': 'workday-dev' } });
  assert.equal(res.status, 200);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const ws = wb.worksheets[0];
  const head = ws.getRow(2).values.slice(4).map(String);
  const sun = days(W1)[6];
  if (P.moOf(sun) === m) {
    const i = head.findIndex(h => h.split('\n')[0] === String(+sun.slice(8)));
    assert.match(head[i], /日\n休$/, '周日表头标休');
    let signRow = null; ws.eachRow(r => { if (r.getCell(1).value === '日签') signRow = r; });
    assert.equal(signRow.getCell(4 + i).value, '休', '周日没签显示休');
  }
  let text = ''; ws.eachRow(r => { text += String(r.getCell(1).value || '') + '\n'; });
  assert.match(text, /应巡 \d+ 天（不含休息日/);
  assert.match(text, /巡检日：.*工作日/);
});

test('操作日志、数据体检、删除科室、清空数据都认这几张新表', async () => {
  const log = ok(await api('GET', '/api/admin/oplog?size=200', { token: admin }));
  const ops = (log.items || log.list || log).map(x => x.op);
  for (const op of ['修改巡检日', '修改工作日历', '安排休息日 / 上班日']) assert.ok(ops.includes(op), op);
  const cs = spawnSync('node', ['src/scripts/check-signs.js'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.match(cs.stdout, /所有周签、月签都符合规则/, '只签了巡检日的周签不算违规：' + cs.stdout);
  const X = ok(await api('POST', '/api/admin/depts', { token: admin, body: { name: '临时科室' } })).id;
  ok(await setSched('workday', cur, admin, X));
  ok(await mark(days(cur)[5], 'work', admin, X));
  ok(await api('DELETE', `/api/admin/depts/${X}`, { token: admin }), '有巡检日规则和单天安排的科室照样能删');
  server.kill(); await new Promise(r => setTimeout(r, 300)); server = null;
  const rs = spawnSync('node', ['src/scripts/reset-data.js', '--yes'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.equal(rs.status, 0, rs.stdout + rs.stderr);
  const Database = require('better-sqlite3');
  const db = new Database(path.join(dir, 'app.db'), { readonly: true });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM dept_schedules').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM depts').get().n, 0);
  assert.ok(db.prepare('SELECT COUNT(*) n FROM work_calendar').get().n > 0, '工作日历是全院设置，清空数据时保留');
  db.close();
});
