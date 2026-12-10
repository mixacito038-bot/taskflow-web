// 公共数据 hooks：科室列表、服务端时间（业务日期只信 /api/time）
import { useEffect, useState } from 'react'
import { api, getUser } from './api/client'
import { asList, ymd } from './utils'

/* 科室列表。停用科室不能从筛选和导出里消失：停用而不删除，就是为了历史数据还能查、能导出。
   - onDepts：启用中的科室（新建设备/签字人/账号时可选的）
   - filterDepts：筛选、导出用，启用在前、停用在后（显示时加「已停用」）
   - formDepts(当前值)：编辑表单用，启用科室 + 当前值所在的停用科室（否则下拉会错显成第一个科室）
   - error：加载失败要让页面显示出来，不能让下拉悄悄变空 */
/** 科室树：按「上级 → 下属」排好序（同级保持原顺序），每项带 depth 层级。
    上级不在列表里的（被删了，或护士长只管下属不管上级）当顶层显示 */
export function treeOrder(list) {
  const byId = new Map(list.map(d => [String(d.id), d]))
  const kids = new Map(), roots = []
  for (const d of list) {
    const p = d.parentId ? String(d.parentId) : ''
    if (p && p !== String(d.id) && byId.has(p)) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(d) } else roots.push(d)
  }
  const out = [], seen = new Set()
  const walk = (d, depth) => {
    if (seen.has(String(d.id))) return
    seen.add(String(d.id)); out.push({ ...d, depth })
    for (const c of kids.get(String(d.id)) || []) walk(c, depth + 1)
  }
  roots.forEach(r => walk(r, 0))
  list.forEach(d => walk(d, 0))   // 兜底：理论上不会成环
  return out
}
/** 完成率表：按科室树排序（带 depth），每个有下属的科室在它最后一个下属后面加一行「XX 合计（含下属 N 个）」。
    rows：[{deptId, deptName, parentId, dueDays, signedDays, checked, ng, weekSigned, weekTotal, monthSigned}] */
export function withTreeTotals(rows) {
  const tree = treeOrder(rows.map(r => ({ ...r, id: r.deptId, name: r.deptName })))
  const out = []
  const walk = node => {
    out.push(node)
    const kids = tree.filter(x => x.parentId && String(x.parentId) === node.id && x.id !== node.id)
    kids.forEach(walk)
    if (!kids.length) return
    const sub = subtreeIds(tree, node.id).map(i => tree.find(x => x.id === i)).filter(Boolean)
    const sum = k => sub.reduce((a, x) => a + (+x[k] || 0), 0)
    out.push({ total: true, id: 't' + node.id, deptId: 't' + node.id, depth: node.depth,
      deptName: `${node.deptName} 合计（含下属 ${sub.length - 1} 个）`,
      dueDays: sum('dueDays'), signedDays: sum('signedDays'), restSigned: sum('restSigned'), checked: sum('checked'), ng: sum('ng'),
      weekSigned: sum('weekSigned'), weekTotal: sum('weekTotal'),
      monthCount: sub.filter(x => x.monthSigned).length, deptCount: sub.length })
  }
  tree.filter(x => !x.depth).forEach(walk)
  return out
}

/** id 及其全部下属的 id（字符串） */
export function subtreeIds(list, id) {
  const out = [String(id)]
  for (let k = 0; k < out.length; k++) for (const d of list) if (d.parentId && String(d.parentId) === out[k] && !out.includes(String(d.id))) out.push(String(d.id))
  return out
}

export function useDepts() {
  const [depts, setDepts] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  useEffect(() => {
    let alive = true
    const load = (retry = 0) => api('/depts')
      .then(res => { if (alive) { setDepts(treeOrder(asList(res))); setError(null); setLoading(false) } })
      .catch(e => {
        if (!alive) return
        if (retry < 2) return setTimeout(() => load(retry + 1), 800 * (retry + 1))
        setError({ message: `科室列表加载失败（${e.message || '网络异常'}），请刷新页面` })
        setLoading(false)
      })
    load()
    return () => { alive = false }
  }, [])
  const byId = id => depts.find(d => String(d.id) === String(id))
  const deptName = id => byId(id)?.name || `科室#${id}`
  // 表格、提示里显示的科室名：不带层级缩进（缩进只在下拉里用）
  const deptLabel = id => { const d = byId(id); return d ? d.name + (d.status === 'off' ? '（已停用）' : '') : `科室#${id}` }
  const onDepts = depts.filter(d => d.status !== 'off')
  const filterDepts = depts   // 科室树顺序（停用的原位显示、标「已停用」：下属跟着上级，不拆散）
  const formDepts = currentId => {
    const cur = byId(currentId)
    return cur && cur.status === 'off' ? [...onDepts, cur] : onDepts
  }
  const hasKids = id => depts.some(d => d.parentId && String(d.parentId) === String(id))
  const subtree = id => subtreeIds(depts, id)
  return { depts, onDepts, filterDepts, formDepts, deptName, deptLabel, hasKids, subtree, loading, error }
}

/** 护士长（科室后台）：只看、只管本科室，科室筛选没有意义（服务端也只给本科室的数据） */
export const isDeptUser = () => getUser()?.role === 'dept'

/** 下拉选项文字：下属科室按层级缩进；停用科室加标记 */
export const deptOptLabel = d => (d.depth ? '\u3000'.repeat(d.depth - 1) + '└ ' : '') + d.name + (d.status === 'off' ? '（已停用）' : '')
/** 科室筛选要不要显示：护士长只有 1 个科室时不用选（服务端也只给本科室的数据），多个科室（含下属）要能选 */
export const showDeptFilter = filterDepts => !isDeptUser() || filterDepts.length > 1

/** { now, date, week, month }（Asia/Shanghai，服务端计算） */
export function useServerTime() {
  const [time, setTime] = useState(null)
  useEffect(() => {
    let alive = true
    const load = (retry = 0) => api('/time')
      .then(t => { if (alive) setTime(t) })
      .catch(() => {
        if (!alive) return
        if (retry < 2) return setTimeout(() => load(retry + 1), 800 * (retry + 1))
        /* 兜底用浏览器本地日期。有效期角标宁可按本机时钟算（差最多一天），
           也好过 time 为 null 时整页角标全部消失、过期设备看起来和正常设备一样。
           fallback 标记出来，界面据此提示这一栏可能不准。 */
        setTime({ date: ymd(new Date()), fallback: true })
      })
    load()
    return () => { alive = false }
  }, [])
  return time
}
