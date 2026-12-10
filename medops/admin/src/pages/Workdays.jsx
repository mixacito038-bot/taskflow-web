// 休息日安排：某科室某个月每天要不要日签（巡检日规则 + 全院工作日历 + 单天安排）。
// 护士长：给自己的科室把某天安排成「休息」或「上班」（周末不固定的科室用）。
// 设备科：另外能改科室的巡检日规则（每天 / 工作日）和全院工作日历（法定节假日、调休上班）。
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, getUser } from '../api/client'
import { useDepts, deptOptLabel, showDeptFilter, useServerTime } from '../hooks'
import { asList } from '../utils'
import { Badge, Empty, ErrorTip, Field, Modal, Spinner } from '../components/ui'

const WD = ['一', '二', '三', '四', '五', '六', '日']
export const MODE_TEXT = { daily: '每天', workday: '工作日' }
const isEquip = () => ['equip', 'admin'].includes(getUser()?.role)
const pad = n => String(n).padStart(2, '0')
const D = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d) }
const fmt = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const mondayOf = s => { const d = D(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return fmt(d) }
const shiftMonth = (m, n) => { const d = D(`${m}-01`); d.setMonth(d.getMonth() + n); return fmt(d).slice(0, 7) }

/* 修改科室的巡检日规则（只有设备科）：从某天起改为 每天 / 工作日 */
export function ScheduleModal({ open, onClose, dept, today, onSaved }) {
  const [form, setForm] = useState({ mode: 'workday', from: '' })
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) {
      setErr(null)
      setForm({ mode: dept?.workMode === 'workday' ? 'daily' : 'workday', from: today ? mondayOf(today) : '' })
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!open) return null
  async function submit(e) {
    e.preventDefault()
    setErr(null); setBusy(true)
    try {
      await api(`/admin/depts/${dept.id}/schedule`, { method: 'PUT', body: form })
      onSaved && onSaved()
      onClose()
    } catch (e2) { setErr(e2) } finally { setBusy(false) }
  }
  return (
    <Modal open title={`修改巡检日：${dept.name}`} onClose={onClose}>
      <form onSubmit={submit}>
        <ErrorTip error={err} className="mb-3" />
        <p className="mb-3 text-sm text-slate-600">现在：<b>{MODE_TEXT[dept.workMode] || '每天'}</b></p>
        <Field label="改为" required>
          <select className="inp" value={form.mode} onChange={e => setForm(f => ({ ...f, mode: e.target.value }))}>
            <option value="daily">每天（节假日也要巡检，急诊、ICU 这类全年无休的科室）</option>
            <option value="workday">工作日（周一到周五；法定节假日休、调休上班的周末要巡检）</option>
          </select>
        </Field>
        <Field label="从哪天起" required hint="一般选周一。以前已经周签 / 月签的周不受影响；会让已签的周变成缺签的日期改不了，系统会提示最早能选哪天">
          <input className="inp" type="date" value={form.from} onChange={e => setForm(f => ({ ...f, from: e.target.value }))} required />
        </Field>
        <p className="text-xs leading-relaxed text-slate-500">
          休息日不要求日签，不提醒、不算缺签；有人巡检了照样能录、能签。周末不固定的科室，护士长可以在「休息日安排」里逐天标「休息」或「上班」。
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
          <button className="btn-primary" disabled={busy}>{busy ? '保存中…' : '保存'}</button>
        </div>
      </form>
    </Modal>
  )
}

/* 单天安排：休息 / 上班 / 恢复默认 */
function DayModal({ day, deptId, onClose, onSaved }) {
  const [note, setNote] = useState('')
  const [err, setErr] = useState(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { setErr(null); setNote(day?.note || '') }, [day])
  if (!day) return null
  async function save(kind) {
    setErr(null); setBusy(true)
    try {
      await api('/admin/day-marks', { method: 'PUT', body: { deptId, date: day.date, kind, note } })
      onSaved(); onClose()
    } catch (e) { setErr(e) } finally { setBusy(false) }
  }
  const wd = WD[(day.weekday + 6) % 7]
  return (
    <Modal open title={`${day.date}（周${wd}）`} onClose={onClose} width="max-w-sm">
      <ErrorTip error={err} className="mb-3" />
      <p className="mb-3 text-sm text-slate-700">
        现在：{day.due ? <b className="text-primary">巡检日，要求日签</b> : <b>休息（{day.label}），不要求日签</b>}
        {day.mark && <span className="text-slate-500">（单独安排{day.by ? `，${day.by} 标的` : ''}）</span>}
      </p>
      <Field label="备注" hint="可不填，如「周六门诊加班」">
        <input className="inp" maxLength={60} value={note} onChange={e => setNote(e.target.value)} />
      </Field>
      <div className="mt-4 grid gap-2">
        <button className="btn-ghost justify-start" disabled={busy || !day.due} onClick={() => save('rest')}>这天休息（不要求日签）{!day.due && '　← 现在就是'}</button>
        <button className="btn-ghost justify-start" disabled={busy || day.due} onClick={() => save('work')}>这天上班（要求日签）{day.due && '　← 现在就是'}</button>
        {day.mark && <button className="btn-ghost justify-start" disabled={busy} onClick={() => save('')}>恢复默认（按巡检日规则）</button>}
      </div>
    </Modal>
  )
}

function DeptPlan({ depts, filterDepts, today }) {
  const [params, setParams] = useSearchParams()
  const deptId = params.get('deptId') || (filterDepts[0] ? String(filterDepts[0].id) : '')
  const [month, setMonth] = useState(today ? today.slice(0, 7) : '')
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  const [day, setDay] = useState(null)
  const [sched, setSched] = useState(false)
  useEffect(() => { if (today && !month) setMonth(today.slice(0, 7)) }, [today]) // eslint-disable-line react-hooks/exhaustive-deps
  function load() {
    if (!deptId || !month) return
    setErr(null)
    api(`/admin/workdays?deptId=${deptId}&month=${month}`).then(setData).catch(e => { setErr(e); setData(null) })
  }
  useEffect(load, [deptId, month]) // eslint-disable-line react-hooks/exhaustive-deps
  const lead = data ? (data.days[0].weekday + 6) % 7 : 0
  const due = data ? data.days.filter(d => d.due && !d.beforeStart).length : 0
  // 改过巡检日的：一次改动写「X 起」，多次写全「X 起每天；Y 起工作日」
  const modeHist = !data || !data.modes.length ? '' : data.modes.length === 1 ? `${data.modes[0].from} 起`
    : data.modes.map(m => `${m.from} 起${MODE_TEXT[m.mode]}`).join('；')
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {showDeptFilter(filterDepts) && (
          <select className="inp !w-56" value={deptId} onChange={e => setParams({ deptId: e.target.value })}>
            {filterDepts.map(d => <option key={d.id} value={String(d.id)}>{deptOptLabel(d)}</option>)}
          </select>
        )}
        <button className="btn-ghost !px-2.5" onClick={() => setMonth(m => shiftMonth(m, -1))} aria-label="上个月">‹</button>
        <input className="inp !w-40" type="month" value={month} onChange={e => e.target.value && setMonth(e.target.value)} />
        <button className="btn-ghost !px-2.5" onClick={() => setMonth(m => shiftMonth(m, 1))} aria-label="下个月">›</button>
        {data && (
          <span className="text-sm text-slate-600">
            巡检日：<b>{MODE_TEXT[data.mode]}</b>{modeHist && <span className="text-slate-500">（{modeHist}）</span>}
            　本月巡检日 <b>{due}</b> 天
          </span>
        )}
        {data && isEquip() && <button className="btn-ghost !py-1 text-xs" onClick={() => setSched(true)}>修改巡检日</button>}
      </div>
      <ErrorTip error={err} className="mb-3" />
      {!data ? (err ? null : <Spinner />) : (
        <div className="card p-3">
          <div className="grid grid-cols-7 gap-1.5 text-center text-xs text-slate-500">
            {WD.map(w => <div key={w} className="py-1">周{w}</div>)}
          </div>
          <div className="grid grid-cols-7 gap-1.5">
            {Array.from({ length: lead }).map((_, i) => <div key={'b' + i} />)}
            {data.days.map(d => {
              const isToday = d.date === today
              const cls = d.beforeStart ? 'bg-slate-50 text-slate-400'
                : d.due ? 'bg-white' : 'bg-slate-100 text-slate-500'
              return (
                <button key={d.date} type="button" disabled={d.locked} onClick={() => setDay(d)}
                  title={d.locked ? '这天所在的周已周签（或这个月已月签），不能再改' : '点击安排这一天'}
                  className={`min-h-[4.5rem] rounded-lg border p-1.5 text-left text-xs transition ${cls} ${isToday ? 'border-primary' : 'border-slate-200'} ${d.locked ? 'cursor-not-allowed opacity-80' : 'hover:border-primary'}`}>
                  <div className="flex items-center justify-between">
                    <span className={`text-sm font-semibold ${d.due ? 'text-slate-800' : ''}`}>{+d.date.slice(8)}</span>
                    {d.signed && <span className="text-green-600" title="已日签">✓</span>}
                  </div>
                  {d.beforeStart ? <div className="mt-1">未开始</div>
                    : d.due ? <div className="mt-1 text-primary">{d.why === 'calWork' ? d.label : d.why === 'markWork' ? '安排上班' : '巡检日'}</div>
                      : <div className="mt-1">休 · {d.why === 'markRest' ? '安排休息' : d.label}</div>}
                  {d.mark && <div className="mt-0.5 truncate text-[11px] text-amber-700" title={d.note}>{d.note || `${d.by || ''}标`}</div>}
                  {d.locked && <div className="mt-0.5 text-[11px] text-slate-400">已锁定</div>}
                </button>
              )
            })}
          </div>
          <p className="mt-3 text-xs leading-relaxed text-slate-500">
            白底 = 巡检日（要求日签）；灰底「休」= 休息日（不要求，有人巡检照样能签）；✓ = 已日签；黄字 = 单独安排。
            点某一天可以安排「休息」「上班」或恢复默认；已经周签的周不能再改。
          </p>
        </div>
      )}
      <DayModal day={day} deptId={deptId} onClose={() => setDay(null)} onSaved={load} />
      {data && <ScheduleModal open={sched} onClose={() => setSched(false)} today={today}
        dept={{ id: deptId, name: data.deptName, workMode: data.mode }} onSaved={load} />}
    </div>
  )
}

/* 国务院办公厅关于 2027 年部分节假日安排的通知（国办发明电〔2026〕10 号，2026-11-05）：
   只是预填，设备科对照通知核对后点保存才写入 */
const PRESET_2027 = [
  { name: '元旦', kind: 'rest', from: '2027-01-01', to: '2027-01-03' },
  { name: '春节', kind: 'work', from: '2027-01-31', to: '2027-01-31' },
  { name: '春节', kind: 'rest', from: '2027-02-05', to: '2027-02-13' },
  { name: '春节', kind: 'work', from: '2027-02-14', to: '2027-02-14' },
  { name: '清明节', kind: 'rest', from: '2027-04-03', to: '2027-04-05' },
  { name: '劳动节', kind: 'rest', from: '2027-05-01', to: '2027-05-05' },
  { name: '劳动节', kind: 'work', from: '2027-05-08', to: '2027-05-08' },
  { name: '端午节', kind: 'rest', from: '2027-06-09', to: '2027-06-09' },
  { name: '中秋节', kind: 'rest', from: '2027-09-15', to: '2027-09-15' },
  { name: '国庆节', kind: 'work', from: '2027-09-26', to: '2027-09-26' },
  { name: '国庆节', kind: 'rest', from: '2027-10-01', to: '2027-10-07' },
  { name: '国庆节', kind: 'work', from: '2027-10-09', to: '2027-10-09' }
]
const wdOf = s => '周' + WD[(D(s).getDay() + 6) % 7]

function PresetModal({ open, onClose, onSave }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  if (!open) return null
  async function save() {
    setBusy(true); setErr(null)
    try { await onSave(PRESET_2027); onClose() } catch (e) { setErr(e) } finally { setBusy(false) }
  }
  return (
    <Modal open title="填入 2027 年放假安排" onClose={onClose}>
      <ErrorTip error={err} className="mb-3" />
      <p className="mb-3 text-sm leading-relaxed text-slate-600">
        依据《国务院办公厅关于 2027 年部分节假日安排的通知》（国办发明电〔2026〕10 号）。
        <b>请对照通知核对一遍</b>，无误再点保存；以后发现不对可以在列表里删掉重录。
      </p>
      <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-slate-200">
        <table className="tbl">
          <thead><tr><th>名称</th><th>日期</th><th>类型</th></tr></thead>
          <tbody>
            {PRESET_2027.map(p => (
              <tr key={p.from}>
                <td>{p.name}</td>
                <td className="tabular-nums">{p.from.slice(5)}（{wdOf(p.from)}）{p.to !== p.from ? ` 至 ${p.to.slice(5)}（${wdOf(p.to)}）` : ''}</td>
                <td>{p.kind === 'rest' ? <Badge color="slate">放假</Badge> : <Badge color="amber">调休上班</Badge>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>取消</button>
        <button className="btn-primary" disabled={busy} onClick={save}>{busy ? '保存中…' : '核对无误，全部保存'}</button>
      </div>
    </Modal>
  )
}

/* 全院工作日历：按名称 + 连续日期合并成一段显示 */
function groupCal(list) {
  const out = []
  for (const c of list) {
    const g = out[out.length - 1]
    const next = g && fmt((() => { const d = D(g.to); d.setDate(d.getDate() + 1); return d })())
    if (g && g.kind === c.kind && g.name === c.name && next === c.date) g.to = c.date
    else out.push({ from: c.date, to: c.date, kind: c.kind, name: c.name })
  }
  return out
}
function WorkCalendar() {
  const [list, setList] = useState(null)
  const [err, setErr] = useState(null)
  const [form, setForm] = useState({ name: '', kind: 'rest', from: '', to: '' })
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [preset, setPreset] = useState(false)
  const canEdit = isEquip()
  const load = () => api('/admin/work-calendar').then(r => setList(asList(r))).catch(setErr)
  useEffect(() => { load() }, [])
  const groups = useMemo(() => groupCal(list || []).reverse(), [list])
  async function save(body, msg) {
    setErr(null); setBusy(true); setNotice('')
    try {
      const r = await api('/admin/work-calendar', { method: 'PUT', body })
      setList(asList(r.list)); setNotice(msg)
      return true
    } catch (e) { setErr(e); return false } finally { setBusy(false) }
  }
  /* 预填的一批：逐段保存（同一段重复保存只是覆盖），中途出错停下并报是哪一段 */
  async function savePreset(items) {
    setErr(null); setNotice('')
    let r = null
    for (const it of items) {
      try { r = await api('/admin/work-calendar', { method: 'PUT', body: it }) }
      catch (e) { load(); throw new Error(`「${it.name} ${it.from}」保存失败：${e.message}（前面的已保存）`) }
    }
    if (r) setList(asList(r.list))
    setNotice(`已保存 2027 年放假安排 ${items.length} 段`)
  }
  async function add(e) {
    e.preventDefault()
    const body = { ...form, to: form.to || form.from }
    if (await save(body, `已保存：${body.name} ${body.from}${body.to !== body.from ? ' 至 ' + body.to : ''} ${body.kind === 'rest' ? '放假' : '调休上班'}`)) setForm(f => ({ ...f, from: '', to: '' }))
  }
  return (
    <div>
      <p className="mb-3 text-sm leading-relaxed text-slate-600">
        只对巡检日是「工作日」的科室起作用：放假的日子不要求日签；调休上班的周末要求日签。每年国务院放假通知出来后录一次即可。
        巡检日是「每天」的科室（急诊、ICU 等）节假日照常巡检，不受这里影响。
      </p>
      <ErrorTip error={err} className="mb-3" />
      {notice && <div className="mb-3 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700">{notice}</div>}
      {canEdit && !(list || []).some(c => c.date.startsWith('2027-')) && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-primary/30 bg-primary-light px-3 py-2 text-sm">
          <span>2027 年的放假安排国务院已发布（国办发明电〔2026〕10 号），可以一键填入，核对后保存。</span>
          <button type="button" className="btn-primary !py-1 text-xs" onClick={() => setPreset(true)}>填入 2027 年放假安排</button>
        </div>
      )}
      <PresetModal open={preset} onClose={() => setPreset(false)} onSave={savePreset} />
      {canEdit && (
        <form onSubmit={add} className="card mb-4 grid gap-3 p-4 sm:grid-cols-5 sm:items-end">
          <Field label="名称" required><input className="inp" placeholder="如：春节" value={form.name} maxLength={20} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} required /></Field>
          <Field label="类型" required>
            <select className="inp" value={form.kind} onChange={e => setForm(f => ({ ...f, kind: e.target.value }))}>
              <option value="rest">放假</option>
              <option value="work">调休上班</option>
            </select>
          </Field>
          <Field label="开始日期" required><input className="inp" type="date" value={form.from} onChange={e => setForm(f => ({ ...f, from: e.target.value }))} required /></Field>
          <Field label="结束日期" hint="一天的可不填"><input className="inp" type="date" value={form.to} onChange={e => setForm(f => ({ ...f, to: e.target.value }))} /></Field>
          <div className="pb-1"><button className="btn-primary w-full" disabled={busy}>{busy ? '保存中…' : '添加'}</button></div>
        </form>
      )}
      <div className="card overflow-x-auto">
        {!list ? <Spinner /> : groups.length === 0 ? <Empty text="还没有录入节假日" /> : (
          <table className="tbl">
            <thead><tr><th>名称</th><th>日期</th><th>天数</th><th>类型</th>{canEdit && <th className="text-right">操作</th>}</tr></thead>
            <tbody>
              {groups.map(g => (
                <tr key={g.from}>
                  <td className="font-medium">{g.name}</td>
                  <td className="tabular-nums">{g.from}{g.to !== g.from ? ` 至 ${g.to}` : ''}</td>
                  <td className="tabular-nums">{Math.round((D(g.to) - D(g.from)) / 864e5) + 1}</td>
                  <td>{g.kind === 'rest' ? <Badge color="slate">放假</Badge> : <Badge color="amber">调休上班</Badge>}</td>
                  {canEdit && <td className="text-right">
                    <button className="btn-danger !px-2.5 !py-1 text-xs" disabled={busy}
                      onClick={() => confirm(`删除「${g.name} ${g.from}${g.to !== g.from ? ' 至 ' + g.to : ''}」？`) && save({ from: g.from, to: g.to, kind: '' }, `已删除：${g.name}`)}>删除</button>
                  </td>}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

export default function Workdays() {
  const { filterDepts, error: deptErr, loading } = useDepts()
  const time = useServerTime()
  const [tab, setTab] = useState('dept')
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">休息日安排</h2>
        <div className="flex gap-1 rounded-lg bg-slate-100 p-1 text-sm">
          {[['dept', '科室每天的安排'], ['cal', '全院工作日历（节假日 / 调休）']].map(([k, t]) => (
            <button key={k} type="button" onClick={() => setTab(k)}
              className={`rounded-md px-3 py-1.5 ${tab === k ? 'bg-white font-medium text-primary shadow-sm' : 'text-slate-600'}`}>{t}</button>
          ))}
        </div>
      </div>
      <ErrorTip error={deptErr} className="mb-3" />
      {tab === 'cal' ? <WorkCalendar /> : loading || !time ? <Spinner /> : filterDepts.length === 0 ? <Empty text="没有可管理的科室" />
        : <DeptPlan depts={filterDepts} filterDepts={filterDepts} today={time.date} />}
    </div>
  )
}
