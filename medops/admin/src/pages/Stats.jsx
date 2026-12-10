// 统计分析：completion（完成率）+ signatures（签字人×日/周/月签次数）；Tailwind div 条形，不用图表库
import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { useDepts, useServerTime, deptOptLabel, showDeptFilter, withTreeTotals } from '../hooks'
import { asList, nz } from '../utils'
import { Badge, Bar, Empty, ErrorTip, Spinner } from '../components/ui'
import { usePaged } from '../components/Pager'

function normCompletion(r) {
  return {
    deptId: String(nz(r.deptId, r.dept_id, '')),
    deptName: nz(r.deptName, r.dept_name),
    dueDays: nz(r.dueDays, r.due_days, r.shouldDays, 0),
    signedDays: nz(r.signedDays, r.signed_days, r.doneDays, 0),
    restSigned: nz(r.restSigned, 0),
    workMode: r.workMode || 'daily',
    checked: nz(r.checked, r.checkedCount, r.stat_checked, 0),
    ng: nz(r.ng, r.ngCount, r.stat_ng, 0),
    weekSigned: nz(r.weekSigned, r.weeksSigned, r.week_signed, 0),
    weekTotal: nz(r.weekTotal, r.weeks, r.week_total, 0),
    monthSigned: nz(r.monthSigned, r.month_signed, false),
    parentId: r.parentId ? String(r.parentId) : '',
    off: r.deptStatus === 'off'
  }
}

function normSignature(r) {
  return {
    deptId: String(nz(r.deptId, r.dept_id, '')),
    deptName: nz(r.deptName, r.dept_name),
    name: nz(r.name, r.signName, r.sign_name, ''),
    title: nz(r.title, ''),
    day: nz(r.daySigns, r.day, r.days, r.dayCount, 0),
    week: nz(r.weekSigns, r.week, r.weeks, r.weekCount, 0),
    month: nz(r.monthSigns, r.month, r.months, r.monthCount, 0)
  }
}

export default function Stats() {
  const { filterDepts, deptLabel: deptName, hasKids, subtree, error: deptErr } = useDepts()
  const time = useServerTime()
  const [month, setMonth] = useState('')
  const [deptId, setDeptId] = useState('')
  const [completion, setCompletion] = useState(null)
  const [signatures, setSignatures] = useState(null)
  const [err, setErr] = useState(null)

  useEffect(() => { if (time?.month && !month) setMonth(time.month) }, [time]) // eslint-disable-line react-hooks/exhaustive-deps

  /* alive：快速切换月份/科室时，先发出的请求可能后返回，不能让旧结果盖掉新结果。
     失败时把表格置空并显示错误，以前会一直转圈 */
  useEffect(() => {
    if (!month) return
    let alive = true
    setErr(null)
    setCompletion(null)
    setSignatures(null)
    /* 「XX（含下属科室）」：取全部、在前端按科室树筛出这一支（含合计行） */
    const tree = deptId.startsWith('tree:') ? subtree(deptId.slice(5)) : null
    const q = deptId && !tree ? `&deptId=${deptId}` : ''
    api(`/stats/completion?month=${month}${q}`)
      .then(res => { if (alive) setCompletion(asList(res).map(normCompletion).filter(r => !tree || tree.includes(r.deptId))) })
      .catch(e => { if (alive) { setErr(e); setCompletion([]) } })
    api(`/stats/signatures?month=${month}`)
      .then(res => { if (alive) setSignatures(asList(res).map(normSignature)) })
      .catch(e => { if (alive) { setErr(e); setSignatures([]) } })
    return () => { alive = false }
  }, [month, deptId])

  const sigTree = deptId.startsWith('tree:') ? subtree(deptId.slice(5)) : null
  const shownSigs = (signatures || []).filter(s => !deptId || (sigTree ? sigTree.includes(s.deptId) : s.deptId === deptId))
  /* 按科室树排，有下属的科室后面加「合计」行（上级 + 全部下属） */
  const compShown = completion ? withTreeTotals(completion) : null
  const maxTotal = Math.max(1, ...shownSigs.map(s => s.day + s.week + s.month))
  const { items: compRows, pager: compPager } = usePaged(compShown, 'stats-completion', { resetOn: [deptId, month] })
  const { items: sigRows, pager: sigPager } = usePaged(signatures ? shownSigs : null, 'stats-signers', { resetOn: [deptId, month] })

  return (
    <div>
      <h2 className="mb-5 text-lg font-semibold">统计分析</h2>

      <div className="card mb-4 flex flex-wrap items-end gap-3 p-4">
        <label className="text-sm">
          <span className="mb-1 block text-slate-500">月份</span>
          <input type="month" className="inp !w-44" value={month} onChange={e => setMonth(e.target.value)} />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-slate-500">科室</span>
          {/* 护士长只有 1 个科室时不用选；管多个科室（含下属）时照常显示 */}
          {showDeptFilter(filterDepts) && (<select className="inp !w-44" value={deptId} onChange={e => setDeptId(e.target.value)}>
              <option value="">全部科室</option>
              {filterDepts.map(d => [
                <option key={d.id} value={String(d.id)}>{deptOptLabel(d)}</option>,
                hasKids(d.id) && <option key={'tree' + d.id} value={'tree:' + d.id}>{deptOptLabel(d)}（含下属科室）</option>
              ])}
            </select>)}
        </label>
      </div>
      <ErrorTip error={err || deptErr} className="mb-4" />

      <div className="card mb-5 p-5">
        <h3 className="mb-4 font-medium text-slate-700">巡检完成率 <span className="text-sm font-normal text-slate-500">（应巡天数不含休息日 / 已日签天数 / 台次 / 周签 / 月签）</span></h3>
        {!compShown ? <Spinner /> : compShown.length === 0 ? <Empty /> : (
          <div className="overflow-x-auto">
            <table className="tbl">
              <thead>
                <tr><th>科室</th><th className="min-w-[220px]" title="只算要求日签的巡检日；休息日不算，休息日有人巡检签了字另外显示">日签进度（巡检日）</th><th>巡检台次</th><th>异常台次</th><th className="min-w-[180px]">周签进度</th><th>月签</th></tr>
              </thead>
              <tbody>
                {(compRows || []).map(r => (
                  <tr key={r.deptId} className={r.total ? 'bg-slate-50 font-semibold' : ''}>
                    <td className={r.total ? '' : 'font-medium'}>
                      <span style={{ paddingLeft: `${(r.depth || 0) * 1.25}rem` }}>
                        {r.depth && !r.total ? <span className="mr-1 text-slate-400">└</span> : null}{r.deptName || deptName(r.deptId)}
                      </span>
                      {r.off && <span className="ml-1 text-xs text-slate-500">（已停用）</span>}
                    </td>
                    <td><Bar value={r.signedDays} total={r.dueDays} />
                      {(r.workMode === 'workday' || r.restSigned > 0) && !r.total && <div className="mt-0.5 text-xs font-normal text-slate-500">{r.workMode === 'workday' ? '工作日巡检' : ''}{r.restSigned > 0 ? `${r.workMode === 'workday' ? '，' : ''}休息日另签 ${r.restSigned} 天` : ''}</div>}</td>
                    <td className="tabular-nums">{r.checked}</td>
                    <td>{r.ng > 0 ? <span className="font-medium text-red-500 tabular-nums">{r.ng}</span> : <span className="text-slate-500">0</span>}</td>
                    <td><Bar value={r.weekSigned} total={r.weekTotal} color="bg-amber-400" /></td>
                    <td>{r.total ? <Badge color={r.monthCount === r.deptCount ? 'green' : undefined}>{r.monthCount}/{r.deptCount} 已签</Badge>
                      : r.monthSigned ? <Badge color="green">已签</Badge> : <Badge>未签</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {compShown && compShown.length > 0 && compPager}
      </div>

      <div className="card p-5">
        <h3 className="mb-4 font-medium text-slate-700">签字人工作量 <span className="text-sm font-normal text-slate-500">（{month || '—'} 各签字人 × 日 / 周 / 月签次数）</span></h3>
        {!signatures ? <Spinner /> : shownSigs.length === 0 ? <Empty /> : (
          <div className="overflow-x-auto">
            <table className="tbl">
              <thead>
                <tr><th>科室</th><th>签字人</th><th className="min-w-[240px]">签字分布</th><th>日签</th><th>周签</th><th>月签</th><th>合计</th></tr>
              </thead>
              <tbody>
                {(sigRows || []).map((s, i) => {
                  const total = s.day + s.week + s.month
                  return (
                    <tr key={i}>
                      <td>{s.deptName || deptName(s.deptId)}</td>
                      <td className="font-medium">{s.name}{s.title && <span className="ml-1.5 text-xs text-slate-500">{s.title}</span>}</td>
                      <td>
                        {/* 堆叠条：蓝=日签 琥珀=周签 绿=月签 */}
                        <div className="flex h-3 w-full max-w-[240px] overflow-hidden rounded-full bg-slate-100">
                          <div className="bg-primary" style={{ width: `${(s.day / maxTotal) * 100}%` }} />
                          <div className="bg-amber-400" style={{ width: `${(s.week / maxTotal) * 100}%` }} />
                          <div className="bg-emerald-400" style={{ width: `${(s.month / maxTotal) * 100}%` }} />
                        </div>
                      </td>
                      <td className="tabular-nums text-primary">{s.day}</td>
                      <td className="tabular-nums text-amber-700">{s.week}</td>
                      <td className="tabular-nums text-emerald-700">{s.month}</td>
                      <td className="font-medium tabular-nums">{total}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        {signatures && shownSigs.length > 0 && sigPager}
      </div>
    </div>
  )
}
