/* =====================================================================
 * amssync shim — 资产盘点系统（v1.10.7 原件）存储拦截 + 云同步垫片
 *
 * 由 tools/inject-shim.js 注入：原件中最大的 <script>（React bundle）被抽出为
 * app.bundle.js，原位替换为本文件。因此本文件先于 bundle 执行，负责：
 *   1. 挡住 bundle（登录 + 对账完成后才 appendChild 放行）
 *   2. 凭据：localStorage amssync.rt(refreshToken) / amssync.devid；无则登录浮层
 *   3. GET /api/ams/snapshot 首次对账（本地/云端 空、不一致三情形）
 *   4. 运行期包装 Storage.prototype.setItem/removeItem，白名单 key 脏集合
 *      防抖 2s POST /api/ams/push；冲突→服务端值覆盖+刷新+toast，被覆盖值留底
 *   5. 30s + focus 增量拉取 /api/ams/changes；IndexedDB ams-files 对账制同步；
 *      /api/ams/presence 60s 心跳 + 多设备黄条提示
 *   6. 登录对账按每份数据上次同步的版本 + 指纹判断：本机只是旧了 → 直接用云端；
 *      本机改过、云端没变 → 推本机；两边都变了才弹窗（显示两边条数，覆盖云端要二次确认）
 *   7. 日期统一成 YYYY-MM-DD：包装 XLSX.utils.sheet_to_csv（Excel 导入），App 写资产 / 流转时、
 *      拉到云端数据时、启动时都把旧写法（5/6/23、2023/5/6、2023年5月6日、45052…）改过来
 *   8. 编号防呆（核心计算与服务器 manage.sh ams-tidy 共用 server/src/services/ams-tidy-core.js，构建时内联）：
 *      录入新资产时设备形态默认不选、先选再生成；编号前缀和设备形态不符时表单里红字提示 +「重新生成编号」
 *      （改已有资产的编号限超级管理员 / 资产管理员）；改号保存后旧编号自动记入历史、流转记录和进行中的盘点跟着换；
 *      用旧编号搜索时提示新编号；藏掉「固定资产编号」旁的「生成」（它会生成和资产编号撞号的号）
 *
 * 无任何依赖，接口契约见 medops/docs/api-contract.md §0/§5。
 * ===================================================================== */
(function () {
  'use strict';
  var API = '/api';
  var BUNDLE_SRC = 'app.bundle.js';
  var BLUE = '#2F6BFF';

  /* ---------- 同步 key 白名单（契约 §5） ---------- */
  var WL = ['sites', 'areas', 'assets', 'movements', 'inventories', 'users', 'roles',
    'approvals', 'cats', 'catCodes', 'otherCats', 'otherCatCodes', 'otherAssets',
    'depreCfg', 'locations', 'tags', 'changelog'];
  var EXCL = { 'ams:session': 1, 'ams:_ts': 1, 'ams:_lastBackup': 1 };
  function syncable(key) {
    if (typeof key !== 'string' || key.indexOf('ams:') !== 0) return false;
    if (EXCL[key] || key.indexOf('ams:ui:') === 0 || key.indexOf('ams:migrated:') === 0) return false;
    var rest = key.slice(4);
    for (var i = 0; i < WL.length; i++) {
      if (rest === WL[i] || rest.indexOf(WL[i] + ':') === 0) return true;
    }
    return false;
  }

  /* ---------- 原生 Storage + 立即包装（必须先于 bundle） ---------- */
  var rawSet = Storage.prototype.setItem;
  var rawRemove = Storage.prototype.removeItem;
  var applying = false;   // shim 自身灌入云端数据时置位，不进脏集合
  var engineOn = false;   // 对账完成、放行 bundle 后才开始收集脏 key
  var dirty = new Set();

  Storage.prototype.setItem = function (key, value) {
    // App 写资产 / 流转：日期字段先统一成 YYYY-MM-DD（CSV 导入等进来的 2023/5/6 之类），再让 App 重读
    if (this === window.localStorage && !applying && typeof DATE_FIELDS !== 'undefined' && DATE_FIELDS[key]) {
      var fixed = normStored(key, value);
      if (fixed !== value) { value = fixed; notifyLater(key); }
    }
    // App 保存电脑台账：改过资产编号的，旧编号记入历史；编号和设备形态不符 / 一号多台时提示（见「编号防呆」）
    if (this === window.localStorage && !applying && key === 'ams:assets' && typeof tidyOnSave === 'function') {
      value = tidyOnSave(window.localStorage.getItem(key), value);
    }
    rawSet.call(this, key, value);
    if (this === window.localStorage && !applying && syncable(key)) markDirty(key);
  };
  Storage.prototype.removeItem = function (key) {
    rawRemove.call(this, key);
    if (this === window.localStorage && !applying && syncable(key)) markDirty(key);
  };
  function lsSet(k, v) { rawSet.call(window.localStorage, k, v); }
  function lsDel(k) { rawRemove.call(window.localStorage, k); }
  function lsGet(k) { return window.localStorage.getItem(k); }

  function readJSON(k, dft) {
    try { var v = lsGet(k); return v == null ? dft : JSON.parse(v); } catch (e) { return dft; }
  }
  function writeJSON(k, obj) { try { lsSet(k, JSON.stringify(obj)); } catch (e) { } }

  /* ---------- 每份数据「上次和云端一致」时的版本 + 内容指纹 ----------
     amssync.synced = { key: { v: 云端版本, h: 指纹 } }。登录对账靠它分清：
       本机这份和上次同步时一样（只是旧了）→ 直接用云端；云端没变、本机改过（没来得及推）→ 推本机；
       两边都变了才问人。以前只要两边不一样就弹窗，一台很久没开的电脑一选「使用本机数据」，
       全院的资产数据就被它的旧数据整份覆盖了。 */
  function fp(s) { // 53 位字符串哈希（cyrb53），null 单独记
    if (s == null) return 'null';
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return s.length + ':' + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }
  var synced = readJSON('amssync.synced', {});
  if (!synced || typeof synced !== 'object') synced = {};
  function markSynced(k, version, value) {
    if (value == null) delete synced[k]; else synced[k] = { v: version, h: fp(value) };
    writeJSON('amssync.synced', synced);
  }

  /* ---------- 日期统一成 YYYY-MM-DD ----------
     资产的签收 / 采购 / 维保 / 保修日期在编辑框里是 <input type="date">，只认 2023-05-06；
     「保修到期早于采购日期」「日期晚于今天」这些提示、按年月算折旧也都假定是这个格式。
     Excel 导入进来的却是单元格自己的显示格式：Excel 里直接敲 2023/5/6（内置日期格式）
     经 SheetJS 转出来是 5/6/23，还有 2023/5/6、2023年5月6日、20230506、粘贴成数字的 45052……
     结果编辑框是空的，提示却说「保修到期早于采购日期」（'4/27/26' < '4/28/23'），也不折旧。 */
  var DATE_FIELDS = {
    'ams:assets': ['receiveDate', 'purchaseDate', 'lastMaintain', 'warrantyEnd', 'disposeDate'],
    'ams:otherAssets': ['receiveDate', 'purchaseDate', 'lastMaintain', 'warrantyEnd', 'disposeDate'],
    'ams:movements': ['date']
  };
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(y, m, d) {
    if (!(y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    var t = new Date(Date.UTC(y, m - 1, d));
    if (t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null; // 2 月 30 日这种不存在的
    return y + '-' + pad2(m) + '-' + pad2(d);
  }
  function localYmd(d) { return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate()); }
  function serialToYmd(n) { // Excel 日期序号（1900 体系）；只认 1954～2119 年，别把别的数字当日期
    if (!(n >= 20000 && n <= 80000)) return null;
    var t = new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000);
    return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  // 两位年份：今年往后 20 年以内算 20xx（保修到期常在几年后），再往后算 19xx
  function fullYear(yy) { var cut = (new Date().getFullYear() % 100) + 20; return yy <= cut ? 2000 + yy : 1900 + yy; }
  function normDate(v) {
    if (v == null) return v;
    var s = String(v).trim(), m;
    if (!s) return v;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    if ((m = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.exec(s))) { var dt = new Date(s); return isNaN(dt) ? v : (localYmd(dt) || v); }
    // 2023-5-6、2023/5/6、2023.5.6、2023年5月6日，后面可以跟时间
    if ((m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/.exec(s))) return ymd(+m[1], +m[2], +m[3]) || v;
    if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) return ymd(+m[1], +m[2], +m[3]) || v;
    // 月/日/年：SheetJS 把 Excel 内置日期格式显示成 5/6/23、5/6/23 0:00；13/5/2023 这种只能是 日/月
    if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/.exec(s))) {
      var a = +m[1], b = +m[2], y = m[3].length === 2 ? fullYear(+m[3]) : +m[3];
      if (a > 12 && b <= 12) { var t2 = a; a = b; b = t2; }
      return ymd(y, a, b) || v;
    }
    if (/^\d{5}(\.\d+)?$/.test(s)) return serialToYmd(+s) || v; // 粘贴成数字的日期
    return v; // 认不出来的原样保留，不瞎猜
  }
  // 一份数据（JSON 数组串）里的日期字段统一；没改动返回原串
  function normStored(key, s) {
    var fields = DATE_FIELDS[key];
    if (!fields || typeof s !== 'string' || !s) return s;
    var arr;
    try { arr = JSON.parse(s); } catch (e) { return s; }
    if (!Array.isArray(arr)) return s;
    var changed = false;
    arr.forEach(function (it) {
      if (!it || typeof it !== 'object') return;
      fields.forEach(function (f) {
        var v = it[f];
        if (typeof v !== 'string' && typeof v !== 'number') return;
        var nv = normDate(v);
        if (nv != null && nv !== v && String(nv) !== String(v)) { it[f] = nv; changed = true; }
      });
    });
    return changed ? JSON.stringify(arr) : s;
  }
  var notifyPending = {};
  function notifyLater(key) { // App 内存里还是旧写法：让它从 localStorage 重新读一遍
    if (notifyPending[key]) return;
    notifyPending[key] = setTimeout(function () { delete notifyPending[key]; notifyApp(key); }, 0);
  }

  /* 导入：SheetJS 的 sheet_to_csv 按单元格自己的显示格式输出日期，把日期单元格的显示文本先改成 YYYY-MM-DD；
     表头带「日期 / 到期」的列里，文本写的日期、粘贴成数字的日期也一并统一 */
  function dateCellText(d) {
    // SheetJS 0.18 按本地时区造日期，有的时区会差几十秒（上海是前一天 23:59:17），离零点 10 分钟以内的按零点算
    var ms = ((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 + d.getMilliseconds();
    var t = ms > 86400000 - 600000 ? new Date(d.getTime() + (86400000 - ms)) : d;
    return localYmd(t);
  }
  function fixSheetDates(ws) {
    var X = window.XLSX;
    if (!ws || !ws['!ref'] || !X || !X.utils) return;
    var rg = X.utils.decode_range(ws['!ref']), dateCols = {}, c, r, cell;
    for (c = rg.s.c; c <= rg.e.c; c++) {
      var hc = ws[X.utils.encode_cell({ r: rg.s.r, c: c })];
      if (hc && /日期|到期/.test(String(hc.w != null ? hc.w : hc.v))) dateCols[c] = 1;
    }
    for (r = rg.s.r + 1; r <= rg.e.r; r++) {
      for (c = rg.s.c; c <= rg.e.c; c++) {
        cell = ws[X.utils.encode_cell({ r: r, c: c })];
        if (!cell) continue;
        if (cell.t === 'd' && cell.v instanceof Date && !isNaN(cell.v)) { var tx = dateCellText(cell.v); if (tx) cell.w = tx; continue; }
        if (!dateCols[c]) continue;
        if (cell.t === 'n') { var sy = serialToYmd(cell.v); if (sy) cell.w = sy; }
        else if (cell.t === 's') { var nd = normDate(cell.v); if (nd && nd !== cell.v) cell.w = nd; }
      }
    }
  }
  (function wrapXlsx() {
    var X = window.XLSX;
    if (!X || !X.utils || typeof X.utils.sheet_to_csv !== 'function' || X.utils.sheet_to_csv.__amsDates) return;
    var raw = X.utils.sheet_to_csv;
    var wrapped = function (ws) { try { fixSheetDates(ws); } catch (e) { } return raw.apply(this, arguments); };
    wrapped.__amsDates = true;
    X.utils.sheet_to_csv = wrapped;
  })();

  /* ---------- 凭据与设备 id ---------- */
  var auth = { access: null, user: null };
  function getRT() { return lsGet('amssync.rt'); }
  function setRT(v) { if (v) lsSet('amssync.rt', v); else lsDel('amssync.rt'); }
  var devid = lsGet('amssync.devid');
  if (!devid) {
    devid = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
      : 'dev-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    lsSet('amssync.devid', devid);
  }

  /* ---------- HTTP 封装：Bearer + 401 自动 refresh 重试一次 ---------- */
  var refreshing = null; // 单飞
  function refreshTokens() {
    if (refreshing) return refreshing;
    refreshing = (async function () {
      var rt = getRT();
      if (!rt) return false;
      try {
        var res = await fetch(API + '/auth/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Device-Id': devid },
          body: JSON.stringify({ refreshToken: rt })
        });
        if (!res.ok) { if (res.status === 401 || res.status === 403) { setRT(null); auth.access = null; } return false; }
        var j = await res.json();
        auth.access = j.accessToken; setRT(j.refreshToken); auth.user = j.user || auth.user;
        return true;
      } catch (e) { return false; }
    })();
    var p = refreshing;
    p.finally(function () { refreshing = null; });
    return p;
  }

  // body: undefined | 普通对象(JSON) ; opts:{raw:Blob, headers:{}, noRetry}
  async function apiFetch(method, path, body, opts) {
    opts = opts || {};
    async function doFetch() {
      var h = { 'X-Device-Id': devid };
      if (auth.access) h['Authorization'] = 'Bearer ' + auth.access;
      var init = { method: method, headers: h };
      if (opts.raw) { init.body = opts.raw; }
      else if (body !== undefined) { h['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      if (opts.headers) for (var k in opts.headers) h[k] = opts.headers[k];
      return fetch(API + path, init);
    }
    var res = await doFetch();
    if (res.status === 401 && !opts.noRetry && getRT()) {
      if (await refreshTokens()) res = await doFetch();
    }
    return res;
  }

  /* ---------- UI：样式、登录浮层、对话框、toast、黄条 ---------- */
  var css = document.createElement('style');
  css.textContent =
    '#amssync-login{position:fixed;inset:0;z-index:99990;background:#F5F7FB;display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '#amssync-login .as-card{width:340px;max-width:calc(100vw - 48px);background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(15,40,110,.12);padding:32px 28px}' +
    '#amssync-login h1{margin:0 0 4px;font-size:20px;color:#111827;font-weight:600}' +
    '#amssync-login p.as-sub{margin:0 0 20px;font-size:13px;color:#6B7280}' +
    '#amssync-login input{display:block;width:100%;box-sizing:border-box;margin:0 0 12px;padding:10px 12px;font-size:14px;border:1px solid #D1D5DB;border-radius:10px;outline:none}' +
    '#amssync-login input:focus{border-color:' + BLUE + ';box-shadow:0 0 0 3px rgba(47,107,255,.15)}' +
    '#amssync-login .as-err{min-height:18px;margin:0 0 10px;font-size:13px;color:#DC2626}' +
    '#amssync-login button{width:100%;padding:11px 0;font-size:15px;font-weight:600;color:#fff;background:' + BLUE + ';border:0;border-radius:10px;cursor:pointer}' +
    '#amssync-login button:disabled{opacity:.6;cursor:default}' +
    '.as-modal-mask{position:fixed;inset:0;z-index:99991;background:rgba(17,24,39,.45);display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '.as-modal{width:400px;max-width:calc(100vw - 48px);background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(15,40,110,.18);padding:24px}' +
    '.as-modal h2{margin:0 0 10px;font-size:17px;color:#111827}' +
    '.as-modal .as-body{font-size:14px;color:#374151;line-height:1.7;margin:0 0 18px;white-space:pre-line}' +
    '.as-modal .as-btns{display:flex;gap:10px;flex-direction:column}' +
    '.as-modal button{padding:10px 14px;font-size:14px;border-radius:10px;cursor:pointer;border:1px solid #D1D5DB;background:#fff;color:#374151;text-align:left}' +
    '.as-modal button.as-primary{background:' + BLUE + ';border-color:' + BLUE + ';color:#fff;font-weight:600}' +
    '.as-modal button small{display:block;font-weight:400;font-size:12px;opacity:.75;margin-top:2px}' +
    '#amssync-toast{position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:99995;background:rgba(17,24,39,.92);color:#fff;font-size:13px;padding:9px 18px;border-radius:999px;box-shadow:0 6px 20px rgba(0,0,0,.25);transition:opacity .3s;font-family:system-ui,sans-serif}' +
    '#amssync-banner{position:fixed;top:0;left:0;right:0;z-index:99980;background:#FEF3C7;color:#92400E;border-bottom:1px solid #FDE68A;font-size:13px;text-align:center;padding:6px 12px;font-family:system-ui,sans-serif}';
  (document.head || document.documentElement).appendChild(css);

  function whenBody(fn) {
    if (document.body) fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  var toastTimer = null;
  function toast(msg) {
    var el = document.getElementById('amssync-toast');
    if (!el) { el = document.createElement('div'); el.id = 'amssync-toast'; document.body.appendChild(el); }
    el.textContent = msg; el.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.style.opacity = '0'; setTimeout(function () { el.remove(); }, 350); }, 3200);
  }

  function showBanner(on) {
    var el = document.getElementById('amssync-banner');
    if (on && !el) {
      el = document.createElement('div'); el.id = 'amssync-banner';
      el.textContent = '另一台设备正在使用，建议避免同时录入';
      document.body.appendChild(el);
    } else if (!on && el) el.remove();
  }

  // 通用二选一/确认对话框，resolve 按钮 value
  function modal(title, body, buttons) {
    return new Promise(function (resolve) {
      var mask = document.createElement('div'); mask.className = 'as-modal-mask';
      var box = document.createElement('div'); box.className = 'as-modal';
      var h = document.createElement('h2'); h.textContent = title;
      var b = document.createElement('div'); b.className = 'as-body'; b.textContent = body;
      var btns = document.createElement('div'); btns.className = 'as-btns';
      buttons.forEach(function (cfg) {
        var btn = document.createElement('button');
        if (cfg.primary) btn.className = 'as-primary';
        btn.innerHTML = '';
        btn.appendChild(document.createTextNode(cfg.label));
        if (cfg.hint) { var s = document.createElement('small'); s.textContent = cfg.hint; btn.appendChild(s); }
        btn.onclick = function () { mask.remove(); resolve(cfg.value); };
        btns.appendChild(btn);
      });
      box.appendChild(h); box.appendChild(b); box.appendChild(btns); mask.appendChild(box);
      document.body.appendChild(mask);
      var pri = btns.querySelector('.as-primary'); if (pri) pri.focus();
    });
  }

  /* ---------- 登录浮层 ---------- */
  var ERR_TEXT = {
    UNAUTHORIZED: '账号或密码不正确',
    KICKED: '您的账户已被禁用，请联系设备科',
    PROBE_COOLDOWN: '尝试过于频繁，请稍后再试',
    RATE_LIMITED: '请求过于频繁，请稍后再试',
    FORBIDDEN: '该账号无权使用资产系统云同步（需设备科/管理员账号）',
    BAD_INPUT: '请输入账号和密码',
    NETWORK: '网络异常，请检查连接后重试'
  };
  function errText(code, retryAfter) {
    if (code === 'FROZEN') return '登录已冻结，请 ' + (retryAfter || 60) + ' 秒后重试';
    return ERR_TEXT[code] || ('登录失败（' + (code || '未知错误') + '）');
  }

  // resolve 时 auth.access / amssync.rt 已就绪
  function showLogin(presetErr) {
    return new Promise(function (resolve) {
      var old = document.getElementById('amssync-login');
      if (old) old.remove();
      var wrap = document.createElement('div'); wrap.id = 'amssync-login';
      var card = document.createElement('div'); card.className = 'as-card';
      var h1 = document.createElement('h1'); h1.textContent = '资产盘点管理系统';
      var sub = document.createElement('p'); sub.className = 'as-sub'; sub.textContent = '云同步已启用，请使用设备科 / 管理员账号登录';
      var u = document.createElement('input'); u.placeholder = '账号'; u.autocomplete = 'username';
      var p = document.createElement('input'); p.placeholder = '密码'; p.type = 'password'; p.autocomplete = 'current-password';
      var err = document.createElement('div'); err.className = 'as-err'; err.textContent = presetErr || '';
      var btn = document.createElement('button'); btn.textContent = '登 录';
      card.appendChild(h1); card.appendChild(sub); card.appendChild(u); card.appendChild(p); card.appendChild(err); card.appendChild(btn);
      wrap.appendChild(card); document.body.appendChild(wrap);
      u.focus();

      async function submit() {
        var uv = u.value.trim(), pv = p.value;
        if (!uv || !pv) { err.textContent = ERR_TEXT.BAD_INPUT; return; }
        btn.disabled = true; err.textContent = '';
        try {
          var res = await fetch(API + '/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Device-Id': devid },
            body: JSON.stringify({ username: uv, password: pv })
          });
          var j = null; try { j = await res.json(); } catch (e) { }
          if (res.ok && j && j.accessToken) {
            auth.access = j.accessToken; auth.user = j.user; setRT(j.refreshToken);
            wrap.remove(); resolve(); return;
          }
          var e2 = (j && j.error) || {};
          err.textContent = errText(e2.code, e2.retryAfter);
        } catch (e) { err.textContent = ERR_TEXT.NETWORK; }
        btn.disabled = false;
      }
      btn.onclick = submit;
      p.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') submit(); });
      u.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') p.focus(); });
    });
  }

  /* ---------- JSON 留底导出 ---------- */
  function downloadJSON(name, obj) {
    try {
      var blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    } catch (e) { }
  }
  function collectLocal() {
    var out = {};
    for (var i = 0; i < window.localStorage.length; i++) {
      var k = window.localStorage.key(i);
      if (syncable(k)) out[k] = lsGet(k);
    }
    return out;
  }
  function ts() { return new Date().toISOString().replace(/[:.]/g, '-'); }

  /* ---------- 同步引擎状态 ---------- */
  var ver = {};      // key -> 服务端 version（push baseVersion 用）
  var seq = 0;       // changes 增量游标
  var flushTimer = null, flushing = false;

  function markDirty(key) {
    dirty.add(key);
    if (!engineOn) return;
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, 2000);
  }

  function buildChanges() {
    var changes = [];
    dirty.forEach(function (k) {
      changes.push({ key: k, value: lsGet(k), baseVersion: ver[k] || 0 });
    });
    dirty.clear();
    return changes;
  }

  // push 响应兼容 数组 / {results:[...]} / {changes:[...]}
  function pushResults(j) {
    if (Array.isArray(j)) return j;
    if (j && Array.isArray(j.results)) return j.results;
    if (j && Array.isArray(j.changes)) return j.changes;
    return [];
  }

  async function flush() {
    if (flushing) { // 上一轮在途，稍后再试，避免丢排队 key
      clearTimeout(flushTimer);
      flushTimer = setTimeout(flush, 500);
      return;
    }
    if (!dirty.size) return;
    flushing = true;
    var changes = buildChanges();
    var sent = {};
    changes.forEach(function (c) { sent[c.key] = c.value; });
    try {
      var res = await apiFetch('POST', '/ams/push', { deviceId: devid, changes: changes });
      if (!res.ok) throw new Error('push http ' + res.status);
      var j = await res.json();
      if (j && typeof j.seq === 'number') seq = Math.max(seq, j.seq);
      var conflicted = [];
      pushResults(j).forEach(function (r) {
        if (r.ok) { ver[r.key] = r.newVersion; markSynced(r.key, r.newVersion, sent[r.key]); }
        else if (r.conflict) conflicted.push(r);
      });
      if (conflicted.length) applyConflicts(conflicted);
    } catch (e) {
      // 失败重排队（保留最新本地值，5s 后重试）
      changes.forEach(function (c) { dirty.add(c.key); });
      clearTimeout(flushTimer);
      flushTimer = setTimeout(flush, 5000);
    }
    flushing = false;
    if (dirty.size) { // 在途期间又有新改动
      clearTimeout(flushTimer);
      flushTimer = setTimeout(flush, 500);
    }
  }

  /* ---------- 冲突：服务端覆盖本地 + 留底 + 通知 App 刷新 ---------- */
  function stashPush(entry) {
    var a = readJSON('amssync.stash', []);
    a.unshift(entry);
    writeJSON('amssync.stash', a.slice(0, 5)); // 只留 5 条
  }

  function applyConflicts(list) {
    applying = true;
    list.forEach(function (r) {
      stashPush({ key: r.key, value: lsGet(r.key), serverVersion: r.conflict.version, at: new Date().toISOString(), reason: 'conflict' });
      if (r.conflict.value == null) lsDel(r.key); else lsSet(r.key, r.conflict.value);
      ver[r.key] = r.conflict.version;
      markSynced(r.key, r.conflict.version, r.conflict.value);
    });
    lsSet('ams:_ts', String(Date.now()));
    applying = false;
    notifyApp(list[0].key);
    toast('云端有更新，页面已刷新');
  }

  // 手造 StorageEvent 触发 App 自刷新。
  // 注：bundle 的 storage 监听显式忽略 key==='ams:_ts'，故除按约发 'ams:_ts' 外，
  // 再补发实际业务 key 的事件才能真正触发其 _sync 重载。
  function notifyApp(bizKey) {
    function fire(key) {
      try {
        window.dispatchEvent(new StorageEvent('storage', {
          key: key, newValue: key ? lsGet(key) : null,
          storageArea: window.localStorage, url: location.href
        }));
      } catch (e) { }
    }
    fire('ams:_ts');
    fire(bizKey || null);
  }

  /* ---------- 增量拉取 ---------- */
  var polling = false;
  async function pollChanges() {
    if (polling || !engineOn) return;
    polling = true;
    try {
      var res = await apiFetch('GET', '/ams/changes?since=' + seq);
      if (res.ok) {
        var j = await res.json();
        var changed = [];
        var keys = (j && j.keys) || {};
        applying = true;
        var fixedKeys = [];
        Object.keys(keys).forEach(function (k) {
          if (!syncable(k)) return;
          var e = keys[k];
          ver[k] = e.version;
          if (dirty.has(k)) return; // 本地有待推改动，冲突交给 push 端裁决
          markSynced(k, e.version, e.value);
          var cur = lsGet(k);
          var val = e.value == null ? null : normStored(k, e.value); // 别的电脑（旧版页面）推上来的旧写法日期
          if (val !== e.value) fixedKeys.push(k);
          if (val == null) { if (cur != null) { lsDel(k); changed.push(k); } }
          else if (cur !== val) { lsSet(k, val); changed.push(k); }
        });
        if (changed.length) lsSet('ams:_ts', String(Date.now()));
        applying = false;
        fixedKeys.forEach(markDirty); // 统一后的写法推回云端
        if (j && typeof j.seq === 'number') seq = j.seq;
        if (changed.length) { notifyApp(changed[0]); toast('云端有更新，页面已刷新'); }
        if (j && j.files && j.files.length) scheduleFileSync(1000);
      }
    } catch (e) { }
    polling = false;
  }

  /* ---------- 首次对账 ---------- */
  async function pushAll(entries) { // entries: [{key,value,baseVersion}]
    if (!entries.length) return;
    var sent = {};
    entries.forEach(function (c) { sent[c.key] = c.value; });
    try {
      var res = await apiFetch('POST', '/ams/push', { deviceId: devid, changes: entries });
      if (!res.ok) { entries.forEach(function (c) { dirty.add(c.key); }); return; } // 稍后由同步引擎重推
      var j = await res.json();
      if (j && typeof j.seq === 'number') seq = Math.max(seq, j.seq);
      pushResults(j).forEach(function (r) {
        if (r.ok) { ver[r.key] = r.newVersion; markSynced(r.key, r.newVersion, sent[r.key]); }
        else if (r.conflict) { // 并发抢先，按服务端为准
          applying = true;
          if (r.conflict.value == null) lsDel(r.key); else lsSet(r.key, r.conflict.value);
          applying = false;
          ver[r.key] = r.conflict.version;
          markSynced(r.key, r.conflict.version, r.conflict.value);
        }
      });
    } catch (e) { entries.forEach(function (c) { dirty.add(c.key); }); }
  }

  // 只换指定的几份数据（keys 省略 = 全部换成云端；云端没有的本机 key 一并清掉）
  function applyCloudAll(cloudKeys, keys) {
    applying = true;
    var local = collectLocal();
    var only = keys ? {} : null;
    if (keys) keys.forEach(function (k) { only[k] = 1; });
    Object.keys(cloudKeys).forEach(function (k) {
      if (!syncable(k) || (only && !only[k])) return;
      var v = cloudKeys[k].value;
      if (v == null) lsDel(k); else lsSet(k, v);
      markSynced(k, cloudKeys[k].version, v);
    });
    Object.keys(local).forEach(function (k) { // 云端没有的本地 key 一并清掉
      if (!(k in cloudKeys) && (!only || only[k])) { lsDel(k); delete synced[k]; }
    });
    writeJSON('amssync.synced', synced);
    lsSet('ams:_ts', String(Date.now()));
    applying = false;
  }

  /* 几份主要数据各有多少条，给人看：「电脑台账 220 台 · 部门 18 个 · 流转记录 340 条」 */
  var SUM = [['ams:assets', '电脑台账', '台'], ['ams:otherAssets', '其他资产', '件'], ['ams:sites', '部门', '个'],
    ['ams:movements', '流转记录', '条'], ['ams:inventories', '盘点任务', '个']];
  function summarize(get) {
    var out = [];
    SUM.forEach(function (x) {
      var v = get(x[0]), n = 0;
      if (v != null) { try { var j = JSON.parse(v); n = Array.isArray(j) ? j.length : 0; } catch (e) { n = 0; } }
      if (n || x[0] === 'ams:assets') out.push(x[1] + ' ' + n + ' ' + x[2]);
    });
    return out.join(' · ');
  }

  async function reconcile(snap) {
    var cloudKeys = {};
    Object.keys((snap && snap.keys) || {}).forEach(function (k) {
      if (syncable(k)) { cloudKeys[k] = snap.keys[k]; ver[k] = snap.keys[k].version; }
    });
    var local = collectLocal();
    var cloudHas = Object.keys(cloudKeys).length > 0;
    var localHas = Object.keys(local).length > 0;

    if (localHas && !cloudHas) {
      var up = await modal('首次同步', '检测到本机已有数据，而云端为空。\n是否将本机数据全量上传到云端？', [
        { label: '上传到云端', hint: '推荐：以本机数据初始化云端', value: 'up', primary: true },
        { label: '暂不上传', hint: '继续使用，本机后续改动仍会同步', value: 'skip' }
      ]);
      if (up === 'up') {
        await pushAll(Object.keys(local).map(function (k) { return { key: k, value: local[k], baseVersion: 0 }; }));
      }
      return;
    }
    if (cloudHas && !localHas) { applyCloudAll(cloudKeys); return; }
    if (!cloudHas && !localHas) return;

    // 两边都有：逐份数据看本机是「旧了」「改过」还是「两边都改了」（见 amssync.synced 的说明）
    var take = [], send = [], clash = [];
    var union = {};
    Object.keys(local).forEach(function (k) { union[k] = 1; });
    Object.keys(cloudKeys).forEach(function (k) { union[k] = 1; });
    for (var k in union) {
      var lv = k in local ? local[k] : null;
      var cv = k in cloudKeys ? cloudKeys[k].value : null;
      var cVer = k in cloudKeys ? cloudKeys[k].version : 0;
      if (lv === cv) { if (cv != null) markSynced(k, cVer, cv); continue; }
      var s = synced[k];
      if (s && s.h === fp(lv)) take.push(k);            // 本机没改过，只是旧了 → 用云端
      else if (s && s.v === cVer && cVer) send.push(k); // 云端没变过，本机有没推上去的改动 → 推本机
      else clash.push(k);                               // 两边都变了，或者这台电脑以前没记录（旧版页面）
    }
    if (take.length) applyCloudAll(cloudKeys, take);
    if (send.length) {
      await pushAll(send.map(function (k2) {
        return { key: k2, value: k2 in local ? local[k2] : null, baseVersion: cloudKeys[k2] ? cloudKeys[k2].version : 0 };
      }));
    }
    if (!clash.length) return;

    var sumC = summarize(function (k2) { return k2 in cloudKeys ? cloudKeys[k2].value : null; });
    var sumL = summarize(function (k2) { return k2 in local ? local[k2] : null; });
    var pick = await modal('数据不一致',
      '这台电脑上的资产数据和云端（大家共用的那一份）对不上。\n一般应选「使用云端数据」：这台电脑多半是很久没打开、数据旧了。\n\n' +
      '云端：' + sumC + '\n本机：' + sumL + '\n\n被换掉的那一份会先自动下载一个 JSON 文件留底。', [
      { label: '使用云端数据（推荐）', hint: '这台电脑上的数据先下载备份，再换成云端的', value: 'cloud', primary: true },
      { label: '用本机数据覆盖云端…', hint: '所有电脑看到的都会变成这台电脑的数据，下一步还要再确认', value: 'local' }
    ]);
    if (pick === 'local') {
      var sure = await modal('确定用本机数据覆盖云端？',
        '覆盖以后，所有电脑上看到的资产数据都会变成这台电脑上的这一份。\n\n云端现在：' + sumC + '\n这台电脑：' + sumL +
        '\n\n只有确定这台电脑上的才是最新、最全的数据时才这样做。拿不准就选「不覆盖」。', [
        { label: '不覆盖，使用云端数据', value: 'cloud', primary: true },
        { label: '确定覆盖云端', hint: '云端这份会先下载备份；服务器也保留着最近的版本，可让管理员还原', value: 'local' }
      ]);
      if (sure !== 'local') pick = 'cloud';
    }
    if (pick === 'local') {
      var cloudDump = {};
      Object.keys(cloudKeys).forEach(function (k2) { cloudDump[k2] = cloudKeys[k2].value; });
      downloadJSON('ams-cloud-backup-' + ts() + '.json', { type: 'ams-cloud-backup', at: new Date().toISOString(), keys: cloudDump });
      await pushAll(clash.map(function (k2) {
        return { key: k2, value: k2 in local ? local[k2] : null, baseVersion: (cloudKeys[k2] && cloudKeys[k2].version) || 0 };
      }));
    } else { // 默认云端
      downloadJSON('ams-local-backup-' + ts() + '.json', { type: 'ams-local-backup', at: new Date().toISOString(), keys: local });
      applyCloudAll(cloudKeys, clash);
    }
  }

  /* 本机已有数据里的旧写法日期统一一遍（统一后的会推回云端，其他电脑跟着更新） */
  function normalizeAllStored() {
    Object.keys(DATE_FIELDS).forEach(function (k) {
      var cur = lsGet(k);
      var fixed = normStored(k, cur);
      if (fixed !== cur) { lsSet(k, fixed); markDirty(k); }
    });
  }

  /* ---------- 鉴权 + snapshot 主循环 ---------- */
  async function ensureAuthAndSnapshot() {
    for (; ;) {
      if (!getRT()) { await showLogin(); }
      else if (!auth.access) {
        var ok = await refreshTokens();
        if (!ok) { if (!getRT()) continue; await new Promise(function (r) { setTimeout(r, 3000); }); continue; }
      }
      var res;
      try { res = await apiFetch('GET', '/ams/snapshot'); }
      catch (e) { await new Promise(function (r) { setTimeout(r, 3000); }); continue; }
      if (res.status === 200) return res.json();
      if (res.status === 403) { setRT(null); auth.access = null; await showLogin(ERR_TEXT.FORBIDDEN); continue; }
      if (res.status === 401) { setRT(null); auth.access = null; continue; }
      await new Promise(function (r) { setTimeout(r, 3000); }); // 5xx 等，稍后重试
    }
  }

  /* ---------- IndexedDB ams-files 对账制同步（不 hook IDB） ---------- */
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open('ams-files', 1);
      req.onupgradeneeded = function () { // 与 bundle 完全一致的 schema
        req.result.createObjectStore('files', { keyPath: 'id' }).createIndex('byAsset', 'assetId');
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  async function idbGetAll() {
    try {
      var db = await idbOpen();
      return await new Promise(function (resolve) {
        var r = db.transaction('files').objectStore('files').getAll();
        r.onsuccess = function () { resolve(r.result || []); };
        r.onerror = function () { resolve([]); };
      });
    } catch (e) { return []; }
  }
  async function idbPut(rec) {
    try {
      var db = await idbOpen();
      return await new Promise(function (resolve) {
        var r = db.transaction('files', 'readwrite').objectStore('files').put(rec);
        r.onsuccess = function () { resolve(true); };
        r.onerror = function () { resolve(false); };
      });
    } catch (e) { return false; }
  }
  async function idbDel(id) {
    try {
      var db = await idbOpen();
      return await new Promise(function (resolve) {
        var r = db.transaction('files', 'readwrite').objectStore('files').delete(id);
        r.onsuccess = function () { resolve(true); };
        r.onerror = function () { resolve(false); };
      });
    } catch (e) { return false; }
  }

  function dataUrlToBlob(dataUrl) {
    var m = /^data:([^;,]*)(;base64)?,(.*)$/.exec(dataUrl || '');
    if (!m) return new Blob([dataUrl || ''], { type: 'application/octet-stream' });
    var mime = m[1] || 'application/octet-stream';
    if (!m[2]) return new Blob([decodeURIComponent(m[3])], { type: mime });
    var bin = atob(m[3]);
    var u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new Blob([u8], { type: mime });
  }
  function bufToDataUrl(buf, mime) {
    var u8 = new Uint8Array(buf), s = '', CH = 0x8000;
    for (var i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return 'data:' + (mime || 'application/octet-stream') + ';base64,' + btoa(s);
  }
  async function sha256Hex(blob) {
    try {
      var buf = await blob.arrayBuffer();
      var d = await crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(d)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    } catch (e) { return null; } // 非安全上下文等，退化为只按存在性对账
  }
  // Header 只能 ASCII：中文文件名等转成 \uXXXX 转义的 JSON
  function asciiJSON(obj) {
    return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, function (c) {
      return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
    });
  }

  var fileSyncing = false, fileSyncTimer = null;
  function scheduleFileSync(delay) {
    clearTimeout(fileSyncTimer);
    fileSyncTimer = setTimeout(fileSync, delay || 0);
  }
  async function fileSync() {
    if (fileSyncing || !engineOn) return;
    fileSyncing = true;
    try {
      var res = await apiFetch('GET', '/ams/files/manifest');
      if (!res.ok) throw new Error('manifest ' + res.status);
      var j = await res.json();
      var list = Array.isArray(j) ? j : ((j && j.files) || []);
      var server = {};
      list.forEach(function (f) { if (f && f.id != null) server[String(f.id)] = f; });
      var locals = await idbGetAll();
      var localMap = {};
      locals.forEach(function (r) { if (r && r.id != null) localMap[String(r.id)] = r; });
      var known = readJSON('amssync.files', {}); // id -> {sha256} 已同步指纹（区分“本地删了”和“从没有过”）
      var id, rec, sv;

      for (id in localMap) {
        rec = localMap[id]; sv = server[id];
        if (sv && sv.deleted) { await idbDel(id); delete known[id]; continue; } // 服务端墓碑 → 删本地
        var sha = (known[id] && known[id].sha256) || null;
        var blob = null;
        if (!sha) { blob = dataUrlToBlob(rec.dataUrl); sha = await sha256Hex(blob); }
        if (!sv) { // 服务端没有 → 上传
          blob = blob || dataUrlToBlob(rec.dataUrl);
          var meta = {};
          for (var mk in rec) if (mk !== 'dataUrl') meta[mk] = rec[mk];
          var pr = await apiFetch('PUT', '/ams/files/' + encodeURIComponent(id), undefined, {
            raw: blob,
            headers: { 'Content-Type': blob.type || 'application/octet-stream', 'X-Ams-Meta': asciiJSON(meta) }
          });
          if (pr.ok) known[id] = { sha256: sha };
        } else if (sha && sv.sha256 && sv.sha256 !== sha) { // 内容不一致 → 服务端为准
          var got = await pullFile(id);
          if (got) known[id] = { sha256: sv.sha256 };
        } else {
          known[id] = { sha256: sv.sha256 || sha };
        }
      }
      for (id in server) {
        sv = server[id];
        if (localMap[id]) continue;
        if (sv.deleted) { delete known[id]; continue; }
        if (known[id]) { // 本地曾同步过又没了 → 本地删除，同步到服务端
          var dr = await apiFetch('DELETE', '/ams/files/' + encodeURIComponent(id));
          if (dr.ok || dr.status === 404) delete known[id];
        } else { // 服务端新文件 → 拉取
          if (await pullFile(id)) known[id] = { sha256: sv.sha256 };
        }
      }
      writeJSON('amssync.files', known);
    } catch (e) { }
    fileSyncing = false;
  }
  async function pullFile(id) {
    try {
      var res = await apiFetch('GET', '/ams/files/' + encodeURIComponent(id));
      if (!res.ok) return false;
      var metaH = res.headers.get('X-Ams-Meta');
      var meta = {};
      try { meta = metaH ? JSON.parse(metaH) : {}; } catch (e) { }
      var buf = await res.arrayBuffer();
      var mime = meta.type || res.headers.get('Content-Type') || 'application/octet-stream';
      var rec = Object.assign({}, meta, { id: meta.id || id, dataUrl: bufToDataUrl(buf, mime) });
      return idbPut(rec);
    } catch (e) { return false; }
  }

  /* ---------- presence 心跳 + 多设备黄条 ---------- */
  async function heartbeat() {
    try {
      var res = await apiFetch('PUT', '/ams/presence', { deviceId: devid });
      if (!res.ok) return;
      var j = await res.json();
      var now = Date.now();
      var others = ((j && j.others) || []).filter(function (o) {
        if (!o || o.deviceId === devid) return false;
        var t = typeof o.lastSeen === 'number' ? o.lastSeen : Date.parse(o.lastSeen);
        return isNaN(t) ? true : (now - t < 5 * 60 * 1000); // 解析失败时信服务端（表本身 5min 过期）
      });
      showBanner(others.length > 0);
    } catch (e) { }
  }

  /* ---------- 卸载兜底 flush ---------- */
  function flushOnExit() {
    if (!dirty.size || !engineOn) return;
    var payload = JSON.stringify({ deviceId: devid, changes: buildChanges() });
    var sent = false;
    try { // fetch keepalive 可带 Bearer，优先
      fetch(API + '/ams/push', {
        method: 'POST', keepalive: true,
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + auth.access, 'X-Device-Id': devid },
        body: payload
      });
      sent = true;
    } catch (e) { }
    if (!sent && navigator.sendBeacon) {
      try { navigator.sendBeacon(API + '/ams/push', new Blob([payload], { type: 'application/json' })); } catch (e) { }
    }
  }

  /* =====================================================================
   * 编号防呆（浏览器端）
   * 核心计算和服务器上的 manage.sh ams-tidy 是同一份：server/src/services/ams-tidy-core.js，
   * 构建（tools/inject-shim.js）时内联到下面这一行（定义 var TIDY）。
   * ===================================================================== */
  /* ---- 内联自 server/src/services/ams-tidy-core.js（勿在 dist 里改） ---- */
/* =====================================================================
 * ams-tidy-core — 资产盘点（/pandian/）数据整理的纯计算部分
 *
 * 一份代码两处用（规则永远一致）：
 *   · 服务器：src/scripts/ams-tidy.js（bash manage.sh ams-tidy 检查 / 修正）直接 require；
 *   · 浏览器：ams/tools/inject-shim.js 构建时把本文件内联进 dist/shim.js（替换 @@TIDY-CORE@@），
 *     App 保存电脑台账时提示「编号前缀和类别不符 / 一号多台」并可一键更正。
 * 只做计算：不碰 DOM、不联网、不读写存储；写法保持 ES5（老电脑上的浏览器也能跑）。
 *
 * 规则：
 *   · 一号多台 → 拆成每台一条：第 1 台保留原编号（id、历史、流转都不变），其余每台取新的
 *     资产编号 YH-<类别简码>-xxxxx 和部门资产编号 <部门简码>-xxxxx；
 *   · 编号前缀和类别不符 → 按当前类别重新编号，旧编号记入「历史资产编号」（其他资产记入备注）；
 *   · 取号同 App 的 cd()：前缀下现有最大号 + 1、补零 5 位；另外把历史编号也算进去，改掉的号不再复用；
 *   · 进行中 / 暂停的盘点任务跟着更新（核对结果复制给拆出的几台、快照里的编号换成新号）；
 *     已完成 / 已终止的盘点是存档，不动。
 * ===================================================================== */
var TIDY = (function () {
  // 和 App 内置默认值一致（App：dd() = {...As, ...ams:catCodes}；ud() = {...Ps, ...ams:otherCatCodes}）
  var DEF_CAT = { '笔记本': 'BJB', '台式机': 'TSJ', '一体机': 'YTJ', '服务器': 'FWQ', '显示器': 'XSQ', '其他': 'QT' };
  var DEF_OCAT = { '服务器': 'FWQ', '物联网': 'IOT', '打印机': 'DYJ', '办公家具': 'BGJ', '网络设备': 'WLSB', '其他': 'QT' };
  var MAX_SPLIT = 100;
  var CL_KEEP = 2000; // App logCL 只留 2000 条
  var SNAP_FIELDS = ['id', 'code', 'qty', 'siteId', 'areaId', 'status', 'category', 'model', 'name', '_name', 'holder', 'location', 'sn', 'roomId'];

  function str(v) { return String(v == null ? '' : v).trim(); }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  function over(a, b) { var o = {}, k; for (k in a) o[k] = a[k]; for (k in b) o[k] = b[k]; return o; }
  function copy(a) { var o = {}, k; for (k in a) o[k] = a[k]; return o; }
  function pad(n, w) { var s = String(n); while (s.length < w) s = '0' + s; return s; }
  function up(s) { return str(s).toUpperCase(); }
  function qtyOf(a) { var n = Number(a && a.qty); return isFinite(n) && n >= 1 ? Math.floor(n) : 1; }
  function ignored(a, what) { return arr(a && a.tidyIgnore).indexOf(what) >= 0; }
  function histTokens(v) { return str(v).split(/[\s,，、;；|/／]+/).filter(Boolean); }
  function remarkOldCodes(v) {
    var out = [], re = /原编号[:：]\s*([A-Za-z0-9_\-]+)/g, m;
    while ((m = re.exec(String(v || '')))) out.push(m[1]);
    return out;
  }
  function addNote(old, note) { old = str(old); return old ? old + '；' + note : note; }
  function addHist(old, code) {
    if (histTokens(old).map(up).indexOf(up(code)) >= 0) return str(old);
    return str(old) ? str(old) + '、' + code : code;
  }
  function active(task) { return task && task.status !== 'done' && task.status !== 'terminated'; }

  // 前缀下的下一个号；不区分大小写（App 判重也不区分）；values 里可以混入历史编号
  function nextCode(prefix, values, width) {
    width = width || 5;
    var P = prefix.toUpperCase(), max = 0;
    arr(values).forEach(function (v) {
      var n = up(v);
      if (n.indexOf(P) !== 0) return;
      var m = n.slice(P.length).match(/^(\d+)$/);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    return prefix + pad(max + 1, width);
  }

  // SN 恰好能拆成 n 个才拆（逗号、顿号、分号、空格、换行分隔）
  function splitSN(sn, n) {
    var p = str(sn).split(/[\s,，、;；]+/).filter(Boolean);
    return p.length === n ? p : null;
  }

  function ctxOf(data) {
    data = data || {};
    var c = {
      assets: arr(data.assets), others: arr(data.otherAssets), approvals: arr(data.approvals),
      inventories: arr(data.inventories), sites: {}, areas: {},
      cc: over(DEF_CAT, obj(data.catCodes)), occ: over(DEF_OCAT, obj(data.otherCatCodes))
    };
    arr(data.sites).forEach(function (s) { if (s && s.id != null) c.sites[s.id] = s; });
    arr(data.areas).forEach(function (s) { if (s && s.id != null) c.areas[s.id] = s; });
    return c;
  }
  function siteName(c, id) { var s = c.sites[id]; return s ? str(s.name) : ''; }
  function pendingApproval(c, id) {
    var needle = JSON.stringify(String(id));
    return c.approvals.some(function (ap) {
      return ap && ap.status === 'pending' && JSON.stringify(ap).indexOf(needle) >= 0;
    });
  }
  // 这条资产在哪些进行中 / 暂停的盘点任务里（App：快照任务看 snap，其余按部门 / 区域范围动态算）
  function tasksOf(c, a, isOther) {
    return c.inventories.filter(function (t) {
      if (!active(t)) return false;
      var area = (t.kind || 'dept') === 'area';
      if (area !== !!isOther) return false;
      if (t.mode === 'snapshot' && Array.isArray(t.snap)) return t.snap.some(function (x) { return x && x.id === a.id; });
      return area ? arr(t.areaIds).indexOf(a.areaId) >= 0 : arr(t.siteIds).indexOf(a.siteId) >= 0;
    }).map(function (t) { return str(t.name) || str(t.docNo) || String(t.id); });
  }

  /* ---------- 检测 ---------- */
  function splitItem(c, a) {
    var n = qtyOf(a), site = c.sites[a.siteId], item = {
      id: a.id, code: str(a.code), model: str(a.model || a.name), category: str(a.category),
      site: siteName(c, a.siteId), holder: str(a.holder), qty: n, sn: str(a.sn),
      catCode: str(c.cc[a.category]), siteCode: site ? str(site.code) : '', block: '', warn: [], tasks: tasksOf(c, a, false)
    };
    var kids = c.assets.filter(function (x) { return x && x.splitFrom === a.id; });
    if (kids.length) item.block = '这条以前已经拆过（拆出了 ' + kids.map(function (x) { return x.code; }).join('、') +
      '），数量又变回了 ' + n + '：可能是拆分时有电脑开着这条的编辑窗口又保存了一次。请打开这条把数量改回 1，不要再拆';
    else if (n > MAX_SPLIT) item.block = '数量是 ' + n + '，太大了，请先确认是不是录错了';
    else if (!item.catCode) item.block = '设备形态「' + (item.category || '未填') + '」还没有简码，请先到「设置管理 → 设备形态与简码」补上';
    else if (!site) item.block = '没有填使用部门，请先打开这条选好使用部门';
    else if (!item.siteCode) item.block = '使用部门「' + item.site + '」还没有简码，请先到「设置管理」里给这个部门补上简码';
    if (!item.block) {
      if (item.sn && !splitSN(item.sn, n)) item.warn.push('SN 拆不成 ' + n + ' 个：第 1 台保留原 SN，其余 SN 留空，拆完请补填');
      if (!item.sn) item.warn.push('没有填 SN，拆完请逐台补填');
      if (pendingApproval(c, a.id)) item.warn.push('有待审批的申请，审批通过后只作用于第 1 台（原编号）');
    }
    return item;
  }

  // 简码 → 类别名（反查；同一简码多个类别时都列出）
  function catsOfCode(cc, code) {
    var out = [], k;
    for (k in cc) if (up(cc[k]) === up(code)) out.push(k);
    return out;
  }
  // 型号 / 名称里出现的类别字样（「笔记本」取「笔记」、「台式机」取「台式」……）
  function catWord(name) { name = str(name); return name.length >= 3 ? name.slice(0, 2) : name; }
  function mentions(a, name) {
    var w = catWord(name);
    if (!w || w === '其他') return false;
    return (str(a.model) + ' ' + str(a.name) + ' ' + str(a.spec)).toLowerCase().indexOf(w.toLowerCase()) >= 0;
  }

  function prefixItemAsset(c, a) {
    var m = /^YH-([A-Za-z0-9]+)-(\d+)$/i.exec(str(a.code));
    var exp = str(c.cc[a.category]);
    if (!m || !exp || up(m[1]) === up(exp)) return null;
    var curCats = catsOfCode(c.cc, m[1]);
    var item = {
      kind: 'asset', id: a.id, code: str(a.code), model: str(a.model || a.name), category: str(a.category),
      site: siteName(c, a.siteId), holder: str(a.holder), cur: up(m[1]), curCat: curCats.join('/'), exp: exp,
      newPrefix: 'YH-' + exp + '-', block: '', suspect: '', warn: pendingApproval(c, a.id) ? ['有待审批的申请'] : [], tasks: tasksOf(c, a, false)
    };
    // 型号写着编号那个类别（比如编号 BJB、型号「XX 笔记本」），而不像现在的类别：可能是类别选错了，不是编号错了
    var hit = curCats.filter(function (n) { return mentions(a, n); })[0];
    if (hit && !mentions(a, a.category))
      item.suspect = '型号「' + item.model + '」看着像' + hit + '：可能是设备形态选错了（应为' + hit + '），而不是编号错了。请先在台账里核对设备形态';
    return item;
  }
  function prefixItemOther(c, a) {
    var m = /^([A-Za-z0-9]+)-([A-Za-z0-9]+)-(\d+)$/.exec(str(a.code));
    var exp = str(c.occ[a.category]);
    if (!m || !exp || up(m[2]) === up(exp)) return null;
    var area = c.areas[a.areaId], areaCode = area ? str(area.code) : '';
    return {
      kind: 'other', id: a.id, code: str(a.code), model: str(a.name || a.model), category: str(a.category),
      site: area ? str(area.name) : siteName(c, a.siteId), holder: str(a.holder), cur: up(m[2]), exp: up(exp),
      newPrefix: areaCode ? up(areaCode) + '-' + up(exp) + '-' : '',
      block: areaCode ? '' : '使用区域' + (area ? '「' + str(area.name) + '」' : '') + '还没有简码，请先到「设置管理 → 使用区域管理」补上',
      warn: [], tasks: tasksOf(c, a, true)
    };
  }

  function detect(data) {
    var c = ctxOf(data), split = [], prefix = [];
    c.assets.forEach(function (a) {
      if (!a || a.status === 'retired') return;
      if (qtyOf(a) > 1 && !ignored(a, 'split')) split.push(splitItem(c, a));
      if (!ignored(a, 'prefix')) { var p = prefixItemAsset(c, a); if (p) prefix.push(p); }
    });
    c.others.forEach(function (a) {
      if (!a || a.status === 'retired' || ignored(a, 'prefix')) return;
      var p = prefixItemOther(c, a); if (p) prefix.push(p);
    });
    var units = c.assets.reduce(function (s, a) { return s + (a && a.status !== 'retired' ? qtyOf(a) : 0); }, 0);
    return {
      split: split, prefix: prefix, count: split.length + prefix.length, units: units,
      openTasks: c.inventories.filter(active).map(function (t) { return { name: str(t.name) || str(t.docNo), status: t.status, mode: t.mode || 'dynamic', kind: t.kind || 'dept' }; })
    };
  }

  function snapEntry(a) { var o = {}; SNAP_FIELDS.forEach(function (k) { o[k] = a[k]; }); return o; }

  /* ---------- 执行（在最新数据上重算，不信任界面上可能过期的数据） ----------
     act = { split:[id], recode:[id], recodeOther:[id], fresh:[id], ignore:[{kind:'asset'|'other', id, what:'split'|'prefix'}] }
       fresh：刚录入、还没贴标签的记录，改号时不把旧号记入历史
     env = { actor, newId(prefix), ts(), today(), nowMs }
     返回 { assets|null, otherAssets|null, inventories|null, mv:{add,clone,recode}, cl:{add}, rows, errors }，或 { fatal } */
  function apply(data, act, env) {
    act = act || {};
    var c = ctxOf(data);
    var assets = c.assets.slice(), others = c.others.slice();
    var invs = c.inventories.map(function (t) { return t; });
    var out = { assets: null, otherAssets: null, inventories: null, mv: { add: [], clone: [], recode: {} }, cl: { add: [] }, rows: [], errors: [] };
    var touchedA = false, touchedO = false, touchedI = false;
    var idxA = {}, idxO = {};
    function reindex() { idxA = {}; assets.forEach(function (a, i) { if (a && a.id != null) idxA[a.id] = i; }); }
    reindex();
    others.forEach(function (a, i) { if (a && a.id != null) idxO[a.id] = i; });
    var fresh = {}; arr(act.fresh).forEach(function (id) { fresh[id] = 1; });
    // 已占用的号：当前编号 + 历史编号（电脑）/ 备注里的原编号（其他资产）
    var usedA = [], usedD = [], usedO = [];
    assets.forEach(function (a) {
      if (!a) return;
      usedA.push(a.code); usedD.push(a.deptAssetCode);
      histTokens(a.historyCode).forEach(function (t) { usedA.push(t); });
    });
    others.forEach(function (a) { if (a) { usedO.push(a.code); remarkOldCodes(a.remark).forEach(function (t) { usedO.push(t); }); } });

    function log(asset, action, remark) {
      out.mv.add.push({
        id: env.newId('mv'), createdAt: env.ts(), type: 'log', date: env.today(), action: action,
        operator: env.actor || '系统', assetCode: asset.code || '', assetId: asset.id || '', remark: remark || action
      });
    }
    function chlog(before, after) {
      out.cl.add.push({
        id: env.newId('cl'), at: env.ts(), type: before ? 'asset_edit' : 'asset_create',
        code: (after && after.code) || (before && before.code) || '', actor: env.actor || '',
        before: before || null, after: after || null
      });
    }
    function err(id, code, msg) { out.errors.push({ id: id, code: code || '', msg: msg }); }
    function editTask(i, fn) { var t = copy(invs[i]); fn(t); invs[i] = t; touchedI = true; }
    function taskName(t) { return str(t.name) || str(t.docNo) || String(t.id); }

    // 1) 保留、不再提示
    arr(act.ignore).forEach(function (g) {
      var isO = g.kind === 'other', list = isO ? others : assets, i = (isO ? idxO : idxA)[g.id];
      if (i == null) return err(g.id, '', '找不到这条记录（可能已被删除）');
      var a = list[i], t = arr(a.tidyIgnore).slice();
      if (t.indexOf(g.what) < 0) t.push(g.what);
      var b = copy(a); b.tidyIgnore = t; list[i] = b;
      if (isO) touchedO = true; else { touchedA = true; chlog(a, b); }
      out.rows.push({ type: 'ignore', kind: g.kind, what: g.what, code: str(a.code), site: isO ? '' : siteName(c, a.siteId), holder: str(a.holder) });
    });

    // 2) 拆分
    arr(act.split).forEach(function (id) {
      var i = idxA[id];
      if (i == null) return err(id, '', '找不到这条记录（可能已被删除）');
      var a = assets[i];
      if (a.status === 'retired' || qtyOf(a) <= 1 || ignored(a, 'split')) return err(id, a.code, '已经不需要拆了（可能别的电脑刚处理过）');
      var item = splitItem(c, a);
      if (item.block) return err(id, a.code, item.block);
      var acode = str(a.code), n = item.qty, sn = splitSN(a.sn, n), prefix = 'YH-' + item.catCode + '-', dprefix = item.siteCode + '-';
      var one = typeof a.qty === 'string' ? '1' : 1;
      var kids = [];
      for (var k = 2; k <= n; k++) {
        var code = nextCode(prefix, usedA), dcode = nextCode(dprefix, usedD);
        usedA.push(code); usedD.push(dcode);
        var u = copy(a);
        u.id = env.newId('as'); u.createdAt = env.ts();
        if (u.createdTs != null) u.createdTs = env.nowMs;
        u.code = code; u.deptAssetCode = dcode; u.fixedAssetCode = ''; u.historyCode = '';
        u.qty = one; u.sn = sn ? sn[k - 1] : '';
        u.splitFrom = a.id;
        u.remark = addNote(a.remark, '数量拆分：由 ' + acode + ' 拆出（第 ' + k + '/' + n + ' 台）');
        delete u.tidyIgnore;
        kids.push(u);
      }
      var kidCodes = kids.map(function (x) { return x.code; }).join('、');
      var first = copy(a);
      first.qty = one;
      if (sn) first.sn = sn[0];
      first.remark = addNote(a.remark, '数量拆分：原数量 ' + n + '，另 ' + (n - 1) + ' 台为 ' + kidCodes);
      assets[i] = first;
      Array.prototype.splice.apply(assets, [i + 1, 0].concat(kids)); // 新记录紧跟在原记录后面
      reindex();
      touchedA = true;
      chlog(a, first);
      log(first, '数量拆分', '数量 ' + n + ' 拆成每台一条：本条为第 1/' + n + ' 台、保留原编号，另 ' + (n - 1) + ' 台为 ' + kidCodes);
      out.rows.push({ type: 'split', from: acode, code: first.code, deptAssetCode: first.deptAssetCode, site: item.site, holder: str(first.holder), sn: str(first.sn), k: 1, n: n, label: '原标签不变' });
      kids.forEach(function (u, j) {
        chlog(null, u);
        log(u, '数量拆分', '由 ' + acode + ' 拆出（第 ' + (j + 2) + '/' + n + ' 台）');
        out.mv.clone.push({ fromAssetId: a.id, toAssetId: u.id, toCode: u.code, note: '由 ' + acode + ' 拆出，入库记录随原记录复制' });
        out.rows.push({ type: 'split', from: acode, code: u.code, deptAssetCode: u.deptAssetCode, site: item.site, holder: str(u.holder), sn: str(u.sn), k: j + 2, n: n, label: '要贴新标签' });
      });
      // 进行中 / 暂停的盘点任务：核对结果复制给拆出的几台；快照任务把这一条换成逐台的条目
      invs.forEach(function (t, ti) {
        if (!active(t) || (t.kind || 'dept') === 'area') return;
        var hasSnap = t.mode === 'snapshot' && Array.isArray(t.snap);
        var si = hasSnap ? t.snap.map(function (x) { return x && x.id; }).indexOf(a.id) : -1;
        var res = obj(t.results)[a.id];
        if (!res && si < 0) return;
        editTask(ti, function (nt) {
          if (res) {
            nt.results = copy(obj(t.results));
            kids.forEach(function (u) { if (!nt.results[u.id]) nt.results[u.id] = copy(res); });
          }
          if (si >= 0) {
            nt.snap = t.snap.slice();
            var e1 = copy(t.snap[si]); e1.qty = one; if (sn) e1.sn = sn[0];
            nt.snap.splice.apply(nt.snap, [si, 1, e1].concat(kids.map(snapEntry)));
          }
        });
        out.rows.push({ type: 'task', code: acode, task: taskName(t), note: '拆出的 ' + kidCodes + (res ? ' 沿用原记录的核对结果' : ' 加入任务（待核对）') });
      });
    });

    // 3) 重新编号（电脑）
    arr(act.recode).forEach(function (id) {
      var i = idxA[id];
      if (i == null) return err(id, '', '找不到这条记录（可能已被删除）');
      var a = assets[i], p = (a.status === 'retired' || ignored(a, 'prefix')) ? null : prefixItemAsset(c, a);
      if (!p) return err(id, a.code, '编号已经和类别一致，不用改了（可能别的电脑刚处理过）');
      var code = nextCode(p.newPrefix, usedA); usedA.push(code);
      var b = copy(a); b.code = code;
      if (!fresh[id]) b.historyCode = addHist(a.historyCode, str(a.code));
      assets[i] = b; touchedA = true;
      out.mv.recode[a.id] = { from: str(a.code), to: code };
      chlog(a, b);
      log(b, '编号更正', fresh[id]
        ? '录入时编号前缀和类别「' + a.category + '」不符，已更正：' + a.code + ' → ' + code
        : '类别为「' + a.category + '」，编号前缀不符：原编号 ' + a.code + ' → 新编号 ' + code + '（原编号已记入历史资产编号）');
      out.rows.push({ type: 'recode', kind: 'asset', from: a.code, code: code, deptAssetCode: str(a.deptAssetCode), category: str(a.category), site: p.site, holder: p.holder, sn: str(a.sn), label: fresh[id] ? '刚录入，按新编号贴标签' : '要换标签' });
      recodeTasks(a, code, false);
    });

    // 4) 重新编号（其他资产）
    arr(act.recodeOther).forEach(function (id) {
      var i = idxO[id];
      if (i == null) return err(id, '', '找不到这条记录（可能已被删除）');
      var a = others[i], p = (a.status === 'retired' || ignored(a, 'prefix')) ? null : prefixItemOther(c, a);
      if (!p) return err(id, a.code, '编号已经和分类一致，不用改了（可能别的电脑刚处理过）');
      if (p.block) return err(id, a.code, p.block);
      var code = nextCode(p.newPrefix, usedO); usedO.push(code);
      var b = copy(a); b.code = code; b.remark = addNote(a.remark, '原编号：' + str(a.code));
      others[i] = b; touchedO = true;
      out.rows.push({ type: 'recode', kind: 'other', from: a.code, code: code, category: str(a.category), site: p.site, holder: p.holder, label: '要换标签' });
      recodeTasks(a, code, true);
    });

    // 快照盘点任务里显示的是建任务时的编号：换成新号（找旧标签的那台，搜索框会提示新编号）
    function recodeTasks(a, code, isOther) {
      invs.forEach(function (t, ti) {
        if (!active(t) || !(t.mode === 'snapshot' && Array.isArray(t.snap))) return;
        if (((t.kind || 'dept') === 'area') !== isOther) return;
        var si = t.snap.map(function (x) { return x && x.id; }).indexOf(a.id);
        if (si < 0) return;
        editTask(ti, function (nt) { nt.snap = t.snap.slice(); var e = copy(t.snap[si]); e.code = code; nt.snap[si] = e; });
        out.rows.push({ type: 'task', code: a.code, task: taskName(t), note: '任务里的编号换成 ' + code });
      });
    }

    // 写前自检：这次新产生的资产编号、部门资产编号不能和已有的重复（不区分大小写）
    var mine = {};
    out.rows.forEach(function (r) { if (r.type === 'split' || r.type === 'recode') { mine[up(r.code)] = 1; if (r.type === 'split') mine[up(r.deptAssetCode)] = 1; } });
    function dupCheck(list, field, what) {
      var seen = {};
      list.forEach(function (a) {
        var k = a && up(a[field]);
        if (!k) return;
        if (seen[k] && mine[k] && !out.fatal) out.fatal = '生成的' + what + '「' + a[field] + '」和已有记录重复，已停止，什么都没改';
        seen[k] = 1;
      });
    }
    if (touchedA) { dupCheck(assets, 'code', '资产编号'); dupCheck(assets, 'deptAssetCode', '部门资产编号'); }
    if (touchedO) dupCheck(others, 'code', '其他资产编号');
    if (out.fatal) return { fatal: out.fatal, errors: out.errors, rows: [] };
    out.assets = touchedA ? assets : null;
    out.otherAssets = touchedO ? others : null;
    out.inventories = touchedI ? invs : null;
    return out;
  }

  /* 流转记录：改号的把 assetCode 换成新号（App「数据健康」要求和当前编号一致，原号记在 assetCodeWas）；
     拆出的新记录复制原记录的入库 / 签收流水（插在原条目旁边、日期不变，不算新入库）；日志放最前面（同 App） */
  function applyMv(list, mv, env) {
    list = arr(list).slice();
    var rc = (mv && mv.recode) || {};
    list = list.map(function (m) {
      if (!m || !rc[m.assetId]) return m;
      var r = rc[m.assetId];
      if (m.assetCode === r.to) return m;
      var n = copy(m); if (n.assetCodeWas == null) n.assetCodeWas = m.assetCode; n.assetCode = r.to; return n;
    });
    arr(mv && mv.clone).forEach(function (cl) {
      for (var i = list.length - 1; i >= 0; i--) {
        var m = list[i];
        if (!m || m.assetId !== cl.fromAssetId || (m.type !== 'inbound' && m.type !== 'receipt')) continue;
        var n = copy(m);
        n.id = env.newId('mv'); n.assetId = cl.toAssetId; n.assetCode = cl.toCode;
        n.remark = addNote(m.remark, cl.note);
        delete n.assetCodeWas;
        list.splice(i, 0, n);
      }
    });
    return arr(mv && mv.add).slice().reverse().concat(list);
  }
  function applyCl(list, cl) {
    return arr(cl && cl.add).slice().reverse().concat(arr(list)).slice(0, CL_KEEP);
  }

  /* 日常防呆：App 保存电脑台账时和保存前比较。返回
     [{type:'prefix', id, code, category, exp, newCode, fresh}, {type:'split', id, code, qty}, {type:'reuse', id, code, owner, suggest}] */
  function watch(prevList, nextList, catCodes) {
    var cc = over(DEF_CAT, obj(catCodes)), prev = {}, hasPrev = Array.isArray(prevList), out = [];
    arr(prevList).forEach(function (a) { if (a && a.id != null) prev[a.id] = a; });
    var all = [], hist = {};
    arr(nextList).forEach(function (a) {
      if (!a) return;
      all.push(a.code);
      histTokens(a.historyCode).forEach(function (t) { all.push(t); hist[up(t)] = a; });
    });
    arr(nextList).forEach(function (a) {
      if (!a || a.status === 'retired' || a.id == null) return;
      var p = prev[a.id], isNew = hasPrev && !p;
      if (!p && !isNew) return; // 没有保存前的数据：不比较
      if ((isNew || p.category !== a.category || up(p.code) !== up(a.code)) && !ignored(a, 'prefix')) {
        var m = /^YH-([A-Za-z0-9]+)-(\d+)$/i.exec(str(a.code)), exp = str(cc[a.category]);
        if (m && exp && up(m[1]) !== up(exp))
          out.push({ type: 'prefix', id: a.id, code: str(a.code), category: str(a.category), exp: exp, newCode: nextCode('YH-' + exp + '-', all), fresh: isNew });
      }
      if (qtyOf(a) > 1 && (isNew || qtyOf(p) <= 1) && !ignored(a, 'split'))
        out.push({ type: 'split', id: a.id, code: str(a.code), qty: qtyOf(a) });
      if (a.code && (isNew || up(p.code) !== up(a.code))) {
        var h = hist[up(a.code)];
        if (h && h.id !== a.id) {
          var m2 = /^(.*-)(\d+)$/.exec(str(a.code));
          out.push({ type: 'reuse', id: a.id, code: str(a.code), owner: str(h.code), suggest: m2 ? nextCode(m2[1], all, m2[2].length) : '' });
        }
      }
    });
    return out;
  }

  // 输入的是不是某台资产的旧编号：返回 { code: 旧, now: 现在的编号 }；是当前编号或查不到返回 null
  function oldCodeHit(assets, others, q) {
    var k = up(q);
    if (!k || k.length < 4) return null;
    var lists = [arr(assets), arr(others)], i, j, a;
    for (i = 0; i < 2; i++) for (j = 0; j < lists[i].length; j++) { a = lists[i][j]; if (a && up(a.code) === k) return null; }
    for (j = 0; j < lists[0].length; j++) {
      a = lists[0][j];
      if (a && histTokens(a.historyCode).map(up).indexOf(k) >= 0) return { code: str(q), now: str(a.code), model: str(a.model), holder: str(a.holder) };
    }
    for (j = 0; j < lists[1].length; j++) {
      a = lists[1][j];
      if (a && remarkOldCodes(a.remark).map(up).indexOf(k) >= 0) return { code: str(q), now: str(a.code), model: str(a.name), holder: '' };
    }
    return null;
  }

  /* 有人在编辑窗口里改了资产编号（「重新生成编号」或手填）之后：流转记录改用新号、进行中的快照盘点任务里也换成新号。
     changes = [{ id, from, to }]；返回 { movements|null, inventories|null }（null = 不用改） */
  function onCodeChange(movements, inventories, changes, env) {
    var rc = {}, n = 0;
    arr(changes).forEach(function (x) { if (x && x.id != null && x.to) { rc[x.id] = { from: x.from, to: x.to }; n++; } });
    if (!n) return { movements: null, inventories: null };
    var mv0 = arr(movements), mv1 = applyMv(mv0, { recode: rc }, env);
    var mvChanged = mv1.some(function (m, i) { return m !== mv0[i]; });
    var invChanged = false;
    var inv1 = arr(inventories).map(function (t) {
      if (!active(t) || !(t.mode === 'snapshot' && Array.isArray(t.snap))) return t;
      if ((t.kind || 'dept') === 'area') return t;
      var hit = false, snap = t.snap.map(function (e) {
        if (!e || !rc[e.id] || e.code === rc[e.id].to) return e;
        hit = true; var x = copy(e); x.code = rc[e.id].to; return x;
      });
      if (!hit) return t;
      invChanged = true; var nt = copy(t); nt.snap = snap; return nt;
    });
    return { movements: mvChanged ? mv1 : null, inventories: invChanged ? inv1 : null };
  }

  // 换标签清单（Excel 能直接打开的 CSV，带 BOM）
  function csv(rows) {
    var q = function (v) { v = String(v == null ? '' : v); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    var lines = [['操作', '原编号', '新编号', '部门资产编号', '使用部门', '使用人', 'SN', '标签'].join(',')];
    arr(rows).forEach(function (r) {
      if (r.type !== 'split' && r.type !== 'recode') return;
      lines.push([r.type === 'split' ? '拆分（第 ' + r.k + '/' + r.n + ' 台）' : (r.kind === 'other' ? '重新编号（其他资产）' : '重新编号'),
        r.from, r.code, r.deptAssetCode || '', r.site || '', r.holder || '', r.sn || '', r.label].map(q).join(','));
    });
    return '﻿' + lines.join('\r\n') + '\r\n';
  }

  return {
    DEF_CAT: DEF_CAT, DEF_OCAT: DEF_OCAT, nextCode: nextCode, splitSN: splitSN, qtyOf: qtyOf,
    detect: detect, apply: apply, applyMv: applyMv, applyCl: applyCl, watch: watch, oldCodeHit: oldCodeHit,
    onCodeChange: onCodeChange, catsOfCode: catsOfCode, histTokens: histTokens, addHist: addHist, csv: csv
  };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = TIDY;


  var GEN_TITLE = '按设备形态简码自动生成'; // App 里「生成」按钮的 title（资产编号、固定资产编号两栏共用）

  function tidyList(k) { var v = readJSON(k, null); return Array.isArray(v) ? v : []; }
  function tidyCats() {
    var o = {}, k, st = readJSON('ams:catCodes', null);
    for (k in TIDY.DEF_CAT) o[k] = TIDY.DEF_CAT[k];
    if (st && typeof st === 'object' && !Array.isArray(st)) for (k in st) o[k] = st[k];
    return o;
  }
  function tidyUsed() { // 已占用的编号：当前编号 + 历史编号（改掉的号不再发出去）
    var all = [];
    tidyList('ams:assets').forEach(function (a) {
      if (!a) return;
      all.push(a.code);
      TIDY.histTokens(a.historyCode).forEach(function (t) { all.push(t); });
    });
    return all;
  }
  function tidyUp(s) { return String(s == null ? '' : s).trim().toUpperCase(); }
  function tidyNewId(p) { return p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  // 能不能改已有资产的编号：超级管理员，或「编辑资产」+ 部门范围是全部（= 资产管理员）。同 App 的权限计算
  function tidyCanRecode() {
    var ss = readJSON('ams:session', null), uid = ss && ss.userId;
    if (!uid) return false;
    var u = tidyList('ams:users').filter(function (x) { return x && x.id === uid && x.active; })[0];
    if (!u) return false;
    if (u.roleId === 'role_super') return true;
    var r = tidyList('ams:roles').filter(function (x) { return x && x.id === u.roleId; })[0];
    return !!(r && Array.isArray(r.perms) && r.perms.indexOf('assets.edit') >= 0 && r.siteScope === 'all');
  }
  // 给 React 受控的输入框 / 下拉框赋值：走原生 setter 再发事件，React 的 onChange 才收得到
  function tidySetValue(el, v) {
    var proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  }

  /* ---------- 提示条（右下角，可关；15 秒后自动收起） ---------- */
  function tidyNote(text, kind) {
    whenBody(function () {
      var box = document.getElementById('amst-notes');
      if (!box) { box = document.createElement('div'); box.id = 'amst-notes'; document.body.appendChild(box); }
      var el = document.createElement('div');
      el.className = 'amst-note' + (kind === 'warn' ? ' amst-warn' : '');
      var t = document.createElement('div'); t.textContent = text;
      var x = document.createElement('button'); x.type = 'button'; x.textContent = '×'; x.title = '关闭';
      x.onclick = function () { el.remove(); };
      el.appendChild(t); el.appendChild(x); box.appendChild(el);
      while (box.children.length > 4) box.firstChild.remove();
      setTimeout(function () { el.remove(); }, 15000);
    });
  }

  /* ---------- App 保存电脑台账时（setItem 包装里调用；必须同步返回要写入的值） ----------
     · 编辑窗口里改了编号（「重新生成编号」或手填）：旧编号记入「历史资产编号」，随后流转记录、进行中的盘点换成新号；
     · 保存后编号仍和设备形态不符、一号多台、用了别人历史里的旧编号：右下角提示。
     只看「这次只改了 1～20 条」的写入：导入、整份还原一次改很多条，不归这里管。 */
  function tidyOnSave(prevStr, nextStr) {
    if (!engineOn || typeof TIDY === 'undefined' || typeof nextStr !== 'string') return nextStr;
    var prev, next;
    try { prev = prevStr ? JSON.parse(prevStr) : null; next = JSON.parse(nextStr); } catch (e) { return nextStr; }
    if (!Array.isArray(prev) || !Array.isArray(next)) return nextStr;
    var pm = {};
    prev.forEach(function (a) { if (a && a.id != null) pm[a.id] = a; });
    var diff = [];
    next.forEach(function (a) {
      if (!a || a.id == null) return;
      var p = pm[a.id];
      if (!p || JSON.stringify(p) !== JSON.stringify(a)) diff.push(a);
    });
    if (!diff.length || diff.length > 20) return nextStr;
    var out = nextStr, changes = [];
    if (diff.length === 1 && pm[diff[0].id]) {
      var a = diff[0], p = pm[a.id], from = String(p.code == null ? '' : p.code).trim();
      if (from && tidyUp(from) !== tidyUp(a.code)) {
        var h = TIDY.addHist(a.historyCode, from);
        if (h !== String(a.historyCode == null ? '' : a.historyCode).trim()) {
          a.historyCode = h;
          out = JSON.stringify(next);
          notifyLater('ams:assets'); // App 内存里这条还没有历史编号：让它重读
        }
        changes.push({ id: a.id, from: from, to: String(a.code).trim() });
      }
    }
    var msgs = [];
    try { msgs = TIDY.watch(prev, next, readJSON('ams:catCodes', {})); } catch (e) { }
    if (changes.length || msgs.length) setTimeout(function () { tidyAfterSave(changes, msgs); }, 0);
    return out;
  }

  function tidyAfterSave(changes, msgs) {
    if (changes.length) {
      try {
        var r = TIDY.onCodeChange(tidyList('ams:movements'), tidyList('ams:inventories'), changes, { newId: tidyNewId });
        if (r.movements) { window.localStorage.setItem('ams:movements', JSON.stringify(r.movements)); notifyLater('ams:movements'); }
        if (r.inventories) { window.localStorage.setItem('ams:inventories', JSON.stringify(r.inventories)); notifyLater('ams:inventories'); }
      } catch (e) { console.error('[amssync] 改号后同步流转 / 盘点失败', e); }
      changes.forEach(function (c) {
        tidyNote('资产编号已从 ' + c.from + ' 改为 ' + c.to + '：旧编号已记入「历史资产编号」（用旧编号仍能搜到这台），' +
          '流转记录和进行中的盘点已改用新编号。别忘了给这台换标签。');
      });
    }
    var can = tidyCanRecode(), shown = 0;
    msgs.forEach(function (m) {
      if (shown >= 3) return;
      shown++;
      if (m.type === 'prefix') tidyNote('「' + m.code + '」的编号前缀和设备形态「' + m.category + '」（' + m.exp + '）不符。' +
        (can ? '打开这条，点资产编号下面的「重新生成编号」就能改成 ' + m.newCode : '请超级管理员或资产管理员打开这条，点「重新生成编号」更正'), 'warn');
      else if (m.type === 'split') tidyNote('「' + (m.code || '新资产') + '」数量是 ' + m.qty + '：一个编号对应多台。建议每台单独录一条（每台一个编号、一张标签）；' +
        '已经录了的，设备科可在服务器上执行 bash manage.sh ams-tidy 一键拆开', 'warn');
      else if (m.type === 'reuse') tidyNote('编号「' + m.code + '」以前是「' + m.owner + '」用过的旧编号（在它的历史资产编号里），用旧标签搜会搜出两台' +
        (m.suggest ? '。建议改成 ' + m.suggest : ''), 'warn');
    });
    if (msgs.length > shown) tidyNote('另有 ' + (msgs.length - shown) + ' 条编号问题：设备科可在服务器上执行 bash manage.sh ams-tidy 查看', 'warn');
  }

  /* ---------- 资产表单增强 ----------
     认法：同一个窗口里有「设备形态」（下拉框）和「资产编号」（输入框）两栏 = 电脑资产的录入 / 编辑窗口；
     资产编号旁边有 App 自己的「生成」按钮 = 录入新资产（编辑时 App 把它藏了）。 */
  function tidySpan(lab) { var s = lab && lab.firstElementChild; return s ? String(s.textContent || '').replace(/[*＊]/g, '').trim() : ''; }
  function tidyField(root, text) {
    var ls = root.querySelectorAll('label');
    for (var i = 0; i < ls.length; i++) if (tidySpan(ls[i]) === text) return ls[i];
    return null;
  }
  // 只认真正的录入 / 编辑窗口：往上 3 层内同时有「资产编号」输入框、只有这一个「设备形态」，而且字段多（≥ 12 栏）。
  // 台账页面的筛选栏里也有「设备形态」下拉框，不能把它当成表单
  function tidyForms() {
    var out = [], ls = document.querySelectorAll('label');
    for (var i = 0; i < ls.length; i++) {
      if (tidySpan(ls[i]) !== '设备形态' || !ls[i].querySelector('select')) continue;
      var root = ls[i].parentElement;
      for (var k = 0; k < 3 && root; k++, root = root.parentElement) {
        var labs = root.querySelectorAll('label'), code = null, cats = 0;
        for (var j = 0; j < labs.length; j++) {
          var t = tidySpan(labs[j]);
          if (t === '设备形态') cats++;
          else if (t === '资产编号' && labs[j].querySelector('input')) code = code ? 'dup' : labs[j];
        }
        if (!code) continue;
        if (code !== 'dup' && cats === 1 && labs.length >= 12) out.push({ root: root, cat: ls[i], code: code });
        break;
      }
    }
    return out;
  }
  function tidyHintBox(after, cls) {
    var nx = after.nextElementSibling;
    if (nx && nx.className && String(nx.className).indexOf(cls) >= 0) return nx;
    var b = document.createElement('div'); b.className = cls;
    after.parentNode.insertBefore(b, after.nextSibling);
    return b;
  }
  // 提示内容：parts = [{t:文字} | {b:按钮文字, fn}]；sig 不变就不重画（避免和 MutationObserver 互相触发）
  function tidyRender(box, kind, sig, parts) {
    if (box.getAttribute('data-sig') === sig) return;
    box.setAttribute('data-sig', sig);
    box.innerHTML = '';
    box.style.display = parts.length ? '' : 'none';
    box.setAttribute('data-kind', kind || '');
    parts.forEach(function (p) {
      if (p.t) { var s = document.createElement('span'); s.textContent = p.t; box.appendChild(s); }
      if (p.b) {
        var b = document.createElement('button'); b.type = 'button'; b.textContent = p.b;
        b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); p.fn(); });
        box.appendChild(b);
      }
    });
  }

  function tidyEnhance(f) {
    var sel = f.cat.querySelector('select'), input = f.code.querySelector('input'), root = f.root;
    if (!sel || !input) return;
    if (!root.getAttribute('data-amst')) {
      var gen = null, bs = f.code.querySelectorAll('button');
      for (var i = 0; i < bs.length; i++) if (bs[i].title === GEN_TITLE) gen = bs[i];
      root.setAttribute('data-amst', gen ? 'new' : 'edit');
      root.setAttribute('data-amst-orig', input.value || '');
      if (gen) {
        // 录入新资产：设备形态默认不选（App 原本默认「笔记本」，没改就点「生成」，台式机也成了 YH-BJB），先选了才能生成
        if (!sel.querySelector('option[data-amst]')) {
          var ph = document.createElement('option');
          ph.value = ''; ph.textContent = '请选择设备形态'; ph.disabled = true; ph.setAttribute('data-amst', '1');
          sel.insertBefore(ph, sel.firstChild);
        }
        if (!input.value) tidySetValue(sel, '');
        gen.addEventListener('click', function () { setTimeout(function () { tidyAfterGen(input); }, 30); });
      }
    }
    // 「固定资产编号」旁边的「生成」：它也按 YH-简码 编号、却只在固定资产编号里数，生成的号和别的电脑的资产编号撞号
    var fixed = tidyField(root, '固定资产编号');
    if (fixed) {
      var fb = fixed.querySelectorAll('button');
      for (var j = 0; j < fb.length; j++) if (fb[j].title === GEN_TITLE && fb[j].style.display !== 'none') fb[j].style.display = 'none';
    }
    tidyCodeHint(f, sel, input);
    var q = tidyField(root, '数量');
    if (q) {
      var qi = q.querySelector('input'), n = qi ? parseInt(qi.value, 10) || 1 : 1;
      tidyRender(tidyHintBox(q, 'amst-hint'), 'info', 'q' + (n > 1 ? n : ''), n > 1
        ? [{ t: '数量大于 1 = 一个编号对应多台。建议每台单独录一条（每台一个编号、一张标签），以后调拨、报废、盘点才能分开记' }] : []);
    }
  }

  function tidyCodeHint(f, sel, input) {
    var root = f.root, mode = root.getAttribute('data-amst'), orig = root.getAttribute('data-amst-orig') || '';
    var cat = sel.value, code = String(input.value || '').trim(), cc = tidyCats(), exp = String(cc[cat] || '').trim();
    var m = /^YH-([A-Za-z0-9]+)-(\d+)$/i.exec(code);
    var parts = [], kind = 'info';
    if (mode === 'new' && !cat) {
      parts.push({ t: '先选「设备形态」，再点「生成」：编号前缀按设备形态来（台式机 ' + (cc['台式机'] || 'TSJ') + '、笔记本 ' + (cc['笔记本'] || 'BJB') + '…）' });
    } else if (m && exp && tidyUp(m[1]) !== tidyUp(exp)) {
      kind = 'warn';
      var names = TIDY.catsOfCode(cc, m[1]);
      parts.push({ t: '编号前缀 ' + tidyUp(m[1]) + (names.length ? '（' + names.join('/') + '）' : '') + ' 和设备形态「' + cat + '」（' + exp + '）不符' });
      if (mode === 'new') parts.push({ b: '按「' + cat + '」重新生成', fn: function () { tidyRegen(input, exp, false); } });
      else if (tidyCanRecode()) parts.push({ b: '重新生成编号', fn: function () { tidyRegen(input, exp, true, orig, cat); } });
      else parts.push({ t: '。改编号请找超级管理员或资产管理员' });
    } else if (m && cat && !exp) {
      kind = 'warn';
      parts.push({ t: '设备形态「' + cat + '」还没有简码，请先到「设置管理 → 设备形态与简码」补上' });
    }
    if (mode === 'edit' && orig && code && tidyUp(code) !== tidyUp(orig)) {
      parts.push({ t: (parts.length ? '　' : '') + '保存后，旧编号 ' + orig + ' 会自动记入「历史资产编号」，流转记录和进行中的盘点改用新编号；记得给这台换标签' });
    }
    tidyRender(tidyHintBox(f.code, 'amst-hint'), kind, kind + '|' + parts.map(function (p) { return p.t || p.b; }).join('|'), parts);
  }

  function tidyRegen(input, exp, confirmFirst, orig, cat) {
    var next = TIDY.nextCode('YH-' + exp + '-', tidyUsed());
    if (!confirmFirst) { tidySetValue(input, next); return; }
    modal('重新生成资产编号', '资产编号将从 ' + (orig || String(input.value || '').trim()) + ' 改为 ' + next + '（按设备形态「' + cat + '」）。\n' +
      '· 点「保存」后才生效，旧编号自动记入「历史资产编号」，用旧编号仍能搜到这台；\n' +
      '· 流转记录、进行中的盘点任务改用新编号；\n' +
      '· 这台电脑上已经贴的标签要换成新编号。\n' +
      '不想改了：关掉编辑窗口不保存就行。', [
      { label: '填入新编号 ' + next, primary: true, value: 'ok' },
      { label: '取消', value: 'no' }
    ]).then(function (v) { if (v === 'ok') tidySetValue(input, TIDY.nextCode('YH-' + exp + '-', tidyUsed())); });
  }

  // App 的「生成」只看当前编号，可能发出别人历史里的旧号（那个号的旧标签可能还贴在别的电脑上）：跳过
  function tidyAfterGen(input) {
    var v = String(input.value || '').trim(), m = /^(.*-)(\d+)$/.exec(v);
    if (!m || !TIDY.oldCodeHit(tidyList('ams:assets'), [], v)) return;
    var nv = TIDY.nextCode(m[1], tidyUsed(), m[2].length);
    tidySetValue(input, nv);
    toast(v + ' 以前用过（在别的资产的历史编号里），已改用 ' + nv);
  }

  /* ---------- 用旧编号搜索：提示新编号 ---------- */
  var tidyTipTimer = null;
  function tidySearchTip(inp) {
    var old = document.getElementById('amst-tip');
    var hit = TIDY.oldCodeHit(tidyList('ams:assets'), tidyList('ams:otherAssets'), inp.value);
    if (!hit) { if (old) old.remove(); return; }
    var tip = old || document.createElement('div');
    tip.id = 'amst-tip'; tip.innerHTML = '';
    var s = document.createElement('span');
    s.textContent = '「' + hit.code + '」是旧编号，这台现在是 ' + hit.now + (hit.model ? '（' + hit.model + (hit.holder ? ' · ' + hit.holder : '') + '）' : '');
    var b = document.createElement('button'); b.type = 'button'; b.textContent = '改搜 ' + hit.now;
    b.addEventListener('mousedown', function (e) { e.preventDefault(); });
    b.addEventListener('click', function () {
      tidySetValue(inp, hit.now); tip.remove(); inp.focus();
      // 筛选栏要点「查询」才生效的（台账、盘点核对页）：顺手点一下
      var box = inp.parentElement;
      for (var k = 0; k < 6 && box; k++, box = box.parentElement) {
        var qs = box.querySelectorAll('button'), q = null;
        for (var j = 0; j < qs.length; j++) if (/查询/.test(qs[j].textContent || '')) { q = qs[j]; break; }
        if (q) { setTimeout(function () { q.click(); }, 30); break; }
      }
    });
    tip.appendChild(s); tip.appendChild(b);
    var r = inp.getBoundingClientRect();
    tip.style.top = Math.round(r.bottom + 6) + 'px';
    tip.style.left = Math.round(Math.max(8, Math.min(r.left, window.innerWidth - 420))) + 'px';
    if (!old) document.body.appendChild(tip);
  }
  // 搜索框：提示文字里有「编号」（台账、盘点核对、流转、审批、顶部搜索……），而且不在资产录入 / 编辑窗口里
  function tidyIsSearch(t) {
    return !!(t && t.tagName === 'INPUT' && /编号/.test(t.getAttribute('placeholder') || '') && !(t.closest && t.closest('[data-amst]')));
  }

  /* ---------- 启动（bundle 放行之后） ---------- */
  var tidyScanTimer = null;
  function tidyScan() {
    tidyScanTimer = null;
    try { tidyForms().forEach(tidyEnhance); } catch (e) { console.error('[amssync] 资产表单增强出错', e); }
  }
  function tidySchedule() { if (!tidyScanTimer) tidyScanTimer = setTimeout(tidyScan, 60); }
  function tidyStart() {
    if (typeof TIDY === 'undefined' || typeof MutationObserver === 'undefined') return;
    var st = document.createElement('style');
    st.textContent =
      '.amst-hint{margin-top:4px;font-size:12px;line-height:1.6;color:#1E40AF;display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}' +
      '.amst-hint[data-kind=warn]{color:#B91C1C}' +
      '.amst-hint button,#amst-tip button{border:1px solid #BFD3FF;background:#EFF4FF;color:#2F6BFF;font-size:12px;font-weight:600;border-radius:8px;padding:2px 10px;cursor:pointer;line-height:1.6}' +
      '.amst-hint button:hover,#amst-tip button:hover{background:#DBE6FF}' +
      '#amst-notes{position:fixed;right:16px;bottom:16px;z-index:99990;display:flex;flex-direction:column;gap:8px;max-width:420px;width:calc(100vw - 32px);font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
      '.amst-note{display:flex;gap:8px;align-items:flex-start;background:#fff;border:1px solid #DBE6FF;border-left:4px solid #2F6BFF;border-radius:12px;box-shadow:0 8px 24px rgba(15,40,110,.14);padding:10px 12px;font-size:13px;line-height:1.6;color:#1F2937}' +
      '.amst-note.amst-warn{border-color:#FDE2E2;border-left-color:#DC2626}' +
      '.amst-note div{flex:1}' +
      '.amst-note button{border:0;background:transparent;color:#9CA3AF;font-size:18px;line-height:1;cursor:pointer;padding:0 2px}' +
      '#amst-tip{position:fixed;z-index:99992;max-width:420px;background:#FFFBEB;border:1px solid #FCD34D;color:#92400E;border-radius:10px;padding:6px 10px;font-size:12px;line-height:1.6;box-shadow:0 6px 18px rgba(0,0,0,.12);display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
      // App 的深色模式（html.dark）
      'html.dark .amst-hint{color:#93C5FD}html.dark .amst-hint[data-kind=warn]{color:#FCA5A5}' +
      'html.dark .amst-hint button,html.dark #amst-tip button{background:rgba(47,107,255,.18);border-color:#3B5BA9;color:#BFD3FF}' +
      'html.dark .amst-note{background:#1F2937;color:#E5E7EB;border-color:#374151;border-left-color:#3B82F6}html.dark .amst-note.amst-warn{border-left-color:#F87171}' +
      'html.dark #amst-tip{background:#3A2E12;border-color:#92400E;color:#FDE68A}';
    (document.head || document.documentElement).appendChild(st);
    new MutationObserver(tidySchedule).observe(document.body, { childList: true, subtree: true });
    document.addEventListener('change', tidySchedule, true);
    document.addEventListener('input', function (e) {
      tidySchedule();
      var t = e.target;
      if (!tidyIsSearch(t)) return;
      clearTimeout(tidyTipTimer);
      tidyTipTimer = setTimeout(function () { try { tidySearchTip(t); } catch (x) { } }, 250);
    }, true);
    document.addEventListener('focusout', function (e) {
      if (!tidyIsSearch(e.target)) return;
      setTimeout(function () { var t = document.getElementById('amst-tip'); if (t) t.remove(); }, 200);
    }, true);
    tidySchedule();
  }

  /* ---------- 放行 bundle ---------- */
  function releaseBundle() {
    var s = document.createElement('script');
    s.src = BUNDLE_SRC;
    document.body.appendChild(s);
  }

  /* ---------- 启动 ---------- */
  whenBody(async function () {
    try {
      var snap = await ensureAuthAndSnapshot();
      if (snap && typeof snap.seq === 'number') seq = snap.seq;
      await reconcile(snap);
    } catch (e) {
      console.error('[amssync] 对账失败，转本地模式：', e);
    }
    try { normalizeAllStored(); } catch (e) { }
    engineOn = true;
    releaseBundle();
    try { tidyStart(); } catch (e) { console.error('[amssync] 编号防呆没有启动', e); }
    if (dirty.size) { clearTimeout(flushTimer); flushTimer = setTimeout(flush, 2000); }

    setInterval(pollChanges, 30 * 1000);
    window.addEventListener('focus', pollChanges);
    setInterval(fileSync, 60 * 1000);
    scheduleFileSync(3000); // 等 bundle 起来后先对一次账
    setInterval(heartbeat, 60 * 1000);
    heartbeat();
    window.addEventListener('beforeunload', flushOnExit);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') { clearTimeout(flushTimer); flush(); }
    });
  });
})();
