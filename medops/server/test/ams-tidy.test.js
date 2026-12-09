'use strict';
/* 资产盘点数据整理：核心计算（ams-tidy-core，浏览器和服务器共用）+ 服务器命令（src/scripts/ams-tidy.js）+ 撤销（ams-restore） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const T = require('../src/services/ams-tidy-core');

const ROOT = path.resolve(__dirname, '..');
let seq = 0;
const env = { actor: '测试', nowMs: 1, newId: p => p + 'T' + (++seq), ts: () => '2026/12/9 10:00:00', today: () => '2026-12-09' };

/* App 自己的取号（原件里的 cd()，一字不差抄过来对照） */
function appCd(e, t, a = 5) { let l = 0; return t.forEach(o => { let n = String(o || '').trim(); if (!n.startsWith(e)) return; let s = n.slice(e.length).match(/^(\d+)$/); s && (l = Math.max(l, parseInt(s[1], 10))); }), `${e}${String(l + 1).padStart(a, '0')}`; }

const SITES = [{ id: 's1', name: '质控培训部', code: 'ZKPXB' }, { id: 's2', name: '项目点', code: 'XMD' }, { id: 's3', name: '维保', code: 'WB' }, { id: 's4', name: '信息部', code: '' }];
function A(id, code, cat, model, site, extra) {
  return Object.assign({ id, code, category: cat, model, siteId: site, deptAssetCode: '', status: 'in_use', holder: '张三', qty: '1', sn: 'SN' + id, price: '4269' }, extra || {});
}
function sample() {
  const dn = { s1: 24, s2: 61, s3: 11, s4: 0 };
  const assets = [
    A('a1', 'YH-BJB-00187', '笔记本', '小新 14SE', 's1', { historyCode: 'YH-BJB-00202' }),
    A('a2', 'YH-TSJ-00015', '台式机', '台式', 's3', { qty: '2', sn: 'PF1, PF2', holder: '晏宝健' }),
    A('a3', 'YH-TSJ-00014', '台式机', '台式', 's3'),
    A('a4', 'YH-BJB-00087', '台式机', '台式', 's2', { holder: '朱樱' }),
    A('a5', 'yh-bjb-00086 ', '台式机', '台式', 's2', { historyCode: 'OLD-1/OLD-2' }),     // 小写、带空格、历史用 / 分隔
    A('a6', 'YH-BJB-00200', '显示器', '显示器', 's1'),
    A('a7', 'YH-BJB-00090', '台式机', '联想 笔记本 E14', 's2'),                         // 型号像笔记本 → 可能是类别错了
    A('a8', 'YH-TSJ-00099', '笔记本', 'ThinkPad 笔记本 E14', 's2'),                     // 型号也是笔记本 → 编号错了
    A('a9', 'YH-BJB-00050', '台式机', '台式', 's2', { status: 'retired', qty: '3' }),    // 已报废：都不动
    A('a10', 'YH-BJB-00201', '笔记本', '荣耀笔记本 X14', 's2', { qty: 3, sn: 'X1' }),     // SN 拆不成 3 个
    A('a11', 'YH-YTJ-00003', '一体机', '一体机', 's4', { qty: '2' }),                   // 部门没简码 → 不能拆
    A('a12', 'ZKPXB-LEGACY-1', '台式机', '台式', 's1'),                                // 不是 YH 格式：不查
    A('a13', 'YH-PB-00001', '平板', 'iPad', 's1', { qty: '2' }),                        // 类别没有简码
    A('a14', 'YH-BJB-00030', '台式机', '台式', 's1', { tidyIgnore: ['prefix'] }),        // 标记过保留
    A('a15', 'YH-BJB-00031', '笔记本', '小新', 's1', { qty: '2台' }),                   // 数量写成「2台」：App 当 1 台
    A('a16', 'YH-TSJ-00150', '台式机', '台式', 's1', { status: 'retired' })             // 报废的最大号：新号要跳过它
  ];
  assets.forEach(a => { a.deptAssetCode = (SITES.find(s => s.id === a.siteId).code || 'X') + '-' + String(++dn[a.siteId]).padStart(5, '0'); });
  const movements = assets.map((a, i) => ({ id: 'mv' + i, createdAt: '2026/11/1 10:00:00', assetId: a.id, assetCode: a.code, type: 'inbound', toSite: a.siteId, date: '2026-11-01', operator: '杨潇', remark: '新机入库' }));
  movements.unshift({ id: 'mvt', assetId: 'a4', assetCode: 'YH-BJB-00087', type: 'transfer', date: '2026-11-20' });
  const inventories = [
    { id: 'iv1', name: '12月项目点盘点', status: 'open', kind: 'dept', siteIds: ['s2', 's3'], results: { a2: { state: 'present' }, a10: { state: 'present' } } },
    { id: 'iv2', name: '快照盘点', status: 'paused', kind: 'dept', mode: 'snapshot', siteIds: ['s2', 's3'], results: {}, snap: assets.filter(a => ['s2', 's3'].includes(a.siteId) && a.status !== 'retired').map(a => ({ id: a.id, code: a.code, qty: a.qty, siteId: a.siteId, sn: a.sn })) },
    { id: 'iv3', name: '11月盘点', status: 'done', kind: 'dept', siteIds: ['s2'], results: { a4: { state: 'present' } }, snap: [{ id: 'a4', code: 'YH-BJB-00087', qty: '1' }] },
    { id: 'iv4', name: '区域盘点', status: 'open', kind: 'area', areaIds: ['r1'], results: {}, mode: 'snapshot', snap: [{ id: 'o1', code: 'ZP-BGJ-00003' }] }
  ];
  const otherAssets = [
    { id: 'o1', name: '打印机', category: '打印机', code: 'ZP-BGJ-00003', areaId: 'r1', qty: 1, remark: '' },
    { id: 'o2', name: '办公桌', category: '办公家具', code: 'ZP-BGJ-00004', areaId: 'r1', qty: 6 },
    { id: 'o3', name: '交换机', category: '网络设备', code: 'QQ-IOT-00001', areaId: 'r9', qty: 1 }   // 区域不存在
  ];
  return {
    assets, movements, inventories, otherAssets, sites: SITES, areas: [{ id: 'r1', name: '周浦', code: 'zp' }],
    catCodes: { 笔记本: 'BJB', 台式机: 'TSJ', 一体机: 'YTJ', 服务器: 'FWQ', 显示器: 'XSQ', 其他: 'QT' },
    approvals: [{ id: 'ap1', status: 'pending', assetIds: ['a2'] }, { id: 'ap2', status: 'done', assetIds: ['a10'] }], changelog: []
  };
}
const byId = (l, id) => l.find(x => x.id === id);

test('取号：和 App 的 cd() 结果一致；不区分大小写；历史编号也算', () => {
  const lists = [[], ['YH-BJB-00001'], ['YH-BJB-00009', 'YH-BJB-00010', 'YH-TSJ-00500', 'X'], ['YH-BJB-00099', null, '', 'YH-BJB-00100x', ' YH-BJB-00120 ']];
  for (const l of lists) assert.equal(T.nextCode('YH-BJB-', l), appCd('YH-BJB-', l));
  assert.equal(T.nextCode('YH-BJB-', ['yh-bjb-00300']), 'YH-BJB-00301');
  assert.equal(T.nextCode('XMD-', ['XMD-00061', 'XMD-00068']), 'XMD-00069');
  assert.equal(T.nextCode('YH-BJB-', ['YH-BJB-99999']), 'YH-BJB-100000');
});

test('SN：恰好能拆成 N 个才拆', () => {
  assert.deepEqual(T.splitSN('PF1, PF2', 2), ['PF1', 'PF2']);
  assert.deepEqual(T.splitSN('A1、A2；A3', 3), ['A1', 'A2', 'A3']);
  assert.deepEqual(T.splitSN('A1\nA2', 2), ['A1', 'A2']);
  assert.equal(T.splitSN('X1', 3), null);
  assert.equal(T.splitSN('', 2), null);
});

test('检测：一号多台 / 前缀不符 / 不能修的原因 / 需要人工确认 / 老数据写法', () => {
  const f = T.detect(sample());
  const sp = Object.fromEntries(f.split.map(x => [x.id, x]));
  assert.deepEqual(Object.keys(sp).sort(), ['a10', 'a11', 'a13', 'a2']);
  assert.equal(sp.a2.block, '');
  assert.ok(sp.a2.warn.some(w => w.includes('待审批')));
  assert.ok(sp.a10.warn.some(w => w.includes('SN 拆不成 3 个')));
  assert.ok(sp.a11.block.includes('信息部」还没有简码'));
  assert.ok(sp.a13.block.includes('平板」还没有简码'));
  assert.deepEqual(sp.a2.tasks, ['12月项目点盘点', '快照盘点']);
  const px = Object.fromEntries(f.prefix.map(x => [x.id, x]));
  assert.deepEqual(Object.keys(px).sort(), ['a4', 'a5', 'a6', 'a7', 'a8', 'o1', 'o3']);
  assert.ok(px.o3.block.includes('使用区域还没有简码'));                // 区域不存在：不能改
  assert.equal(px.a4.suspect, '');
  assert.equal(px.a5.cur, 'BJB');                                  // 小写也认
  assert.ok(px.a7.suspect.includes('可能是设备形态选错了'));          // 型号像笔记本：不自动改
  assert.equal(px.a8.suspect, '');                                  // 型号和类别一致：编号错了
  assert.equal(px.a6.newPrefix, 'YH-XSQ-');
  assert.equal(px.o1.newPrefix, 'ZP-DYJ-');                          // 区域简码小写也转大写（同 App）
  assert.ok(!px.a9 && !px.a12 && !px.a14 && !px.a16 && !sp.a15 && !sp.a9);
  assert.equal(f.openTasks.length, 3);
  assert.equal(f.units, 2 + 3 + 2 + 2 + 10);                        // 未报废的按数量：a2=2、a10=3、a11=2、a13=2，其余 10 条各 1
});

test('拆分：第 1 台保留原编号，其余取新号；合计数量不变；流转、日志、盘点任务跟着变', () => {
  const d = sample();
  const r = T.apply(d, { split: ['a2', 'a10'] }, env);
  assert.equal(r.errors.length, 0);
  const L = r.assets;
  const a2 = byId(L, 'a2'), a10 = byId(L, 'a10');
  assert.equal(a2.code, 'YH-TSJ-00015'); assert.equal(a2.deptAssetCode, byId(d.assets, 'a2').deptAssetCode);
  assert.equal(a2.qty, '1'); assert.equal(a2.sn, 'PF1');
  const k2 = L.filter(x => x.splitFrom === 'a2');
  assert.equal(k2.length, 1);
  assert.equal(k2[0].code, 'YH-TSJ-00151');                        // 跳过已报废的 00150
  assert.equal(k2[0].deptAssetCode, 'WB-00014');
  assert.equal(k2[0].sn, 'PF2'); assert.equal(k2[0].qty, '1'); assert.equal(k2[0].fixedAssetCode, '');
  assert.equal(L.indexOf(k2[0]), L.indexOf(a2) + 1);                // 紧跟在原记录后面
  const k10 = L.filter(x => x.splitFrom === 'a10');
  assert.deepEqual(k10.map(x => x.code), ['YH-BJB-00203', 'YH-BJB-00204']); // 00202 在 a1 的历史里
  assert.deepEqual(k10.map(x => x.qty), [1, 1]);                      // 数字还是数字
  assert.deepEqual([a10.sn, ...k10.map(x => x.sn)], ['X1', '', '']);
  // 合计数量不变（在用 / 库存）
  const units = l => l.filter(a => a.status !== 'retired').reduce((s, a) => s + T.qtyOf(a), 0);
  assert.equal(units(L), units(d.assets));
  // 编号、部门资产编号都不重复
  for (const f of ['code', 'deptAssetCode']) { const v = L.map(a => String(a[f]).trim().toUpperCase()); assert.equal(new Set(v).size, v.length); }
  // 流转：日志 + 入库记录复制
  const mv = T.applyMv(d.movements, r.mv, env);
  assert.equal(mv.length, d.movements.length + 5 + 3);              // 5 条日志（a2 两台、a10 三台）+ 3 条复制的入库
  assert.ok(mv.slice(0, 5).every(m => m.type === 'log' && m.action === '数量拆分'));
  const clone = mv.find(m => m.assetId === k2[0].id && m.type === 'inbound');
  assert.equal(clone.date, '2026-11-01'); assert.equal(clone.assetCode, 'YH-TSJ-00151');
  assert.equal(mv.indexOf(clone) + 1, mv.findIndex(m => m.id === 'mv1'));  // 插在原入库记录旁边
  // 变更日志
  assert.equal(r.cl.add.filter(c => c.type === 'asset_create').length, 3);
  assert.equal(r.cl.add.filter(c => c.type === 'asset_edit').length, 2);
  // 盘点：进行中的复制核对结果；快照任务换成逐台；已完成不动
  const iv1 = byId(r.inventories, 'iv1'), iv2 = byId(r.inventories, 'iv2');
  assert.deepEqual(iv1.results[k2[0].id], { state: 'present' });
  assert.deepEqual(iv1.results[k10[1].id], { state: 'present' });
  const s2 = iv2.snap.map(e => e.id);
  assert.equal(s2[s2.indexOf('a2') + 1], k2[0].id);
  assert.equal(iv2.snap.find(e => e.id === 'a2').qty, '1');
  assert.equal(byId(r.inventories, 'iv3'), d.inventories[2]);
  // 原数据没被改
  assert.equal(byId(d.assets, 'a2').qty, '2');
});

test('重新编号：旧号进历史、流转换新号（原号留在 assetCodeWas）、快照盘点换新号、不复用历史号', () => {
  const d = sample();
  byId(d.assets, 'a3').historyCode = 'YH-TSJ-00160';                // 历史里有更大的号
  const r = T.apply(d, { recode: ['a4', 'a5', 'a6', 'a7'], recodeOther: ['o1'] }, env);
  assert.equal(r.errors.length, 0);
  const L = r.assets;
  assert.equal(byId(L, 'a4').code, 'YH-TSJ-00161');
  assert.equal(byId(L, 'a4').historyCode, 'YH-BJB-00087');
  assert.equal(byId(L, 'a5').code, 'YH-TSJ-00162');
  assert.equal(byId(L, 'a5').historyCode, 'OLD-1/OLD-2、yh-bjb-00086');
  assert.equal(byId(L, 'a6').code, 'YH-XSQ-00001');
  assert.equal(byId(L, 'a7').code, 'YH-TSJ-00163');                  // 点名要改的「需要人工确认」也照改
  assert.equal(byId(L, 'a4').deptAssetCode, byId(d.assets, 'a4').deptAssetCode);
  const o1 = byId(r.otherAssets, 'o1');
  assert.equal(o1.code, 'ZP-DYJ-00001'); assert.equal(o1.remark, '原编号：ZP-BGJ-00003');
  const mv = T.applyMv(d.movements, r.mv, env);
  const m4 = mv.filter(m => m.assetId === 'a4' && m.type !== 'log');
  assert.ok(m4.length === 2 && m4.every(m => m.assetCode === 'YH-TSJ-00161' && m.assetCodeWas === 'YH-BJB-00087'));
  assert.equal(byId(r.inventories, 'iv2').snap.find(e => e.id === 'a4').code, 'YH-TSJ-00161');
  assert.equal(byId(r.inventories, 'iv4').snap[0].code, 'ZP-DYJ-00001');
  assert.equal(byId(r.inventories, 'iv3').snap[0].code, 'YH-BJB-00087');
  // 再改一轮：已改过的不再出现
  const d2 = Object.assign({}, d, { assets: L, otherAssets: r.otherAssets });
  assert.deepEqual(T.detect(d2).prefix.map(x => x.id).sort(), ['a8', 'o3']);
});

test('边界：记录不在 / 已处理 / 不能修 → 报原因、不动数据；保留后不再提示', () => {
  const d = sample();
  const r = T.apply(d, { split: ['nope', 'a3', 'a11'], recode: ['a3'], recodeOther: ['o3'] }, env);
  assert.equal(r.assets, null); assert.equal(r.otherAssets, null);
  assert.deepEqual(r.errors.map(e => e.id), ['nope', 'a3', 'a11', 'a3', 'o3']);
  assert.ok(r.errors[2].msg.includes('信息部'));
  const k = T.apply(d, { ignore: [{ kind: 'asset', id: 'a2', what: 'split' }, { kind: 'asset', id: 'a7', what: 'prefix' }] }, env);
  assert.deepEqual(byId(k.assets, 'a2').tidyIgnore, ['split']);
  const f = T.detect(Object.assign({}, d, { assets: k.assets }));
  assert.ok(!f.split.some(x => x.id === 'a2') && !f.prefix.some(x => x.id === 'a7'));
  // 拆过又被改回数量 2：不再拆，提示改回 1
  const s = T.apply(d, { split: ['a2'] }, env);
  const back = s.assets.map(a => a.id === 'a2' ? Object.assign({}, a, { qty: '2' }) : a);
  const f2 = T.detect(Object.assign({}, d, { assets: back }));
  assert.ok(f2.split.find(x => x.id === 'a2').block.includes('以前已经拆过'));
});

test('一次全修之后再检测：只剩不能修 / 需要人工确认的', () => {
  const d = sample();
  const f = T.detect(d);
  const act = { split: f.split.filter(x => !x.block).map(x => x.id), recode: f.prefix.filter(x => x.kind === 'asset' && !x.block && !x.suspect).map(x => x.id), recodeOther: f.prefix.filter(x => x.kind === 'other' && !x.block).map(x => x.id) };
  const r = T.apply(d, act, env);
  const f2 = T.detect(Object.assign({}, d, { assets: r.assets, otherAssets: r.otherAssets, inventories: r.inventories }));
  assert.deepEqual(f2.split.map(x => x.id).sort(), ['a11', 'a13']);
  assert.deepEqual(f2.prefix.map(x => x.id), ['a7', 'o3']);
  const csv = T.csv(r.rows);
  assert.ok(csv.startsWith('﻿操作,原编号,新编号'));
  assert.ok(csv.includes('重新编号,YH-BJB-00087,YH-TSJ-'));
  assert.ok(csv.includes('拆分（第 2/2 台）,YH-TSJ-00015,'));
});

test('日常防呆 watch：改了类别 / 新录不符 / 数量变 2 / 用了别人历史里的旧号', () => {
  const d = sample();
  const prev = d.assets;
  const next = prev.map(a => a.id === 'a3' ? Object.assign({}, a, { category: '笔记本' }) : a);
  next.push(A('n1', 'YH-BJB-00205', '台式机', '台式', 's1'));
  next.push(A('n2', 'YH-BJB-00202', '笔记本', '小新', 's1', { qty: '2' }));
  const w = T.watch(prev, next, d.catCodes);
  const t = w.map(x => x.type + ':' + x.id);
  assert.deepEqual(t.sort(), ['prefix:a3', 'prefix:n1', 'reuse:n2', 'split:n2']);
  const n1 = w.find(x => x.id === 'n1');
  assert.equal(n1.fresh, true); assert.equal(n1.newCode, 'YH-TSJ-00151');
  assert.equal(w.find(x => x.type === 'reuse').suggest, 'YH-BJB-00206');
  assert.deepEqual(T.watch(null, next, d.catCodes), []);           // 没有保存前的数据：不比较
  assert.deepEqual(T.watch(prev, prev, d.catCodes), []);
});

test('旧编号搜索 oldCodeHit + 编辑改号后 onCodeChange', () => {
  const d = sample();
  const r = T.apply(d, { recode: ['a4'], recodeOther: ['o1'] }, env);
  assert.deepEqual(T.oldCodeHit(r.assets, r.otherAssets, ' yh-bjb-00087 ').now, 'YH-TSJ-00151');
  assert.equal(T.oldCodeHit(r.assets, r.otherAssets, 'YH-TSJ-00151'), null);   // 当前编号：不提示
  assert.equal(T.oldCodeHit(r.assets, r.otherAssets, 'ZP-BGJ-00003').now, 'ZP-DYJ-00001');
  assert.equal(T.oldCodeHit(r.assets, r.otherAssets, 'OLD'), null);
  const c = T.onCodeChange(d.movements, d.inventories, [{ id: 'a4', from: 'YH-BJB-00087', to: 'YH-TSJ-00300' }], env);
  assert.ok(c.movements.filter(m => m.assetId === 'a4').every(m => m.assetCode === 'YH-TSJ-00300'));
  assert.equal(byId(c.inventories, 'iv2').snap.find(e => e.id === 'a4').code, 'YH-TSJ-00300');
  assert.equal(byId(c.inventories, 'iv3'), d.inventories[2]);
  assert.deepEqual(T.onCodeChange(d.movements, d.inventories, [{ id: 'zz', from: 'a', to: 'b' }], env), { movements: null, inventories: null });
});

test('核心代码是 ES5（老电脑浏览器能跑）且能被构建内联', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/services/ams-tidy-core.js'), 'utf8');
  assert.ok(!/=>|\blet\s|\bconst\s|`|\.\.\.|\bclass\s|\.padStart\(|\.includes\(/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')), '核心代码里出现了 ES2015+ 写法');
  const shim = fs.readFileSync(path.join(ROOT, '../ams/shim/shim.js'), 'utf8');
  assert.equal(shim.split('/* @@TIDY-CORE@@ */').length, 2);
  const dist = fs.readFileSync(path.join(ROOT, '../ams/dist/shim.js'), 'utf8');
  assert.ok(dist.includes(src), 'ams/dist/shim.js 不是用当前核心代码构建的：cd medops/ams && node tools/inject-shim.js --src original/pandian-v1.10.7.html');
});

/* ---------- 服务器命令（真实进程、真实数据库）+ ams-restore 撤销 ---------- */
test('服务器命令 ams-tidy：检查只读 → 修正 → 换标签清单 → 保留 / 点名改 → ams-restore 能撤销', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-tidy-'));
  const ENV = { ...process.env, DATA_DIR: dir, JWT_SECRET: 'x', TZ: 'Asia/Shanghai' };
  const run = (...a) => spawnSync('node', ['src/scripts/ams-tidy.js', ...a], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  // 造数据（独立进程，和线上「电脑推送」同一条写入路径）
  const seedJs = path.join(dir, 'seed.js');
  fs.writeFileSync(seedJs, `
    const { initDb, getDb } = require(${JSON.stringify(path.join(ROOT, 'src/db/connection'))});
    const { migrate } = require(${JSON.stringify(path.join(ROOT, 'src/db/migrate'))});
    initDb(process.env.DATA_DIR); migrate(getDb());
    const ams = require(${JSON.stringify(path.join(ROOT, 'src/services/ams.service'))});
    const d = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));
    const map = { assets: 'ams:assets', movements: 'ams:movements', inventories: 'ams:inventories', otherAssets: 'ams:otherAssets', sites: 'ams:sites', areas: 'ams:areas', catCodes: 'ams:catCodes', approvals: 'ams:approvals', changelog: 'ams:changelog' };
    ams.push({ id: null }, { deviceId: 'pc-a', changes: Object.entries(map).map(([k, key]) => ({ key, value: JSON.stringify(d[k]), baseVersion: 0 })) });`);
  const dataFile = path.join(dir, 'd.json');
  fs.writeFileSync(dataFile, JSON.stringify(sample()));
  execFileSync('node', [seedJs, dataFile], { env: ENV });
  const Database = require('better-sqlite3');
  const db = new Database(path.join(dir, 'app.db'));
  const val = k => JSON.parse(db.prepare('SELECT value FROM ams_kv WHERE key = ?').get(k).value);
  const verOf = k => db.prepare('SELECT version FROM ams_kv WHERE key = ?').get(k).version;
  const before = JSON.stringify(val('ams:assets'));

  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /一、一个编号对应多台：4 条/);
  assert.match(r.stdout, /二、资产编号前缀和设备形态不符：电脑 5 条、其他资产 2 条/);
  assert.match(r.stdout, /YH-BJB-00090.*\n.*需要人工确认/);
  assert.match(r.stdout, /合计：可以自动修正 7 条；需要人工处理 4 条/);
  assert.equal(JSON.stringify(val('ams:assets')), before, '检查不能改数据');
  assert.equal(run('--count').stdout.trim(), '7');
  r = run('--fix');
  assert.equal(r.status, 1); assert.match(r.stdout, /缺少 --yes/);
  assert.equal(verOf('ams:assets'), 1);

  r = run('--fix', '--yes');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /✓ 拆分：2 条拆成 5 条/);
  assert.match(r.stdout, /✓ 重新编号：5 条/);
  const csvLine = r.stdout.split('\n').find(l => l.startsWith('CSV:'));
  assert.ok(csvLine && fs.readFileSync(csvLine.slice(4), 'utf8').startsWith('﻿操作,'));
  assert.equal(verOf('ams:assets'), 2);
  const row = db.prepare("SELECT device_id FROM ams_kv WHERE key = 'ams:assets'").get();
  assert.match(row.device_id, /^ams-tidy:/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ams_kv_history WHERE key = 'ams:assets'").get().n, 1);
  assert.equal(db.prepare("SELECT action FROM audit_log ORDER BY id DESC LIMIT 1").get().action, 'ams_tidy');
  const L = val('ams:assets');
  assert.equal(L.find(a => a.id === 'a4').code, 'YH-TSJ-00152');   // 00151 先给了 a2 拆出的那台
  assert.equal(L.find(a => a.id === 'a7').code, 'YH-BJB-00090');   // 需要人工确认的没动
  assert.equal(run('--count').stdout.trim(), '0');

  // 点名：a7 确认是编号错了 → 改；a11 标记保留；不存在的编号 → 报错不改
  r = run('--recode', 'yh-bjb-00090', '--yes');
  assert.equal(r.status, 0, r.stdout);
  assert.equal(val('ams:assets').find(a => a.id === 'a7').code, 'YH-TSJ-00154');
  r = run('--keep', 'YH-YTJ-00003', '--yes');
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(val('ams:assets').find(a => a.id === 'a11').tidyIgnore, ['split']);
  r = run('--split', 'YH-NOPE-1', '--yes');
  assert.equal(r.status, 1); assert.match(r.stdout, /不在问题清单里/);

  // ams-restore：整理那几次标成「服务器上的数据整理」、不当成误操作推荐；撤销第一次整理（保留之后的改动）
  const rs = spawnSync('node', ['src/scripts/ams-restore.js'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.match(rs.stdout, /服务器上的数据整理 ams-tidy/);
  assert.equal(spawnSync('node', ['src/scripts/ams-restore.js', '--suggest'], { cwd: ROOT, env: ENV, encoding: 'utf8' }).stdout.trim(), '');
  const tidyNos = [...rs.stdout.matchAll(/\[(\d+)\][^\n]*服务器上的数据整理/g)].map(m => +m[1]);
  assert.equal(tidyNos.length, 3);                                  // 修正、点名改、保留：三次
  const undo = spawnSync('node', ['src/scripts/ams-restore.js', '--to', String(Math.max(...tidyNos)), '--yes'], { cwd: ROOT, env: ENV, encoding: 'utf8' });
  assert.equal(undo.status, 0, undo.stdout + undo.stderr);
  assert.equal(JSON.stringify(val('ams:assets')), before, '撤销后电脑台账回到整理前');
  db.close();
});
