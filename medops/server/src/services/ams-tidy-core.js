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
