'use strict';
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { getDb } = require('../db/connection');
const { E } = require('../plugins/error');
const authSvc = require('../services/auth.service');
const importSvc = require('../services/import.service');
const accountSvc = require('../services/account.service');
const oplog = require('../services/oplog.service');
const { fmt: F } = oplog;
/* 操作日志里比较改前改后用的字段（中文名 + 怎么显示） */
const USER_F = [['username', '登录账号'], ['displayName', '姓名'], ['role', '角色', F.role], ['deptIds', '科室', F.depts], ['status', '状态', F.onoff]];
const DEPT_F = [['name', '名称'], ['parentId', '上级科室', F.dept], ['code', '编码'], ['sort', '排序'], ['status', '状态', F.onoff]];
const DEV_F = [['deptId', '科室', F.dept], ['catName', '品类'], ['code', '编码'], ['name', '名称'], ['model', '型号'], ['location', '位置'],
  ['status', '状态', F.devStatus], ['sort', '排序'], ['expiryDate', '有效期'], ['expiryNote', '有效期说明'], ['remindDays', '提前提醒天数'], ['serial', '序列号']];
const MEMBER_F = [['name', '姓名'], ['title', '职务'], ['status', '状态', F.onoff], ['sort', '排序']];
const listOf = (l, label, max = 50) => l.slice(0, max).map(label).join('、') + (l.length > max ? ` 等 ${l.length} 个` : '');
const exportSvc = require('../services/export.service');
const expirySvc = require('../services/expiry.service');
const P = require('../services/period.service');
const DC = require('../services/device-code');
const startSvc = require('../services/start.service');
const deptTree = require('../services/dept-tree.service');
const workSvc = require('../services/workday.service');
const W = require('../services/workday-core');

const nowIso = () => new Date().toISOString();
const ROLES = ['inspector', 'dept', 'equip', 'admin'];
/* 设备状态只认这四个值。以前任意字符串都收（如「正常」）：设备照样出现在台账里，
   却被巡检清单和有效期提醒（只认 in_use）永久排除，过期了也没人知道 */
const DEVICE_STATUS = ['in_use', 'repair', 'retired', 'scrapped'];
function devStatus(v, fallback) {
  if (v == null || v === '') return fallback;
  if (!DEVICE_STATUS.includes(v)) throw E.badInput(`设备状态「${v}」系统不认识，请在「状态」里重新选择：在用 / 维修中 / 已停用 / 已报废`);
  return v;
}
/* 批量操作的 id 列表：非空、最多 2000 个、正整数，去重 */
function batchIds(list, what) {
  if (!Array.isArray(list) || !list.length) throw E.badInput(`请先勾选${what}`);
  if (list.length > 2000) throw E.badInput('一次最多处理 2000 个');
  const ids = [...new Set(list.map(Number))];
  if (ids.some(n => !Number.isInteger(n) || n <= 0)) throw E.badInput(`${what} id 不正确`);
  return ids;
}
/* 排序号：留空沿用原值；非整数报 400（以前 'abc' 变成 NaN 撞 NOT NULL，返回 500） */
function sortOf(v, fallback) {
  if (v == null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || Math.abs(n) > 1e6) throw E.badInput('排序号必须是整数');
  return n;
}
/* 必填文本：去首尾空白后不能为空；不传沿用原值 */
function reqText(v, fallback, label, max = 100) {
  if (v == null) return fallback;
  const t = String(v).trim();
  if (!t) throw E.badInput(`${label}不能为空`);
  if (t.length > max) throw E.badInput(`${label}最多 ${max} 个字`);
  return t;
}
/* 设备编码（必填）/ 序列号（选填）：「无」「-」「、」等统一成「/」（= 没有，可以重复）；不传沿用原值 */
function devCode(v, fallback) {
  if (v == null) return fallback;
  const t = DC.normNone(v);
  if (!t) throw E.badInput('设备编码不能为空；没有编码的填「/」');
  if (t.length > 60) throw E.badInput('设备编码最多 60 个字');
  return t;
}
function devSerial(v, fallback) {
  if (v == null) return fallback;
  const t = DC.normNone(v);
  if (t.length > 60) throw E.badInput('序列号最多 60 个字');
  return t;
}

function userJsonRow(db, u) {
  const deptIds = db.prepare('SELECT dept_id FROM user_depts WHERE user_id = ? ORDER BY dept_id').all(u.id).map(r => String(r.dept_id));
  const frozenSec = authSvc.frozenRemain(u);
  return { id: String(u.id), username: u.username, displayName: u.display_name, role: u.role,
    status: u.status, deptIds, mustChange: !!u.must_change, createdAt: u.created_at,
    // 冻结状态要让管理员看得见、能解：以前列表里看不出谁被冻结了，只能干等或重置密码
    frozenUntil: frozenSec > 0 ? u.frozen_until : null, frozenSec };
}
const deptJson = d => ({ id: String(d.id), name: d.name, parentId: d.parent_id != null ? String(d.parent_id) : '', code: d.code, sort: d.sort, status: d.status });
/* 有效期入参归一化：空串=不适用；日期非法直接报错，避免脏数据静默入库 */
function normExpiry(b, old) {
  const cur = old || {};
  const date = b.expiryDate != null ? String(b.expiryDate).trim() : (cur.expiry_date || '');
  if (date && !expirySvc.isDate(date)) throw E.badInput('有效期日期格式应为 YYYY-MM-DD 且必须是真实存在的日期');
  /* 年份区间：往前挡 <input type="date"> 年份框只输两位（0026-03-15）这类误输入，
     往后挡 2026 手滑成 2062 —— 后者日期合法但会让设备从所有提醒里彻底消失，更危险 */
  if (date && !expirySvc.inRange(date)) {
    throw E.badInput(`有效期年份不合常理（应在 ${expirySvc.MIN_YEAR} 年至今后 ${expirySvc.MAX_AHEAD_YEARS} 年之间），请检查是否录错年份`);
  }
  const note = b.expiryNote != null ? String(b.expiryNote).trim().slice(0, 60) : (cur.expiry_note || '');
  const days = b.remindDays != null ? Math.trunc(+b.remindDays) : (cur.remind_days || 0);
  if (!Number.isFinite(days) || days < 0) throw E.badInput('提醒提前天数必须是 0 或正整数');
  if (b.remindDays != null && !Number.isInteger(+b.remindDays)) throw E.badInput('提醒提前天数必须是整数');
  if (days > 365) throw E.badInput('提醒提前天数最多 365 天');
  return { date, note, days };
}

const deviceJson = v => ({ id: String(v.id), deptId: String(v.dept_id), catName: v.cat_name,
  code: v.code, name: v.name, model: v.model, location: v.location, status: v.status, sort: v.sort,
  expiryDate: v.expiry_date || '', expiryNote: v.expiry_note || '', remindDays: v.remind_days || 0,
  serial: v.serial || '' });
const memberJson = m => ({ id: String(m.id), deptId: String(m.dept_id), name: m.name, title: m.title,
  status: m.status, sort: m.sort });

function setUserDepts(db, userId, deptIds) {
  db.prepare('DELETE FROM user_depts WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT OR IGNORE INTO user_depts (user_id, dept_id) VALUES (?, ?)');
  for (const id of deptIds) {
    if (!db.prepare('SELECT 1 FROM depts WHERE id = ?').get(+id)) throw E.badInput(`科室 ${id} 不存在`);
    ins.run(userId, +id);
  }
}

module.exports = async function adminRoutes(app) {
  await app.register(require('@fastify/multipart'), { limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

  const guard = [app.auth, app.requireRole('equip', 'admin')];
  const adminOnly = [app.auth, app.requireRole('admin')];
  /* 科室后台：护士长账号也能登录电脑后台，只看、只管本科室的设备和签字人名单。
     下面用 deptGuard 的接口，每次读写都按 scopeIds 卡住科室；账号、科室、作废签字、操作日志等仍只给设备科（guard） */
  const deptGuard = [app.auth, app.requireRole('dept', 'equip', 'admin')];
  const scopeIds = user => app.visibleDeptIds(user);           // null = 全院
  const inScope = (user, deptId) => { const ids = scopeIds(user); return ids == null || ids.includes(+deptId); };
  const needScope = (user, deptId, msg) => { if (!inScope(user, deptId)) throw E.forbidden(msg || '只能管理本科室的数据；别的科室请联系设备科'); };
  const db = () => getDb();

  /* ---------- 用户 ----------
     设备科可以管理巡检员、护士长、设备科账号；「管理员」账号的创建、修改、重置密码，
     以及授予管理员权限，只能由管理员操作——否则设备科能把自己改成管理员，
     或重置管理员密码直接接管管理员账号。 */
  const assertDeptsExist = ids => {
    for (const id of ids) if (!db().prepare('SELECT 1 FROM depts WHERE id = ?').get(id)) throw E.badInput(`科室 ${id} 不存在`);
  };
  const activeAdminsExcept = id => db().prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND status = 'on' AND id <> ?").get(id).c;

  app.get('/api/admin/users', { preHandler: guard }, async () =>
    db().prepare('SELECT * FROM users ORDER BY id').all().map(u => userJsonRow(db(), u)));

  app.post('/api/admin/users', { preHandler: guard }, async req => {
    const { password, displayName, role, deptIds } = req.body || {};
    const username = accountSvc.normUsername(req.body?.username);
    if (!password || String(password).length < 6) throw E.badInput('密码至少 6 位');
    if (!ROLES.includes(role)) throw E.badInput('role 不正确');
    if (role === 'admin' && req.user.role !== 'admin') throw E.forbidden('只有管理员可以创建管理员账号');
    const list = (Array.isArray(deptIds) ? deptIds : []).map(Number);
    if (role === 'dept' && !list.length) throw E.badInput('护士长账号至少要指定 1 个科室（绑了上级科室自动包含它的下属科室）');
    assertDeptsExist(list);
    const taken = accountSvc.usernameTaken(db(), username);
    if (taken) throw E.conflict(accountSvc.takenMessage(taken));
    if (displayName != null && String(displayName).trim().length > 50) throw E.badInput('姓名最多 50 个字');
    const id = db().transaction(() => {
      const uid = db().prepare(`INSERT INTO users (username, password_hash, display_name, role, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(username, bcrypt.hashSync(String(password), 10), String(displayName || '').trim() || username, role, nowIso(), nowIso())
        .lastInsertRowid;
      setUserDepts(db(), uid, list);
      return uid;
    })();
    const created = userJsonRow(db(), db().prepare('SELECT * FROM users WHERE id = ?').get(id));
    oplog.write({ req, action: 'user_create', target: `账号 ${username}（${created.displayName}）`,
      summary: `新建账号：${F.role(role)}${list.length ? '，科室 ' + F.depts(list) : ''}`,
      changes: oplog.diff(null, created, USER_F), detail: `id=${id} username=${username} role=${role}` });
    return created;
  });

  app.patch('/api/admin/users/:id', { preHandler: guard }, async req => {
    const u = db().prepare('SELECT * FROM users WHERE id = ?').get(+req.params.id);
    if (!u) throw E.notFound('用户不存在');
    const before = userJsonRow(db(), u);
    const b = req.body || {};
    const isAdmin = req.user.role === 'admin';
    if (u.role === 'admin' && !isAdmin) throw E.forbidden('管理员账号只能由管理员修改');
    if (b.role === 'admin' && !isAdmin) throw E.forbidden('只有管理员可以授予管理员权限');
    if (b.role != null && !ROLES.includes(b.role)) throw E.badInput('role 不正确');
    if (b.status != null && !['on', 'off'].includes(b.status)) throw E.badInput('status 不正确');
    if (b.displayName != null && !String(b.displayName).trim()) throw E.badInput('显示名不能为空');
    if (b.displayName != null && String(b.displayName).trim().length > 50) throw E.badInput('姓名最多 50 个字');
    /* 登录账号可以改：规则和新建一样，不能和别的账号重复（不区分大小写）。
       历史记录、签字都按账号 id 关联，改账号名不影响它们；登录状态也保留 */
    const nextUsername = b.username != null ? accountSvc.normUsername(b.username) : u.username;
    if (nextUsername !== u.username) {
      const taken = accountSvc.usernameTaken(db(), nextUsername, u.id);
      if (taken) throw E.conflict(accountSvc.takenMessage(taken));
    }
    const nextRole = b.role != null ? b.role : u.role;
    const nextDepts = Array.isArray(b.deptIds) ? b.deptIds.map(Number)
      : db().prepare('SELECT dept_id FROM user_depts WHERE user_id = ?').all(u.id).map(r => r.dept_id);
    // 护士长可以管多个科室（绑上级科室自动包含下属），但不能一个都没有
    if (nextRole === 'dept' && !nextDepts.length) throw E.badInput('护士长账号至少要指定 1 个科室（绑了上级科室自动包含它的下属科室）');
    if (Array.isArray(b.deptIds)) assertDeptsExist(nextDepts);
    // 不能把自己锁在门外，也不能让系统没有可用的管理员
    if (u.id === req.user.id && b.status === 'off') throw E.badInput('不能停用自己正在使用的账号');
    if (u.id === req.user.id && b.role != null && b.role !== u.role) throw E.badInput('不能修改自己的角色');
    if (u.role === 'admin' && (b.status === 'off' || (b.role != null && b.role !== 'admin')) && !activeAdminsExcept(u.id)) {
      throw E.badInput('系统至少要保留一个启用的管理员账号');
    }
    db().transaction(() => {
      if (nextUsername !== u.username) db().prepare('UPDATE users SET username = ?, updated_at = ? WHERE id = ?').run(nextUsername, nowIso(), u.id);
      if (b.displayName != null) db().prepare('UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?').run(String(b.displayName).trim(), nowIso(), u.id);
      if (b.role != null) db().prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?').run(b.role, nowIso(), u.id);
      if (Array.isArray(b.deptIds)) setUserDepts(db(), u.id, nextDepts);
      if (b.status != null) {
        db().prepare('UPDATE users SET status = ?, updated_at = ? WHERE id = ?').run(b.status, nowIso(), u.id);
        if (b.status === 'off') authSvc.revokeAllTokens(u.id); // 禁用即吊销全部 refreshToken
      }
    })();
    const after = userJsonRow(db(), db().prepare('SELECT * FROM users WHERE id = ?').get(u.id));
    const changes = oplog.diff(before, after, USER_F);
    if (changes.length) {
      const onlyStatus = changes.length === 1 && changes[0].f === '状态';
      oplog.write({ req, action: onlyStatus ? (after.status === 'off' ? 'user_disable' : 'user_enable') : 'user_patch',
        module: '账号', op: onlyStatus ? (after.status === 'off' ? '停用' : '启用') : '修改',
        target: `账号 ${after.username}（${after.displayName}）`,
        summary: onlyStatus ? (after.status === 'off' ? '停用账号，它的登录已全部注销' : '重新启用账号')
          : '修改了 ' + changes.map(c => c.f).join('、'),
        changes, detail: `id=${u.id}` });
    }
    return after;
  });

  app.post('/api/admin/users/:id/reset-password', { preHandler: guard }, async req => {
    const u = db().prepare('SELECT * FROM users WHERE id = ?').get(+req.params.id);
    if (!u) throw E.notFound('用户不存在');
    if (u.role === 'admin' && req.user.role !== 'admin') throw E.forbidden('管理员账号的密码只能由管理员重置');
    const password = crypto.randomBytes(6).toString('base64url');
    db().prepare(`UPDATE users SET password_hash = ?, must_change = 1, fail_count = 0, freeze_level = 0,
      frozen_until = NULL, updated_at = ? WHERE id = ?`).run(bcrypt.hashSync(password, 10), nowIso(), u.id);
    // 重置密码 = 让旧会话全部失效：怀疑密码泄露才去重置，对方的登录不能还继续有效
    authSvc.revokeAllTokens(u.id);
    oplog.write({ req, action: 'user_reset_password', target: oplog.userLabel(u),
      summary: '重置密码（生成一次性密码，本人首次登录必须改密；原来的登录全部注销）', detail: `id=${u.id}` });
    return { password };
  });

  /* 删除账号：不能删自己；管理员账号只有管理员能删，且至少保留一个启用的管理员；
     还有有效签字的账号不能删（删了签字就追溯不到人），返回 409 和原因；作废后可删 */
  app.delete('/api/admin/users/:id', { preHandler: guard }, async req => {
    const u = db().prepare('SELECT * FROM users WHERE id = ?').get(+req.params.id);
    if (!u) throw E.notFound('账号不存在，可能已被删除，请刷新页面');
    if (u.id === req.user.id) throw E.badInput('不能删除自己正在使用的账号');
    if (u.role === 'admin' && req.user.role !== 'admin') throw E.forbidden('管理员账号只能由管理员删除');
    if (u.role === 'admin' && u.status === 'on' && !activeAdminsExcept(u.id)) throw E.badInput('系统至少要保留一个启用的管理员账号');
    const why = accountSvc.deleteBlock(db(), u.id);
    if (why) throw E.conflict(why);
    const snap = userJsonRow(db(), u);
    db().transaction(() => {
      authSvc.revokeAllTokens(u.id);
      accountSvc.detachRecords(db(), u.id);
      db().prepare('DELETE FROM users WHERE id = ?').run(u.id); // 科室关联、登录凭证、设备登录记录随之删除（ON DELETE CASCADE）
    })();
    oplog.write({ req, action: 'user_delete', target: oplog.userLabel(u),
      summary: `删除账号（${F.role(u.role)}${snap.deptIds.length ? '，科室 ' + F.depts(snap.deptIds) : ''}）`,
      changes: oplog.diff(snap, null, USER_F), detail: `id=${u.id} username=${u.username} name=${u.display_name} role=${u.role}` });
    return { ok: true };
  });

  /* 这个账号名下还有效的签字（删除弹窗里列出来，可以就地作废）：月签、周签、日签，按作废顺序排 */
  app.get('/api/admin/users/:id/signs', { preHandler: guard }, async req => {
    const u = db().prepare('SELECT id FROM users WHERE id = ?').get(+req.params.id);
    if (!u) throw E.notFound('账号不存在，可能已被删除，请刷新页面');
    return accountSvc.validSigns(db(), u.id);
  });

  /* 账号批量导入：模板 / 导入（只新增；整张表先检查，有一行不对就一个都不导入） */
  app.get('/api/admin/users/import-template', { preHandler: guard }, async (req, reply) => {
    const buf = await accountSvc.templateXlsx();
    reply.header('Content-Disposition', 'attachment; filename="accounts-template.xlsx"')
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return reply.send(buf);
  });

  app.post('/api/admin/users/import', { preHandler: guard }, async req => {
    const file = await req.file();
    if (!file) throw E.badInput('缺少上传文件');
    const out = await accountSvc.importAccounts(await file.toBuffer());
    oplog.write({ req, action: 'users_import', target: `文件 ${file.filename || ''}`.trim(),
      result: out.created ? 'ok' : 'fail',
      summary: out.created ? `批量导入 ${out.created} 个账号：${listOf(out.accounts, a => `${a.username}（${a.displayName}）`)}`
        : `表里有 ${out.errors.length} 行不符合要求，一个都没有导入`,
      detail: `created=${out.created} errors=${out.errors.length}` });
    return out;
  });

  /* 解冻：密码连错被冻结的账号，确认是本人后直接解除（不改密码）；冻结轮次一并清零 */
  app.post('/api/admin/users/:id/unfreeze', { preHandler: guard }, async req => {
    const u = db().prepare('SELECT * FROM users WHERE id = ?').get(+req.params.id);
    if (!u) throw E.notFound('用户不存在');
    if (u.role === 'admin' && req.user.role !== 'admin') throw E.forbidden('管理员账号只能由管理员解冻');
    db().prepare('UPDATE users SET fail_count = 0, freeze_level = 0, frozen_until = NULL, updated_at = ? WHERE id = ?')
      .run(nowIso(), u.id);
    oplog.write({ req, action: 'user_unfreeze', target: oplog.userLabel(u), summary: '解除密码连错冻结（密码不变）', detail: `id=${u.id}` });
    return userJsonRow(db(), db().prepare('SELECT * FROM users WHERE id = ?').get(u.id));
  });

  /* ---------- 科室 ---------- */
  /* 上级科室：不传 = 不改；空 = 顶层；必须是已有科室、不能是自己或自己的下属（成环） */
  function parentOf(v, selfId, old) {
    if (v === undefined) return old ?? null;
    if (v === null || v === '' || v === 0 || v === '0') return null;
    const pid = +v;
    if (!Number.isInteger(pid) || pid <= 0 || !db().prepare('SELECT 1 FROM depts WHERE id = ?').get(pid)) throw E.badInput('上级科室不存在');
    if (selfId != null && deptTree.wouldCycle(selfId, pid)) throw E.badInput('不能把自己或自己的下属科室设成上级科室');
    return pid;
  }
  app.get('/api/admin/depts', { preHandler: guard }, async () => {
    const rows = db().prepare('SELECT * FROM depts ORDER BY sort, id').all();
    const info = workSvc.infos(rows.map(r => r.id));
    const t = P.today();
    return rows.map(r => {
      const i = info.get(r.id);
      const next = i.modes.find(m => m.from > t);   // 以后某天起才生效的改动
      return { ...deptJson(r), workMode: W.modeOn(i, t), workNext: next ? { from: next.from, mode: next.mode } : null };
    });
  });

  app.post('/api/admin/depts', { preHandler: guard }, async req => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) throw E.badInput('缺少科室名称');
    if (db().prepare('SELECT 1 FROM depts WHERE name = ?').get(name)) throw E.conflict('科室名称已存在');
    const parent = parentOf(b.parentId, null, null);
    const id = db().prepare('INSERT INTO depts (name, code, sort, status, created_at, parent_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, String(b.code || '').trim(), sortOf(b.sort, 0), b.status === 'off' ? 'off' : 'on', nowIso(), parent).lastInsertRowid;
    const created = deptJson(db().prepare('SELECT * FROM depts WHERE id = ?').get(id));
    oplog.write({ req, action: 'dept_create', target: `科室 ${name}`, summary: '新建科室', changes: oplog.diff(null, created, DEPT_F), detail: `id=${id}` });
    return created;
  });

  app.patch('/api/admin/depts/:id', { preHandler: guard }, async req => {
    const d = db().prepare('SELECT * FROM depts WHERE id = ?').get(+req.params.id);
    if (!d) throw E.notFound('科室不存在');
    const b = req.body || {};
    const name = b.name != null ? String(b.name).trim() : d.name;
    if (!name) throw E.badInput('科室名称不能为空');
    if (name !== d.name && db().prepare('SELECT 1 FROM depts WHERE name = ?').get(name)) throw E.conflict('科室名称已存在');
    if (b.status != null && !['on', 'off'].includes(b.status)) throw E.badInput('status 不正确');
    const parent = parentOf(b.parentId, d.id, d.parent_id);
    db().prepare('UPDATE depts SET name = ?, code = ?, sort = ?, status = ?, parent_id = ? WHERE id = ?')
      .run(name, String(b.code ?? d.code).trim(), sortOf(b.sort, d.sort), b.status || d.status, parent, d.id);
    const after = deptJson(db().prepare('SELECT * FROM depts WHERE id = ?').get(d.id));
    const changes = oplog.diff(deptJson(d), after, DEPT_F);
    if (changes.length) {
      const onlyStatus = changes.length === 1 && changes[0].f === '状态';
      oplog.write({ req, action: onlyStatus ? (after.status === 'off' ? 'dept_disable' : 'dept_enable') : 'dept_patch',
        target: `科室 ${after.name}`, summary: onlyStatus ? (after.status === 'off' ? '停用科室' : '启用科室') : '修改了 ' + changes.map(c => c.f).join('、'),
        changes, detail: `id=${d.id} name=${name}` });
    }
    return after;
  });

  /* 科室能不能删：能删返回 null，不能删返回原因（单个删除和批量删除共用） */
  function deptDeleteBlock(id) {
    if (db().prepare('SELECT 1 FROM records WHERE dept_id = ? LIMIT 1').get(id)
      || db().prepare('SELECT 1 FROM week_signs WHERE dept_id = ? LIMIT 1').get(id)
      || db().prepare('SELECT 1 FROM month_signs WHERE dept_id = ? LIMIT 1').get(id)) {
      return '该科室已有巡检或签字记录，禁止删除，请改为停用';
    }
    /* 有下属科室的不能删：删了下属就没了上级，统计合计、护士长范围都会跟着变 */
    const child = db().prepare('SELECT name FROM depts WHERE parent_id = ? LIMIT 1').get(id);
    if (child) return `该科室下面还有下属科室「${child.name}」等，请先把下属科室改到别的上级（或改成顶层）再删除`;
    /* 只绑了这一个科室的护士长：删了科室它就变成「没有科室的护士长」，登录后什么都看不到（绑了多个科室的不受影响） */
    const nurse = db().prepare(`SELECT u.username, u.display_name FROM users u JOIN user_depts ud ON ud.user_id = u.id
      WHERE ud.dept_id = ? AND u.role = 'dept'
        AND NOT EXISTS (SELECT 1 FROM user_depts o WHERE o.user_id = u.id AND o.dept_id <> ud.dept_id) LIMIT 1`).get(id);
    if (nurse) return `护士长账号「${nurse.display_name}（${nurse.username}）」属于该科室，请先把它改到别的科室或停用后再删除`;
    /* 设备可以在科室之间调拨，所以"本科室没有巡检记录"不等于"本科室的设备没被巡检过"。
       漏了这一检查，删除时会撞 record_items 的外键约束，事务回滚后用户只拿到一条没有信息量的 500。 */
    const used = db().prepare(`SELECT v.code, v.name FROM devices v
      WHERE v.dept_id = ? AND EXISTS (SELECT 1 FROM record_items i WHERE i.device_id = v.id) LIMIT 1`).get(id);
    if (used) return `该科室的设备「${DC.devLabel(used)}」已有巡检记录（可能是从别的科室调拨过来的），禁止删除，请改为停用`;
    return null;
  }
  /* 删除科室：连同它下面的签字人名单、（没巡检过的）设备、账号的科室关联 */
  function deleteDept(id) {
    db().prepare('DELETE FROM dept_schedules WHERE dept_id = ?').run(id);   // 巡检日规则、休息日安排（迁移 011）
    db().prepare('DELETE FROM dept_day_marks WHERE dept_id = ?').run(id);
    db().prepare('DELETE FROM members WHERE dept_id = ?').run(id);
    db().prepare('DELETE FROM devices WHERE dept_id = ?').run(id);
    db().prepare('DELETE FROM user_depts WHERE dept_id = ?').run(id);
    db().prepare('DELETE FROM depts WHERE id = ?').run(id);
  }

  app.delete('/api/admin/depts/:id', { preHandler: guard }, async req => {
    const id = +req.params.id;
    const old = db().prepare('SELECT * FROM depts WHERE id = ?').get(id);
    if (!old) throw E.notFound('科室不存在');
    const why = deptDeleteBlock(id);
    if (why) throw E.conflict(why);
    db().transaction(() => deleteDept(id))();
    oplog.write({ req, action: 'dept_delete', target: `科室 ${old.name}`, summary: '删除科室（连同它下面没巡检过的设备、签字人名单）',
      changes: oplog.diff(deptJson(old), null, DEPT_F), detail: `id=${id}` });
    return { ok: true };
  });

  /* 科室导入模板 / 导入（按科室名称新增或更新） */
  app.get('/api/admin/depts/import-template', { preHandler: guard }, async (req, reply) => {
    const buf = await exportSvc.deptTemplateXlsx();
    reply.header('Content-Disposition', 'attachment; filename="depts-template.xlsx"')
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return reply.send(buf);
  });

  app.post('/api/admin/depts/import', { preHandler: guard }, async req => {
    const file = await req.file();
    if (!file) throw E.badInput('缺少上传文件');
    const out = await importSvc.importDepts(await file.toBuffer());
    oplog.write({ req, action: 'depts_import', target: `文件 ${file.filename || ''}`.trim(), result: out.created || out.updated ? 'ok' : 'fail',
      summary: `Excel 导入科室：新增 ${out.created} 个、更新 ${out.updated} 个、失败 ${out.errors.length} 行`,
      detail: `created=${out.created} updated=${out.updated} errors=${out.errors.length}` });
    return out;
  });

  /* 批量处理科室：body { ids:[...], action:'status'|'delete', status?:'on'|'off' }。
     删除同单个删除的规则：用过的（有巡检/签字记录、有护士长账号、设备被巡检过）不删，列在 blocked 里并写明原因 */
  app.post('/api/admin/depts/batch', { preHandler: guard }, async req => {
    const b = req.body || {};
    const ids = batchIds(b.ids, '科室');
    if (!['status', 'delete'].includes(b.action)) throw E.badInput('action 只能是 status / delete');
    if (b.action === 'status' && !['on', 'off'].includes(b.status)) throw E.badInput('请选择要改成的状态（启用 / 停用）');
    const get = db().prepare('SELECT id, name FROM depts WHERE id = ?');
    const out = { updated: [], deleted: [], blocked: [], missing: [] };
    db().transaction(() => {
      for (const id of ids) {
        const d = get.get(id);
        if (!d) { out.missing.push(String(id)); continue; }
        const one = { id: String(d.id), name: d.name };
        if (b.action === 'status') {
          db().prepare('UPDATE depts SET status = ? WHERE id = ?').run(b.status, id);
          out.updated.push(one);
          continue;
        }
        const why = deptDeleteBlock(id);
        if (why) { out.blocked.push({ ...one, reason: why }); continue; }
        deleteDept(id);
        out.deleted.push(one);
      }
    })();
    const names = l => listOf(l, x => x.name, 100);
    if (out.updated.length) oplog.write({ req, action: 'dept_batch_status', target: `${out.updated.length} 个科室`,
      summary: `批量${F.onoff(b.status)}：${names(out.updated)}`, detail: `status=${b.status} n=${out.updated.length} names=${names(out.updated)}` });
    if (out.deleted.length) oplog.write({ req, action: 'dept_batch_delete', target: `${out.deleted.length} 个科室`,
      summary: `批量删除：${names(out.deleted)}${out.blocked.length ? `；另有 ${out.blocked.length} 个用过的没删` : ''}`, detail: `n=${out.deleted.length} names=${names(out.deleted)}` });
    return out;
  });

  /* ---------- 系统设置：巡检起算日 ----------
     设备早就录进系统、真正开始巡检是后来某个周一：设成那天，以前的日子、周、月不再提醒、不算缺签，
     那个月的月签也只要求起算日以后的周。护士长能看（首页显示），只有设备科能改。 */
  app.get('/api/admin/settings', { preHandler: deptGuard }, async () => ({ inspectStart: startSvc.inspectStart() }));
  app.put('/api/admin/settings/inspect-start', { preHandler: guard }, async req => {
    const c = startSvc.checkInspectStart((req.body || {}).date);
    if (!c.ok) throw E.badInput(c.message);
    const before = startSvc.inspectStart();
    startSvc.setSetting('inspect_start', c.value, req.user.id);
    oplog.write({ req, action: 'setting_inspect_start', target: '巡检起算日',
      summary: c.value ? `巡检起算日设为 ${c.value}：这天以前的日子、周、月不再提醒、不算缺签` : '清除巡检起算日：按各科室建立日（或最早的巡检记录）算',
      changes: before === c.value ? [] : [{ f: '巡检起算日', from: before || '（不限）', to: c.value || '（不限）' }],
      detail: `inspect_start=${c.value || ''}` });
    return { inspectStart: c.value };
  });

  /* ---------- 巡检日与休息日（迁移 011） ----------
     科室巡检日规则（每天 / 工作日）和全院工作日历只有设备科能改；某一天安排休息 / 上班，护士长也能改（只限自己的科室）。
     改动不能让已经周签 / 月签的周变成缺签（workday.service 里逐天检查）。 */
  app.get('/api/admin/work-calendar', { preHandler: deptGuard }, async () => workSvc.calList());
  app.put('/api/admin/work-calendar', { preHandler: guard }, async req => {
    const r = workSvc.setCalendar(req.user, req.body);
    const kindText = r.kind === 'rest' ? '放假' : r.kind === 'work' ? '调休上班' : '删除';
    const range = r.from === r.to ? r.from : `${r.from} 至 ${r.to}`;
    oplog.write({ req, action: 'work_calendar', target: '工作日历',
      summary: r.kind ? `${range}（${r.days} 天）设为「${r.name} ${kindText}」` : `删除 ${range} 的工作日历安排`,
      detail: `from=${r.from} to=${r.to} kind=${r.kind} name=${r.name}` });
    return { ok: true, ...r, list: workSvc.calList() };
  });
  app.put('/api/admin/depts/:id/schedule', { preHandler: guard }, async req => {
    const r = workSvc.setSchedule(req.user, req.params.id, req.body);
    if (r.changed) {
      oplog.write({ req, action: 'dept_schedule', target: `科室 ${r.dept.name}`,
        summary: `巡检日从 ${r.from} 起改为「${workSvc.modeText(r.mode)}」${r.mode === 'workday' ? '：周末、法定节假日不要求日签，调休上班日要求' : '：每天都要求日签'}`,
        changes: r.oldMode === r.mode ? [] : [{ f: '巡检日', from: workSvc.modeText(r.oldMode), to: workSvc.modeText(r.mode) + `（${r.from} 起）` }],
        detail: `deptId=${r.dept.id} from=${r.from} mode=${r.mode}` });
    }
    return workSvc.getSchedule(r.dept.id);
  });
  /* 某科室某个月每天的安排（后台「休息日安排」月历用）：要不要日签、为什么、谁标的、是否已签 / 已锁定 */
  app.get('/api/admin/workdays', { preHandler: deptGuard }, async req => {
    const deptId = +(req.query.deptId || 0), month = String(req.query.month || '');
    if (!deptId) throw E.badInput('缺少 deptId');
    if (!P.isMonth(month)) throw E.badInput('month 格式必须是 YYYY-MM');
    needScope(req.user, deptId, '只能查看本科室的安排');
    const dept = db().prepare('SELECT * FROM depts WHERE id = ?').get(deptId);
    if (!dept) throw E.notFound('科室不存在');
    const info = workSvc.infoOf(deptId);
    const first = `${month}-01`, last = P.addDay(P.fmt((() => { const d = P.D(first); d.setMonth(d.getMonth() + 1); return d; })()), -1);
    const signed = new Set(db().prepare('SELECT date FROM records WHERE dept_id = ? AND date >= ? AND date <= ? AND sign_at IS NOT NULL')
      .all(deptId, first, last).map(r => r.date));
    const ws = new Set(db().prepare('SELECT week_start FROM week_signs WHERE dept_id = ?').all(deptId).map(r => r.week_start));
    const ms = new Set(db().prepare('SELECT month FROM month_signs WHERE dept_id = ?').all(deptId).map(r => r.month));
    const start = startSvc.deptStart(dept);
    const days = [];
    for (let d = first; d <= last; d = P.addDay(d, 1)) {
      const di = W.dayInfo(info, d);
      days.push({ date: d, weekday: W.weekday(d), due: di.due, why: di.why, label: di.label, note: di.note || '', by: di.by || '',
        mark: info.marks[d] ? info.marks[d].kind : '', cal: info.cal[d] || null, mode: W.modeOn(info, d),
        beforeStart: d < start, signed: signed.has(d), locked: ws.has(P.wkOf(d)) || ms.has(P.signMonthOf(d)) });
    }
    return { deptId: String(deptId), deptName: dept.name, month, start, mode: W.modeOn(info, P.today()), modes: info.modes, days,
      canSchedule: ['equip', 'admin'].includes(req.user.role) };
  });
  app.put('/api/admin/day-marks', { preHandler: deptGuard }, async req => {
    const b = req.body || {};
    const deptId = +(b.deptId || 0);
    if (!deptId) throw E.badInput('缺少 deptId');
    needScope(req.user, deptId, '只能安排本科室的休息日');
    const r = workSvc.setMark(req.user, deptId, String(b.date || ''), b);
    const what = r.kind === 'rest' ? '休息（不要求日签）' : r.kind === 'work' ? '上班（要求日签）' : '恢复默认';
    oplog.write({ req, action: 'day_mark', target: `科室 ${r.dept.name} ${r.date}`,
      summary: `${r.date} 安排为${what}${r.note ? '：' + r.note : ''}`,
      changes: [{ f: r.date, from: r.was.due ? '要求日签' : `不要求（${r.was.label}）`, to: r.now.due ? '要求日签' : `不要求（${r.now.label}）` }],
      detail: `deptId=${r.dept.id} date=${r.date} kind=${r.kind}` });
    return { ok: true, date: r.date, kind: r.kind, due: r.now.due, label: r.now.label };
  });

  /* ---------- 设备台账 ---------- */
  app.get('/api/admin/devices', { preHandler: deptGuard }, async req => {
    const { deptId } = req.query;
    if (deptId) needScope(req.user, deptId, '只能查看本科室的设备');
    const ids = scopeIds(req.user);
    const rows = deptId
      ? db().prepare(`SELECT * FROM devices WHERE dept_id = ? ORDER BY sort, ${DC.SQL_ORDER()}`).all(+deptId)
      : db().prepare(`SELECT * FROM devices ORDER BY dept_id, sort, ${DC.SQL_ORDER()}`).all()
        .filter(v => ids == null || ids.includes(v.dept_id));
    return rows.map(deviceJson);
  });

  /* 编码 / 序列号判重：「/」和空的不判；重了说清楚被哪台设备占用 */
  function assertUnique(code, serial, selfId = 0) {
    if (DC.isReal(code)) { const o = DC.codeOwner(db(), code, selfId); if (o) throw E.conflict(DC.codeTaken(o)); }
    if (DC.isReal(serial)) { const o = DC.serialOwner(db(), serial, selfId); if (o) throw E.conflict(DC.serialTaken(serial, o)); }
  }

  app.post('/api/admin/devices', { preHandler: deptGuard }, async req => {
    const b = req.body || {};
    if (!b.deptId) throw E.badInput('请选择所属科室');
    needScope(req.user, b.deptId, '只能给本科室新增设备');
    const catName = reqText(b.catName ?? '', '', '设备品类', 40);
    const code = devCode(b.code ?? '', '');
    const name = reqText(b.name ?? '', '', '设备名称', 100);
    if (!db().prepare('SELECT 1 FROM depts WHERE id = ?').get(+b.deptId)) throw E.badInput('科室不存在');
    const exp = normExpiry(b);
    const serial = devSerial(b.serial, '');
    assertUnique(code, serial);
    const id = db().prepare(`INSERT INTO devices (dept_id, cat_name, code, name, model, location, status, sort,
      expiry_date, expiry_note, remind_days, serial, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(+b.deptId, catName, code, name, String(b.model || '').trim(),
        String(b.location || '').trim(), devStatus(b.status, 'in_use'), sortOf(b.sort, 0),
        exp.date, exp.note, exp.days, serial, nowIso(), nowIso()).lastInsertRowid;
    const created = deviceJson(db().prepare('SELECT * FROM devices WHERE id = ?').get(id));
    oplog.write({ req, action: 'device_create', target: oplog.deviceLabel(created), summary: `新增设备到 ${F.dept(created.deptId)}`,
      changes: oplog.diff(null, created, DEV_F), detail: `id=${id}` });
    return created;
  });

  app.patch('/api/admin/devices/:id', { preHandler: deptGuard }, async req => {
    const v = db().prepare('SELECT * FROM devices WHERE id = ?').get(+req.params.id);
    if (!v) throw E.notFound('设备不存在');
    needScope(req.user, v.dept_id, '只能修改本科室的设备');
    const b = req.body || {};
    if (b.deptId != null && +b.deptId !== v.dept_id) needScope(req.user, b.deptId, '只能在本科室内管理设备；调拨到别的科室请联系设备科');
    const code = devCode(b.code, v.code);
    const catName = reqText(b.catName, v.cat_name, '设备品类', 40);
    const name = reqText(b.name, v.name, '设备名称', 100);
    if (b.deptId != null && !db().prepare('SELECT 1 FROM depts WHERE id = ?').get(+b.deptId)) throw E.badInput('科室不存在');
    const exp = normExpiry(b, v);
    const deptId = +(b.deptId ?? v.dept_id);
    const serial = devSerial(b.serial, v.serial || '');
    /* 只查改了的：判重是这一版才加的，以前录进去的重号（体检会列出来）不能挡住改位置、改状态这类编辑 */
    assertUnique(code !== v.code ? code : '', serial.toLowerCase() !== (v.serial || '').toLowerCase() ? serial : '', v.id);
    db().prepare(`UPDATE devices SET dept_id = ?, cat_name = ?, code = ?, name = ?, model = ?, location = ?,
      status = ?, sort = ?, expiry_date = ?, expiry_note = ?, remind_days = ?, serial = ?, updated_at = ? WHERE id = ?`)
      .run(deptId, catName, code, name, String(b.model ?? v.model).trim(), String(b.location ?? v.location).trim(),
        devStatus(b.status, v.status), sortOf(b.sort, v.sort),
        exp.date, exp.note, exp.days, serial, nowIso(), v.id);
    // 调拨留痕：月报按实际巡检记录出行，调拨本身记进日志，事后能查到设备何时从哪调到哪
    const after = deviceJson(db().prepare('SELECT * FROM devices WHERE id = ?').get(v.id));
    const changes = oplog.diff(deviceJson(v), after, DEV_F);
    if (changes.length) {
      const moved = deptId !== v.dept_id;
      oplog.write({ req, action: moved ? 'device_transfer' : 'device_patch', target: oplog.deviceLabel(after),
        summary: moved ? `调拨：${F.dept(v.dept_id)} → ${F.dept(deptId)}${changes.length > 1 ? '；另改了 ' + changes.filter(c => c.f !== '科室').map(c => c.f).join('、') : ''}`
          : '修改了 ' + changes.map(c => c.f).join('、'),
        changes, detail: moved ? `id=${v.id} code=${code} name=${name} from=${v.dept_id} to=${deptId}` : `id=${v.id}` });
    }
    return after;
  });

  /* 巡检过的设备不能删：删了它，历史巡检记录、月报、异常清单里这台设备就没了着落。
     作废签字只撤销签字、不删巡检记录，所以「日签作废了」也照样删不掉——提示里说清楚，
     并给出该怎么做（停用 / 报废：手机端不再列出，历史保留）；管理后台据此提供一键改状态。 */
  app.delete('/api/admin/devices/:id', { preHandler: deptGuard }, async req => {
    const id = +req.params.id;
    const v = db().prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!v) throw E.notFound('设备不存在');
    needScope(req.user, v.dept_id, '只能删除本科室的设备');
    const used = db().prepare(`SELECT COUNT(*) AS n, MAX(r.date) AS last FROM record_items i
      JOIN records r ON r.id = i.record_id WHERE i.device_id = ?`).get(id);
    if (used.n) {
      throw E.conflict(`「${DC.devLabel(v)}」有 ${used.n} 天的巡检记录（最近一次 ${used.last}），为保留巡检历史不能删除`
        + '（作废签字只撤销签字，巡检记录仍在）。不再使用请改为「已停用」，已报废请改为「已报废」：'
        + '手机端不再列出这台设备，历史记录和报表照常保留。');
    }
    db().prepare('DELETE FROM devices WHERE id = ?').run(id);
    oplog.write({ req, action: 'device_delete', target: oplog.deviceLabel(v), summary: `删除设备（原属 ${F.dept(v.dept_id)}）`,
      changes: oplog.diff(deviceJson(v), null, DEV_F), detail: `id=${v.id} code=${v.code} name=${v.name}` });
    return { ok: true };
  });

  /* 批量处理：勾选多台设备，一次改状态或删除（导错一批设备时不用一台台点）。
     body { ids:[...], action:'status'|'delete', status? }
     删除同单台规则：巡检过的设备不删（保留历史），列在 blocked 里，后台据此提供一键改停用 / 报废。 */
  app.post('/api/admin/devices/batch', { preHandler: deptGuard }, async req => {
    const b = req.body || {};
    const ids = batchIds(b.ids, '设备');
    if (scopeIds(req.user) != null) {
      const outside = ids.filter(id => { const v = db().prepare('SELECT dept_id FROM devices WHERE id = ?').get(id); return v && !inScope(req.user, v.dept_id); });
      if (outside.length) throw E.forbidden(`选中的设备里有 ${outside.length} 台不是本科室的，只能批量处理本科室的设备`);
    }
    if (!['status', 'delete', 'transfer'].includes(b.action)) throw E.badInput('action 只能是 status / delete / transfer');
    const status = b.action === 'status' ? devStatus(b.status, null) : null;
    if (b.action === 'status' && !status) throw E.badInput('请选择要改成的状态');
    /* 批量调拨（拆分科室时把一批设备搬到新科室）：目标科室也要在操作人范围内；
       每台各记一条「调拨」日志，和单台调拨一样，事后按设备能查到何时从哪调到哪 */
    let toDept = null;
    if (b.action === 'transfer') {
      toDept = db().prepare('SELECT id, name FROM depts WHERE id = ?').get(+b.deptId);
      if (!toDept) throw E.badInput('请选择要调拨到的科室');
      needScope(req.user, toDept.id, '只能调拨到本科室范围内的科室；调到别的科室请联系设备科');
    }
    const get = db().prepare('SELECT id, code, name, dept_id FROM devices WHERE id = ?');
    const moved = [];
    const used = db().prepare(`SELECT COUNT(*) AS n, MAX(r.date) AS last FROM record_items i
      JOIN records r ON r.id = i.record_id WHERE i.device_id = ?`);
    const out = { updated: [], deleted: [], blocked: [], missing: [] };
    db().transaction(() => {
      for (const id of ids) {
        const v = get.get(id);
        if (!v) { out.missing.push(String(id)); continue; }
        const one = { id: String(v.id), code: v.code, name: v.name };
        if (status) {
          db().prepare('UPDATE devices SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), id);
          out.updated.push(one);
          continue;
        }
        if (toDept) {
          if (v.dept_id !== toDept.id) {
            db().prepare('UPDATE devices SET dept_id = ?, updated_at = ? WHERE id = ?').run(toDept.id, nowIso(), id);
            moved.push({ ...v, from: v.dept_id });
          }
          out.updated.push(one);
          continue;
        }
        const u = used.get(id);
        if (u.n) { out.blocked.push({ ...one, days: u.n, last: u.last }); continue; }
        db().prepare('DELETE FROM devices WHERE id = ?').run(id);
        out.deleted.push(one);
      }
    })();
    const codes = l => listOf(l, x => DC.devLabel(x), 100);
    for (const v of moved) {
      oplog.write({ req, action: 'device_transfer', target: oplog.deviceLabel(v), summary: `调拨（批量）：${F.dept(v.from)} → ${toDept.name}`,
        changes: [{ f: '科室', from: F.dept(v.from), to: toDept.name }], detail: `id=${v.id} code=${v.code} name=${v.name} from=${v.from} to=${toDept.id} batch=1` });
    }
    if (toDept) return out;
    if (out.updated.length) oplog.write({ req, action: 'device_batch_status', target: `${out.updated.length} 台设备`,
      summary: `批量改为「${F.devStatus(status)}」：${codes(out.updated)}`, detail: `status=${status} n=${out.updated.length} codes=${codes(out.updated)}` });
    if (out.deleted.length) oplog.write({ req, action: 'device_batch_delete', target: `${out.deleted.length} 台设备`,
      summary: `批量删除：${codes(out.deleted)}${out.blocked.length ? `；另有 ${out.blocked.length} 台巡检过的没删` : ''}`, detail: `n=${out.deleted.length} codes=${codes(out.deleted)}` });
    return out;
  });

  /* 设备导入模板 / 导入 */
  app.get('/api/admin/devices/import-template', { preHandler: deptGuard }, async (req, reply) => {
    const buf = await exportSvc.importTemplateXlsx();
    reply.header('Content-Disposition', 'attachment; filename="devices-template.xlsx"')
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return reply.send(buf);
  });

  app.post('/api/admin/devices/import', { preHandler: deptGuard }, async req => {
    const file = await req.file();
    if (!file) throw E.badInput('缺少上传文件');
    const buf = await file.toBuffer();
    const out = await importSvc.importDevices(buf, { deptIds: scopeIds(req.user) });
    oplog.write({ req, action: 'devices_import', target: `文件 ${file.filename || ''}`.trim(), result: out.created || out.updated ? 'ok' : 'fail',
      summary: `Excel 导入设备：新增 ${out.created} 台、更新 ${out.updated} 台、失败 ${out.errors.length} 行`,
      detail: `created=${out.created} updated=${out.updated} errors=${out.errors.length}` });
    return out;
  });

  /* ---------- 签字人名单 ---------- */
  app.get('/api/admin/members', { preHandler: deptGuard }, async req => {
    const { deptId } = req.query;
    if (deptId) needScope(req.user, deptId, '只能查看本科室的签字人');
    const ids = scopeIds(req.user);
    const rows = deptId
      ? db().prepare('SELECT * FROM members WHERE dept_id = ? ORDER BY sort, id').all(+deptId)
      : db().prepare('SELECT * FROM members ORDER BY dept_id, sort, id').all().filter(m => ids == null || ids.includes(m.dept_id));
    return rows.map(memberJson);
  });

  app.post('/api/admin/members', { preHandler: deptGuard }, async req => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!b.deptId || !name) throw E.badInput('科室和姓名必填');
    needScope(req.user, b.deptId, '只能给本科室添加签字人');
    if (!db().prepare('SELECT 1 FROM depts WHERE id = ?').get(+b.deptId)) throw E.badInput('科室不存在');
    if (db().prepare('SELECT 1 FROM members WHERE dept_id = ? AND name = ?').get(+b.deptId, name)) {
      throw E.conflict('该科室已有同名签字人');
    }
    const id = db().prepare('INSERT INTO members (dept_id, name, title, status, sort) VALUES (?, ?, ?, ?, ?)')
      .run(+b.deptId, name, String(b.title || '').trim(), b.status === 'off' ? 'off' : 'on', sortOf(b.sort, 0)).lastInsertRowid;
    const created = memberJson(db().prepare('SELECT * FROM members WHERE id = ?').get(id));
    oplog.write({ req, action: 'member_create', target: `签字人 ${name}（${F.dept(b.deptId)}）`, summary: '新增签字人',
      changes: oplog.diff(null, created, MEMBER_F), detail: `id=${id}` });
    return created;
  });

  app.patch('/api/admin/members/:id', { preHandler: deptGuard }, async req => {
    const m = db().prepare('SELECT * FROM members WHERE id = ?').get(+req.params.id);
    if (!m) throw E.notFound('签字人不存在');
    needScope(req.user, m.dept_id, '只能修改本科室的签字人');
    const b = req.body || {};
    /* 签字人不能换科室：他签过的周签都挂在原科室，换过去会让原科室的历史周签显示成别科室的人。
       以前静默忽略，界面提示保存成功、实际没变。 */
    if (b.deptId != null && +b.deptId !== m.dept_id) {
      throw E.badInput('签字人不能改科室。如果调到了别的科室，请在新科室里新建一位签字人，并把这里的停用');
    }
    const name = String(b.name ?? m.name).trim();
    const title = String(b.title ?? m.title).trim();
    if (!name) throw E.badInput('姓名不能为空');
    if (b.status != null && !['on', 'off'].includes(b.status)) throw E.badInput('status 不正确');
    // 以前不查重，改成同科室已有的名字会撞上数据库唯一约束，接口直接报 500
    if (name !== m.name && db().prepare('SELECT 1 FROM members WHERE dept_id = ? AND name = ? AND id <> ?').get(m.dept_id, name, m.id)) {
      throw E.conflict('该科室已有同名签字人');
    }
    db().transaction(() => {
      db().prepare('UPDATE members SET name = ?, title = ?, status = ?, sort = ? WHERE id = ?')
        .run(name, title, b.status || m.status, sortOf(b.sort, m.sort), m.id);
      /* 历史周签的快照跟着最新姓名走：页面本来就按 ID 显示当前姓名，这里同步快照，
         是为了这个签字人以后被删除时，历史记录仍显示最新姓名而不是早已改掉的旧名。
         同时把升级前签的、还没建立关联的周签（同科室、签的是原姓名）一并关联上。 */
      db().prepare(`UPDATE week_signs SET sign_member_id = ?, sign_name = ?, sign_title = ?
        WHERE dept_id = ? AND (sign_member_id = ? OR (sign_member_id IS NULL AND sign_name = ?))`)
        .run(m.id, name, title, m.dept_id, m.id, m.name);
    })();
    const after = memberJson(db().prepare('SELECT * FROM members WHERE id = ?').get(m.id));
    const changes = oplog.diff(memberJson(m), after, MEMBER_F);
    if (changes.length) oplog.write({ req, action: 'member_patch', target: `签字人 ${after.name}（${F.dept(m.dept_id)}）`,
      summary: '修改了 ' + changes.map(c => c.f).join('、') + (changes.some(c => c.f === '姓名') ? '（历史周签里的姓名同步更新）' : ''), changes, detail: `id=${m.id}` });
    return after;
  });

  app.delete('/api/admin/members/:id', { preHandler: deptGuard }, async req => {
    const m = db().prepare('SELECT * FROM members WHERE id = ?').get(+req.params.id);
    if (!m) throw E.notFound('签字人不存在');
    needScope(req.user, m.dept_id, '只能删除本科室的签字人');
    db().prepare('DELETE FROM members WHERE id = ?').run(m.id);
    oplog.write({ req, action: 'member_delete', target: `签字人 ${m.name}（${F.dept(m.dept_id)}）`,
      summary: '删除签字人（历史周签里仍显示这个名字）', changes: oplog.diff(memberJson(m), null, MEMBER_F), detail: `id=${m.id}` });
    return { ok: true };
  });

  /* ---------- 作废签字（admin） ---------- */
  app.post('/api/admin/signs/void', { preHandler: adminOnly }, async req => {
    const { type, deptId, key } = req.body || {};
    const reason = String((req.body || {}).reason || '').trim();
    if (!['day', 'week', 'month'].includes(type)) throw E.badInput('type 必须是 day/week/month');
    if (!deptId || !key) throw E.badInput('deptId/key 必填');
    if (!reason) throw E.badInput('请填写作废原因');
    let orig = '', origWho = '', origAt = '';   // 被作废的签字原样写进日志：签字行会被清空/删除，事后要能查到原来是谁、何时签的
    const did = +deptId;
    /* 作废必须「自上而下」：上级签字建立在下级签字之上，且上级签字会锁定下级记录。
       若允许先作废下级（如周签还在时作废日签），就会出现「周签已签、其中一天却没有日签」，
       而那一天又因周签锁定永远补签不了——数据进入无法自愈的矛盾状态。 */
    const monthSigned = m => db().prepare('SELECT 1 FROM month_signs WHERE dept_id = ? AND month = ?').get(did, m);
    const weekSigned = w => db().prepare('SELECT 1 FROM week_signs WHERE dept_id = ? AND week_start = ?').get(did, w);
    if (type === 'day') {
      const r = db().prepare('SELECT * FROM records WHERE dept_id = ? AND date = ?').get(did, String(key));
      if (!r || !r.sign_at) throw E.notFound('该日无签字');
      const w = P.wkOf(r.date);
      if (weekSigned(w)) throw E.locked(`${w} 起的这一周已周签，请先作废周签，再作废这一天的日签`);
      const mo = P.signMonthOf(r.date);   // 这一天所在的周归哪个月，就由哪个月的月签管
      if (monthSigned(mo)) throw E.locked(`这一天所属的 ${mo} 已月签，请先作废月签`);
      orig = `签字人=${r.sign_name} 签字人账号=${r.sign_user_id ?? ''} 时间=${r.sign_at} 签名图=${r.sign_file_id} 意见=${r.sign_opinion || ''}`;
      origWho = r.sign_name; origAt = r.sign_at;
      db().prepare(`UPDATE records SET sign_name = NULL, sign_title = NULL, sign_opinion = NULL,
        sign_file_id = NULL, sign_user_id = NULL, sign_at = NULL, updated_at = ? WHERE id = ?`).run(P.stamp(), r.id);
    } else if (type === 'week') {
      const r = db().prepare('SELECT * FROM week_signs WHERE dept_id = ? AND week_start = ?').get(did, String(key));
      if (!r) throw E.notFound('该周无签字');
      const m = P.moOf(r.week_start);   // 周按周一所在月份归属
      if (monthSigned(m)) throw E.locked(`这一周归属的 ${m} 已月签，请先作废月签，再作废周签`);
      orig = `签字人=${r.sign_name} 名单ID=${r.sign_member_id ?? ''} 时间=${r.sign_at} 签名图=${r.sign_file_id} 统计=台次${r.stat_checked}/异常${r.stat_ng}/天数${r.stat_days}`;
      origWho = r.sign_name; origAt = r.sign_at;
      db().prepare('DELETE FROM week_signs WHERE id = ?').run(r.id);
    } else {
      const r = db().prepare('SELECT * FROM month_signs WHERE dept_id = ? AND month = ?').get(did, String(key));
      if (!r) throw E.notFound('该月无签字');
      orig = `签字人=${r.sign_name} 账号=${r.signed_by ?? ''} 时间=${r.sign_at} 签名图=${r.sign_file_id} 统计=台次${r.stat_checked}/异常${r.stat_ng}/周数${r.stat_weeks}`;
      origWho = r.sign_name; origAt = r.sign_at;
      db().prepare('DELETE FROM month_signs WHERE id = ?').run(r.id);
    }
    const kind = { day: '日签', week: '周签', month: '月签' }[type];
    oplog.write({ req, action: 'sign_void', target: `${F.dept(did)} · ${type === 'week' ? key + ' 起的一周' : key} ${kind}`,
      summary: `作废${kind}。原因：${reason}。原签字人：${origWho}，签于 ${origAt}`,
      changes: [{ f: kind, from: `${origWho}（${origAt}）`, to: '已作废' }],
      detail: `type=${type} deptId=${did} key=${key} reason=${reason} 原签字：${orig}` });
    return { ok: true };
  });

  /* ---------- 历史数据导入（admin） ---------- */
  app.post('/api/admin/import/legacy', {
    preHandler: adminOnly, bodyLimit: 50 * 1024 * 1024
  }, async req => {
    // dryRun=1：「先检查」——完整走一遍、整体回滚，不写任何数据
    const dryRun = req.query.dryRun === '1';
    const out = importSvc.importLegacy(req.body, { dryRun });
    if (!dryRun) {
      const I = out.imported || {};
      oplog.write({ req, action: 'import_legacy', target: '历史数据（JSON）',
        summary: `导入：科室 ${I.depts || 0}、设备 ${I.devices || 0}、签字人 ${I.members || 0}、账号 ${I.users || 0}、巡检记录 ${I.records || 0}、周签 ${I.weeksigns || 0}、月签 ${I.monthsigns || 0}；跳过 ${out.errors.length} 条`,
        detail: JSON.stringify(out.imported) });
    }
    return out;
  });

  /* ---------- 审计日志 ---------- */
  app.get('/api/admin/audit', { preHandler: guard }, async req => {
    const { from, to } = req.query;
    const cond = []; const args = [];
    /* 审计时间按 UTC 存；按日期筛选时换算成上海的一整天，否则凌晨 0–8 点的操作会落到前一天 */
    const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v));
    if (from) { cond.push('created_at >= ?'); args.push(isDay(from) ? P.shDayStartIso(from) : String(from)); }
    if (to) { cond.push('created_at <= ?'); args.push(isDay(to) ? P.shDayEndIso(to) : String(to)); }
    return db().prepare(`SELECT * FROM audit_log ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''} ORDER BY id DESC LIMIT 1000`)
      .all(...args)
      .map(a => ({ id: String(a.id), userId: a.user_id != null ? String(a.user_id) : null,
        action: a.action, detail: a.detail, ip: a.ip, createdAt: a.created_at }));
  });

  /* ---------- 操作日志（后台「操作日志」页） ----------
     筛选：from/to（上海日期）、module、op、userId、result、q（搜对象 / 说明 / 操作人 / IP / 改动内容）；
     分页：page、size（10/20/50/100，0 = 全部，最多 5000 条，超出时 capped=true） */
  const logFilter = q => {
    const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    for (const k of ['from', 'to']) if (q[k] && !isDay(q[k])) throw E.badInput('日期格式应为 YYYY-MM-DD');
    if (q.result && !['ok', 'fail'].includes(q.result)) throw E.badInput('result 只能是 ok / fail');
    return { fromIso: q.from ? P.shDayStartIso(q.from) : null, toIso: q.to ? P.shDayEndIso(q.to) : null,
      module: q.module || null, op: q.op || null, userId: q.userId && /^\d+$/.test(q.userId) ? q.userId : null,
      result: q.result || null, q: String(q.q || '').trim().slice(0, 100) || null };
  };
  app.get('/api/admin/oplog', { preHandler: guard }, async req => {
    const q = req.query || {};
    const size = q.size == null || q.size === '' ? 20 : Number(q.size);
    if (!Number.isInteger(size) || size < 0) throw E.badInput('size 不正确');
    const page = Number(q.page) > 0 ? Math.floor(Number(q.page)) : 1;
    return oplog.query(logFilter(q), { page, size });
  });
  app.get('/api/admin/oplog/meta', { preHandler: guard }, async () => oplog.meta());
  app.get('/api/admin/oplog/export.xlsx', { preHandler: [app.authAny, app.requireRole('equip', 'admin')] }, async (req, reply) => {
    const f = logFilter(req.query || {});
    const { items, total } = oplog.query(f, { page: 1, size: 0 });
    const buf = await exportSvc.oplogXlsx(items, total);
    oplog.write({ req, action: 'export_oplog', target: `操作日志 ${req.query.from || '最早'} ~ ${req.query.to || '至今'}`,
      summary: `导出操作日志 ${items.length} 条${total > items.length ? `（共 ${total} 条，只导出最近 ${items.length} 条）` : ''}`, detail: JSON.stringify(req.query || {}).slice(0, 500) });
    const name = `操作日志_${req.query.from || '最早'}_${req.query.to || '至今'}.xlsx`;
    reply.header('Content-Disposition', `attachment; filename="oplog.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return reply.send(buf);
  });
};
