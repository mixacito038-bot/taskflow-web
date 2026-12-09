'use strict';
/* 科室树：每个科室可以有一个上级科室（depts.parent_id），层数不限，不允许成环。
   - 护士长绑了某个科室 = 也管它的全部下属科室（以后新建的下属也自动包含，不用改账号）；巡检员不继承，逐个分配
   - 统计、月报可以按「某科室 + 全部下属」合计
   科室数量很少（几十个），每次现查现算，不做缓存，改了上级科室立刻生效。 */
const { getDb } = require('../db/connection');

function childrenMap(db = getDb()) {
  const rows = db.prepare('SELECT id, parent_id FROM depts').all();
  const ids = new Set(rows.map(r => r.id));
  const cm = new Map();
  for (const r of rows) {
    if (r.parent_id == null || !ids.has(r.parent_id)) continue;   // 上级被删了的当作顶层
    if (!cm.has(r.parent_id)) cm.set(r.parent_id, []);
    cm.get(r.parent_id).push(r.id);
  }
  return cm;
}
/* ids 及其全部下属（去重，原顺序在前） */
function expand(ids, db = getDb()) {
  const cm = childrenMap(db);
  const out = [], seen = new Set();
  for (const i of ids.map(Number)) if (!seen.has(i)) { seen.add(i); out.push(i); }
  for (let k = 0; k < out.length; k++) {
    for (const c of cm.get(out[k]) || []) if (!seen.has(c)) { seen.add(c); out.push(c); }
  }
  return out;
}
/* 全部下属（不含自己） */
const descendants = (id, db = getDb()) => expand([id], db).slice(1);
/* 把 id 的上级设成 parentId 会不会成环（含设成自己） */
function wouldCycle(id, parentId, db = getDb()) {
  if (parentId == null) return false;
  return +parentId === +id || descendants(id, db).includes(+parentId);
}
/* 有没有下属 */
const hasChildren = (id, db = getDb()) => !!db.prepare('SELECT 1 FROM depts WHERE parent_id = ? LIMIT 1').get(+id);

module.exports = { childrenMap, expand, descendants, wouldCycle, hasChildren };
