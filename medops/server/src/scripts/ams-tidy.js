'use strict';
/* 资产盘点数据整理（只动资产盘点系统的数据，巡检数据不动）。
   给服务器上用：bash /opt/medops/deploy/tencent/manage.sh ams-tidy
     → 列出「一个编号对应多台」「资产编号前缀和设备形态不符」两类问题和修正计划（只读）
     → 输入 yes → 自动先做一份完整备份 → 修正 → 生成换标签清单。
   直接运行：
     node src/scripts/ams-tidy.js                       检查（只读），列出问题和修正计划
     node src/scripts/ams-tidy.js --count               只输出能自动修正的条数
     node src/scripts/ams-tidy.js --fix --yes           按计划全部修正（需要人工确认的、不能修的跳过）
     node src/scripts/ams-tidy.js --recode 编号… --yes  只给这几条重新编号（「需要人工确认」的也照改）
     node src/scripts/ams-tidy.js --split 编号… --yes   只拆这几条
     node src/scripts/ams-tidy.js --keep 编号… --yes    这几条保持原样，以后不再提示
   修正走与电脑推送相同的写入路径（旧版本进历史、版本号 +1），各电脑打开着的页面 30 秒内自动刷新；
   想撤销：bash manage.sh ams-restore，选「服务器上的数据整理」那一次。 */
const fs = require('fs');
const path = require('path');
const cfg = require('../config');
const { initDb, getDb } = require('../db/connection');
const amsSvc = require('../services/ams.service');
const TIDY = require('../services/ams-tidy-core');

initDb(cfg.dataDir);
const db = getDb();
const args = process.argv.slice(2);
const has = n => args.includes(n);
const listArg = name => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const out = [];
  for (let k = i + 1; k < args.length && !args[k].startsWith('--'); k++) out.push(...args[k].split(/[,，\s]+/).filter(Boolean));
  return out;
};

const KEYS = {
  assets: 'ams:assets', otherAssets: 'ams:otherAssets', sites: 'ams:sites', areas: 'ams:areas',
  catCodes: 'ams:catCodes', otherCatCodes: 'ams:otherCatCodes', approvals: 'ams:approvals',
  inventories: 'ams:inventories', movements: 'ams:movements', changelog: 'ams:changelog'
};
const ACTOR = '设备科（服务器整理）';

function readAll() {
  const rows = new Map(db.prepare('SELECT key, value, version FROM ams_kv').all().map(r => [r.key, r]));
  const data = {}, ver = {}, bad = [];
  for (const [name, key] of Object.entries(KEYS)) {
    const r = rows.get(key);
    ver[name] = r ? r.version : 0;
    if (!r || r.value == null) { data[name] = name.endsWith('Codes') ? {} : []; continue; }
    try { data[name] = JSON.parse(r.value); } catch { data[name] = name.endsWith('Codes') ? {} : []; bad.push(key); }
  }
  return { data, ver, bad };
}

function env() {
  const used = new Set();
  return {
    actor: ACTOR,
    nowMs: Date.now(),
    newId: p => { let id; do { id = p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); } while (used.has(id)); used.add(id); return id; },
    ts: () => new Date().toLocaleString('zh-CN', { hour12: false }), // 同 App 的 Ye()
    today: () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  };
}

/* 默认修正范围：不能修的（block）、需要人工确认的（suspect）都不动 */
function autoAct(found) {
  return {
    split: found.split.filter(x => !x.block).map(x => x.id),
    recode: found.prefix.filter(x => x.kind === 'asset' && !x.block && !x.suspect).map(x => x.id),
    recodeOther: found.prefix.filter(x => x.kind === 'other' && !x.block).map(x => x.id)
  };
}

/* 按编号挑：--recode / --split / --keep 后面跟的编号（不区分大小写） */
function pickAct(found, data) {
  const U = s => String(s || '').trim().toUpperCase();
  const act = { split: [], recode: [], recodeOther: [], ignore: [] }, miss = [];
  const want = (name, fn) => { const l = listArg(name); if (l) l.forEach(c => { if (!fn(U(c))) miss.push(c); }); };
  want('--split', c => { const x = found.split.find(i => U(i.code) === c); if (x) act.split.push(x.id); return !!x; });
  want('--recode', c => {
    const x = found.prefix.find(i => U(i.code) === c);
    if (x) (x.kind === 'other' ? act.recodeOther : act.recode).push(x.id);
    return !!x;
  });
  want('--keep', c => {
    let ok = false;
    found.split.filter(i => U(i.code) === c).forEach(i => { act.ignore.push({ kind: 'asset', id: i.id, what: 'split' }); ok = true; });
    found.prefix.filter(i => U(i.code) === c).forEach(i => { act.ignore.push({ kind: i.kind, id: i.id, what: 'prefix' }); ok = true; });
    return ok;
  });
  return { act, miss };
}

function recentWriters() {
  const since = new Date(Date.now() - 15 * 60e3).toISOString();
  return db.prepare(`SELECT device_id AS dev, MAX(updated_at) AS at FROM ams_kv
    WHERE updated_at >= ? AND device_id NOT LIKE 'ams-%' GROUP BY device_id`).all(since);
}

const sh = s => String(s == null ? '' : s);
function who(x) { return [x.site, x.holder].filter(Boolean).join(' · ') || '（未填部门 / 使用人）'; }

function report(found, plan, data) {
  const out = [];
  const p = s => out.push(s);
  const others = Array.isArray(data.otherAssets) ? data.otherAssets.length : 0;
  p(`电脑台账 ${data.assets.length} 条（在用 / 库存等按数量合计 ${found.units} 台）；其他资产 ${others} 条`);
  const newBy = {};
  (plan.rows || []).forEach(r => { if (r.type === 'split' && r.k > 1) (newBy[r.from] = newBy[r.from] || []).push(r.code); if (r.type === 'recode') newBy['R:' + r.from] = r.code; });

  p('');
  p(`一、一个编号对应多台：${found.split.length} 条`);
  p('    修正：拆成每台一条。第 1 台保留原编号（流转记录、历史都在它身上），其余每台取新的资产编号和部门资产编号');
  found.split.forEach(x => {
    p(`  ${x.code}  ${x.model || x.category}  ${who(x)}  数量 ${x.qty}`);
    if (x.block) p(`      ✗ 不能自动拆：${x.block}`);
    else p(`      → 拆出 ${x.qty - 1} 台：${(newBy[x.code] || []).join('、') || '（见执行结果）'}`);
    x.warn.forEach(w => p(`      ⚠ ${w}`));
    if (x.tasks.length && !x.block) p(`      · 在进行中的盘点任务里：${x.tasks.join('、')}（拆出的几台沿用原记录的核对结果）`);
  });

  const pa = found.prefix.filter(x => x.kind === 'asset'), po = found.prefix.filter(x => x.kind === 'other');
  p('');
  p(`二、资产编号前缀和设备形态不符：电脑 ${pa.length} 条${po.length ? `、其他资产 ${po.length} 条` : ''}`);
  p('    修正：按现在的设备形态重新编号；旧编号记入「历史资产编号」（其他资产记入备注），用旧编号照样搜得到');
  found.prefix.forEach(x => {
    p(`  ${x.code}  ${x.model || ''}（${x.category}）  ${who(x)}`);
    if (x.block) p(`      ✗ 不能自动改：${x.block}`);
    else if (x.suspect) p(`      ⚠ 需要人工确认，不会自动改：${x.suspect}\n        确认是编号错了：bash manage.sh ams-tidy recode ${x.code}`);
    else p(`      → 新编号 ${newBy['R:' + x.code] || x.newPrefix + '…'}${x.curCat ? `（现在的 ${x.cur} 是「${x.curCat}」的简码）` : ''}`);
    x.warn.forEach(w => p(`      ⚠ ${w}`));
    if (x.tasks.length && !x.block && !x.suspect) p(`      · 在进行中的盘点任务里：${x.tasks.join('、')}（任务里显示新编号）`);
  });

  p('');
  p(`三、盘点任务：进行中 / 暂停 ${found.openTasks.length} 个${found.openTasks.length ? '：' + found.openTasks.map(t => `${t.name}（${t.status === 'paused' ? '暂停' : '进行中'}${t.mode === 'snapshot' ? '，快照' : ''}）`).join('、') : ''}`);
  p('    修正时：拆出的几台沿用原记录的核对结果；快照任务里换成逐台、新编号；已完成 / 已终止的盘点是存档，不动');
  p('    盘点时用旧标签上的编号搜索，页面会提示这台的新编号');
  return out.join('\n');
}

function summaryLine(found, act) {
  const n = act.split.length + act.recode.length + act.recodeOther.length;
  const manual = found.split.filter(x => x.block).length + found.prefix.filter(x => x.block || x.suspect).length;
  return { n, manual };
}

/* 写入：一个事务里重新读最新数据、重算、写回（别的电脑这时推送会等这几百毫秒，不会冲突） */
function commit(makeAct) {
  const e = env();
  let result = null;
  db.transaction(() => {
    const { data, ver } = readAll();
    const found = TIDY.detect(data);
    const act = makeAct(found, data);
    const r = TIDY.apply(data, act, e);
    if (r.fatal) { result = { fatal: r.fatal }; return; }
    const changes = [];
    const add = (name, val) => changes.push({ key: KEYS[name], value: JSON.stringify(val), baseVersion: ver[name] });
    if (r.assets) add('assets', r.assets);
    if (r.otherAssets) add('otherAssets', r.otherAssets);
    if (r.inventories) add('inventories', r.inventories);
    if (r.mv.add.length || r.mv.clone.length || Object.keys(r.mv.recode).length) add('movements', TIDY.applyMv(data.movements, r.mv, e));
    if (r.cl.add.length) add('changelog', TIDY.applyCl(data.changelog, r.cl));
    if (!changes.length) { result = { r, written: 0 }; return; }
    const res = amsSvc.push({ id: null }, { deviceId: `ams-tidy:${Date.now().toString(36)}`, changes });
    const bad = res.results.filter(x => !x.ok);
    if (bad.length) throw new Error('写入冲突：' + bad.map(x => x.key).join('、') + '（请重新执行一次）');
    result = { r, written: changes.length, keys: changes.map(c => c.key) };
  }).immediate();
  if (result && result.written) {
    const n = result.r.rows.filter(x => x.type === 'split' || x.type === 'recode').length;
    const k = result.r.rows.filter(x => x.type === 'ignore').length;
    const summary = `在服务器上执行 manage.sh ams-tidy：${n ? `拆分 / 重新编号 ${n} 条` : ''}${n && k ? '，' : ''}${k ? `${k} 条标记保留` : ''}`;
    try {
      if (db.prepare("SELECT 1 FROM pragma_table_info('audit_log') WHERE name = 'module'").get()) {
        db.prepare(`INSERT INTO audit_log (user_id, action, detail, ip, created_at, module, op, target, summary, result)
          VALUES (NULL, 'ams_tidy', ?, 'manage.sh', ?, '系统', '资产盘点数据整理', '资产盘点', ?, 'ok')`)
          .run(`keys=${result.keys.join(',')}`, new Date().toISOString(), summary);
      } else {
        db.prepare(`INSERT INTO audit_log (user_id, action, detail, ip, created_at) VALUES (NULL, 'ams_tidy', ?, 'manage.sh', ?)`)
          .run(summary, new Date().toISOString());
      }
    } catch { /* 日志写不进不影响整理结果 */ }
  }
  return result;
}

function printResult(res) {
  if (!res) { console.log('  ✗ 没有完成，数据没有改动'); process.exit(1); }
  if (res.fatal) { console.log(`  ✗ ${res.fatal}`); process.exit(1); }
  const { r } = res;
  r.errors.forEach(x => console.log(`  ✗ ${x.code || x.id}：${x.msg}`));
  if (!res.written) { console.log('  没有需要改动的数据。'); return; }
  const rows = r.rows;
  const sp = rows.filter(x => x.type === 'split'), rc = rows.filter(x => x.type === 'recode'), ig = rows.filter(x => x.type === 'ignore');
  const tk = rows.filter(x => x.type === 'task');
  if (sp.length) {
    console.log(`  ✓ 拆分：${new Set(sp.map(x => x.from)).size} 条拆成 ${sp.length} 条`);
    sp.filter(x => x.k > 1).forEach(x => console.log(`      ${x.from} → 新 ${x.code}（部门资产编号 ${x.deptAssetCode}，第 ${x.k}/${x.n} 台${x.sn ? '，SN ' + x.sn : '，SN 待补'}）`));
  }
  if (rc.length) {
    console.log(`  ✓ 重新编号：${rc.length} 条`);
    rc.forEach(x => console.log(`      ${x.from} → ${x.code}（${x.category}，${[x.site, x.holder].filter(Boolean).join(' · ')}）`));
  }
  if (ig.length) console.log(`  ✓ 保持原样、以后不再提示：${ig.map(x => x.code).join('、')}`);
  if (tk.length) console.log(`  ✓ 盘点任务同步：${tk.map(x => `${x.task}（${x.code}：${x.note}）`).join('；')}`);
  if (sp.length || rc.length) {
    const dir = path.join(cfg.dataDir, 'ams-tidy');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const f = path.join(dir, `labels-${stamp}.csv`);
    fs.writeFileSync(f, TIDY.csv(rows));
    console.log(`CSV:${f}`);
  }
}

/* ---------- 入口 ---------- */
const { data, bad } = readAll();
if (bad.length) console.log(`  ⚠ 这几份数据解析不了，按空的处理：${bad.join('、')}`);
const found = TIDY.detect(data);
const auto = autoAct(found);

if (has('--count')) { console.log(String(summaryLine(found, auto).n)); process.exit(0); }

const picking = ['--recode', '--split', '--keep'].some(has);
if (has('--fix') || picking) {
  if (!has('--yes')) { console.log('缺少 --yes：真正修改数据需要加 --yes（先不加参数运行一次看看修正计划）'); process.exit(1); }
  if (picking) {
    const { miss } = pickAct(found, data);
    if (miss.length) { console.log(`  ✗ 这些编号不在问题清单里（或已经处理过）：${miss.join('、')}`); process.exit(1); }
  }
  const res = commit(picking ? (f, d) => pickAct(f, d).act : f => autoAct(f));
  printResult(res);
  process.exit(0);
}

// 默认：只读检查 + 修正计划
const dry = TIDY.apply(data, auto, env());
console.log(report(found, dry.fatal ? { rows: [] } : dry, data));
const writers = recentWriters();
console.log('');
if (writers.length) {
  console.log(`四、最近 15 分钟有 ${writers.length} 台电脑改过资产盘点数据（最后一次 ${writers.map(w => new Date(Date.parse(w.at) + 8 * 3600e3).toISOString().slice(11, 19)).sort().pop()}）`);
  console.log('    修正前请让大家先关掉资产盘点页面：正在编辑、还没保存的那一条会被覆盖');
} else {
  console.log('四、最近 15 分钟没有电脑改过资产盘点数据');
}
const s = summaryLine(found, auto);
console.log('');
console.log(`合计：可以自动修正 ${s.n} 条${s.manual ? `；需要人工处理 ${s.manual} 条（标着 ✗ / ⚠ 的，不会自动改）` : ''}`);
if (dry.fatal) console.log(`  ✗ ${dry.fatal}`);
