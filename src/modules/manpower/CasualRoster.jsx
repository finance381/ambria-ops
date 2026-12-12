import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import { fetchPickableDepartments } from '../../lib/departments'
import { logActivity } from '../../lib/logger'
import { appConfirm } from '../../components/ui/AppDialog'
import Modal from '../../components/ui/Modal'
import Icon from '../../components/ui/Icon'

// Same look as Masters > Job Departments.
var INPUT = 'h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500 transition disabled:bg-slate-50 disabled:text-slate-400'
var BTN_PRIMARY = 'inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0'
var BTN_GHOST = 'inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[13px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors'
var CARD = 'bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)]'
var LABEL = 'block mb-1.5 text-[12px] font-bold text-slate-700'
var TH = 'px-5 py-2.5 text-[11px] font-bold text-slate-700 uppercase tracking-[0.08em] whitespace-nowrap'
var TD = 'px-5 py-2 align-middle'

var RATE_TYPES = [
  { value: 'unit', label: 'Unit' },
  { value: 'set', label: 'Set' },
]

function CasualRoster({ profile }) {
  var [rows, setRows] = useState([])
  var [loading, setLoading] = useState(true)
  var [saving, setSaving] = useState(false)
  var [departments, setDepartments] = useState([])
  var [subDepartments, setSubDepartments] = useState([])
  var [casualTypes, setCasualTypes] = useState([])
  var [search, setSearch] = useState('')
  var [status, setStatus] = useState('all') // 'all' | 'on' | 'off'
  var [deptFilter, setDeptFilter] = useState('')
  var [typeOpen, setTypeOpen] = useState(false)

  // Form
  var [showForm, setShowForm] = useState(false)
  var [editRow, setEditRow] = useState(null)
  var [fDeptId, setFDeptId] = useState('')
  var [fSubDeptId, setFSubDeptId] = useState('')
  var [fCasualType, setFCasualType] = useState('')
  var [fRateType, setFRateType] = useState('unit')
  var [fRate, setFRate] = useState('')

  useEffect(function () { loadRows(); loadRefData() }, [])

  async function loadRows() {
    setLoading(true)
    var { data } = await supabase.from('casual_roster')
      .select('*, departments(name), sub_departments(name)')
      .order('sort_order').order('casual_type')
    setRows(data || [])
    setLoading(false)
  }

  async function loadRefData() {
    var [dR, sdR, ctR] = await Promise.all([
      fetchPickableDepartments(),
      supabase.from('sub_departments').select('id, name, department_id, departments!inner(hide_from_lists)').eq('active', true).eq('departments.hide_from_lists', false).order('name'),
      supabase.from('casual_types').select('id, name').eq('active', true).order('name'),
    ])
    setDepartments(dR.data || [])
    setSubDepartments(sdR.data || [])
    setCasualTypes(ctR.data || [])
  }

  function resetForm() {
    setFDeptId(''); setFSubDeptId(''); setFCasualType(''); setFRateType('unit'); setFRate('')
    setEditRow(null); setShowForm(false)
  }

  function openEdit(row) {
    setEditRow(row)
    setFDeptId(row.department_id ? String(row.department_id) : '')
    setFSubDeptId(row.sub_department_id ? String(row.sub_department_id) : '')
    setFCasualType(row.casual_type || '')
    setFRateType(row.rate_type || 'unit')
    setFRate(row.rate_paise ? String(row.rate_paise / 100) : '')
    setShowForm(true)
  }

  // Ensures a freshly-typed Casual Type is remembered for next time's
  // suggestions, the same "type freely, persist new ones" shape Purchase.jsx
  // already uses for vendors — just without the extra confirm step, since
  // there's no other metadata to collect for a casual type.
  async function rememberCasualType(name) {
    var isKnown = casualTypes.some(function (ct) { return ct.name.toLowerCase() === name.toLowerCase() })
    if (isKnown) return
    await supabase.from('casual_types').upsert({ name: name }, { onConflict: 'name' })
  }

  async function saveRow() {
    if (!fCasualType.trim() || !fRate || saving) return
    setSaving(true)

    var payload = {
      department_id: fDeptId ? Number(fDeptId) : null,
      sub_department_id: fSubDeptId ? Number(fSubDeptId) : null,
      casual_type: fCasualType.trim(),
      rate_type: fRateType,
      rate_paise: Math.round(Number(fRate) * 100),
    }

    if (editRow) {
      var { error } = await supabase.from('casual_roster').update(payload).eq('id', editRow.id)
      if (error) { alert('Failed: ' + error.message); setSaving(false); return }
      try { await logActivity('CASUAL_ROLE_UPDATE', fCasualType.trim()) } catch (_) {}
    } else {
      var { error } = await supabase.from('casual_roster').insert(payload)
      if (error) { alert('Failed: ' + error.message); setSaving(false); return }
      try { await logActivity('CASUAL_ROLE_CREATE', fCasualType.trim()) } catch (_) {}
    }

    await rememberCasualType(fCasualType.trim())

    setSaving(false)
    resetForm()
    loadRows()
    loadRefData()
  }

  async function toggleActive(row) {
    await supabase.from('casual_roster').update({ is_active: !row.is_active }).eq('id', row.id)
    loadRows()
  }

  async function deleteRow(row) {
    if (!(await appConfirm('Delete "' + row.casual_type + '"? This fails if assignments exist.'))) return
    var { error } = await supabase.from('casual_roster').delete().eq('id', row.id)
    if (error) { alert('Cannot delete: ' + error.message); return }
    try { await logActivity('CASUAL_ROLE_DELETE', row.casual_type) } catch (_) {}
    loadRows()
  }

  var visibleSubDepts = subDepartments.filter(function (sd) { return String(sd.department_id) === String(fDeptId) })

  if (loading) return <p className="text-sm text-slate-400 text-center py-8">Loading...</p>

  var q = search.trim().toLowerCase()
  var searched = rows.filter(function (r) {
    if (deptFilter && String(r.department_id || '') !== deptFilter) return false
    if (!q) return true
    var hay = [r.casual_type, r.departments && r.departments.name, r.sub_departments && r.sub_departments.name].join(' ').toLowerCase()
    return hay.indexOf(q) !== -1
  })
  var onCount = searched.filter(function (r) { return r.is_active }).length
  var offCount = searched.length - onCount
  var filtered = searched.filter(function (r) { return status === 'all' || (status === 'on' ? r.is_active : !r.is_active) })
  var activeTotal = rows.filter(function (r) { return r.is_active }).length
  var segs = [
    { key: 'all', label: 'All', n: searched.length },
    { key: 'on', label: 'Active', n: onCount },
    { key: 'off', label: 'Inactive', n: offCount },
  ]
  // Only departments that actually have roster rows are worth filtering by.
  var usedDepts = []
  var seenDept = {}
  rows.forEach(function (r) {
    if (r.department_id && !seenDept[r.department_id]) {
      seenDept[r.department_id] = true
      usedDepts.push({ id: String(r.department_id), name: (r.departments && r.departments.name) || ('#' + r.department_id) })
    }
  })
  usedDepts.sort(function (a, b) { return a.name.localeCompare(b.name) })

  // Suggestions only while typing, and never the exact name already typed.
  var tq = fCasualType.trim().toLowerCase()
  var typeSuggestions = !tq ? [] : casualTypes.filter(function (ct) {
    var n = ct.name.toLowerCase()
    return n !== tq && n.indexOf(tq) !== -1
  }).slice(0, 30)

  function openAdd() { resetForm(); setShowForm(true) }

  return (
    <div className={CARD + ' overflow-hidden'}>
      <Modal open={showForm} onClose={resetForm} title={editRow ? 'Edit casual entry' : 'Add casual entry'}
        subtitle="Casual staff type and the rate paid for them, used in store requisitions.">
        <form onSubmit={function (e) { e.preventDefault(); saveRow() }} className="space-y-4">
          <div>
            <label className={LABEL}>Casual type <span className="text-rose-500">*</span></label>
            <div className="relative">
              <input type="text" value={fCasualType} autoFocus autoComplete="off"
                onChange={function (e) { setFCasualType(e.target.value); setTypeOpen(true) }}
                onBlur={function () { setTimeout(function () { setTypeOpen(false) }, 120) }}
                onKeyDown={function (e) { if (e.key === 'Escape' && typeOpen) { e.stopPropagation(); setTypeOpen(false) } }}
                placeholder="e.g. Chaat causal Aloo Tikki" className={INPUT + ' w-full'} />
              {typeOpen && typeSuggestions.length > 0 && (
                <div className="absolute z-20 left-0 right-0 top-full mt-1 max-h-56 overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-lg py-1">
                  {typeSuggestions.map(function (ct) {
                    return (
                      <button key={ct.id} type="button"
                        onMouseDown={function (e) { e.preventDefault(); setFCasualType(ct.name); setTypeOpen(false) }}
                        className="w-full text-left px-3 py-2 text-[13.5px] font-medium text-slate-700 hover:bg-indigo-50 hover:text-indigo-700">
                        {ct.name}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Department</label>
              <SmartSelect value={fDeptId} onChange={function (e) { setFDeptId(e.target.value); setFSubDeptId('') }} className={INPUT + ' w-full'}>
                <option value="">—</option>
                {departments.map(function (d) { return <option key={d.id} value={d.id}>{d.name}</option> })}
              </SmartSelect>
            </div>
            <div>
              <label className={LABEL}>Sub-department</label>
              <SmartSelect value={fSubDeptId} onChange={function (e) { setFSubDeptId(e.target.value) }} disabled={!fDeptId} className={INPUT + ' w-full'}>
                <option value="">—</option>
                {visibleSubDepts.map(function (sd) { return <option key={sd.id} value={sd.id}>{sd.name}</option> })}
              </SmartSelect>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={LABEL}>Rate (₹) <span className="text-rose-500">*</span></label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[14px] font-semibold text-slate-400 pointer-events-none">₹</span>
                <input type="number" min="0" value={fRate} onChange={function (e) { setFRate(e.target.value) }}
                  placeholder="0" className={INPUT + ' w-full pl-7 tabular-nums'} />
              </div>
            </div>
            <div>
              <label className={LABEL}>Per</label>
              <div className="inline-flex w-full p-1 rounded-lg bg-slate-100 h-10">
                {RATE_TYPES.map(function (t) {
                  var on = fRateType === t.value
                  return (
                    <button key={t.value} type="button" onClick={function () { setFRateType(t.value) }}
                      className={'flex-1 rounded-md text-[13px] font-bold transition-colors ' + (on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
                      {t.label}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
            <button type="button" onClick={resetForm} className={BTN_GHOST}>Cancel</button>
            <button type="submit" disabled={saving || !fCasualType.trim() || !fRate} className={BTN_PRIMARY}>
              {!editRow && <Icon name="plus" size={15} />}
              {saving ? 'Saving...' : (editRow ? 'Save changes' : 'Add entry')}
            </button>
          </div>
        </form>
      </Modal>

      <div className="px-5 pt-5 pb-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-display text-[21px] leading-tight font-extrabold tracking-[-0.01em] text-slate-900">Casual Roster</h2>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{rows.length}</span>
            </div>
            <p className="mt-1 text-[13px] font-medium text-slate-500">
              Casual staff types and their rates · <span className="text-slate-700 font-semibold">{activeTotal} active</span>
            </p>
          </div>
          <button onClick={openAdd} className={BTN_PRIMARY}>
            <Icon name="plus" size={15} />Add entry
          </button>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input type="text" value={search} onChange={function (e) { setSearch(e.target.value) }}
              placeholder="Search casual type or department..." className={INPUT + ' w-full pl-9'} />
          </div>
          {usedDepts.length > 1 && (
            <SmartSelect value={deptFilter} onChange={function (e) { setDeptFilter(e.target.value) }} className={INPUT + ' sm:w-48'} aria-label="Filter by department">
              <option value="">All departments</option>
              {usedDepts.map(function (d) { return <option key={d.id} value={d.id}>{d.name}</option> })}
            </SmartSelect>
          )}
          <div className="inline-flex p-1 rounded-lg bg-slate-100 self-start sm:self-auto">
            {segs.map(function (s) {
              var on = status === s.key
              return (
                <button key={s.key} type="button" onClick={function () { setStatus(s.key) }}
                  className={'inline-flex items-center gap-1.5 h-8 px-3 rounded-md text-[13px] font-bold transition-colors ' +
                    (on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
                  {s.label}
                  <span className={'text-[11px] tabular-nums ' + (on ? 'text-indigo-600' : 'text-slate-400')}>{s.n}</span>
                </button>
              )
            })}
          </div>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="px-6 pb-14 pt-6 text-center">
          <span className="mx-auto mb-3 w-11 h-11 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center"><Icon name="users" size={20} /></span>
          <p className="font-display text-[15px] font-bold text-slate-800">No casual roster entries yet</p>
          <p className="mt-1 text-[13px] text-slate-500">Add the first one using the button above.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left">
            <thead>
              <tr className="bg-slate-50 border-y border-slate-200">
                <th className={TH}>Casual type</th>
                <th className={TH + ' w-56'}>Department</th>
                <th className={TH + ' w-36 text-right'}>Rate</th>
                <th className={TH + ' w-36'}>Status</th>
                <th className={TH + ' w-24'}></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map(function (row) {
                var on = !!row.is_active
                return (
                  <tr key={row.id} className={'transition-colors ' + (on ? 'hover:bg-slate-50/70' : 'bg-slate-50/40 hover:bg-slate-50')}>
                    <td className={TD}>
                      <span className={'text-[14px] font-bold ' + (on ? 'text-slate-900' : 'text-slate-400')}>{row.casual_type}</span>
                    </td>
                    <td className={TD}>
                      {row.departments && row.departments.name ? (
                        <div className="flex flex-wrap items-center gap-1 text-[12.5px]">
                          <span className="px-2 py-0.5 rounded-md bg-slate-100 font-semibold text-slate-700">{row.departments.name}</span>
                          {row.sub_departments && row.sub_departments.name && (
                            <><span className="text-slate-300">›</span><span className="font-medium text-slate-500">{row.sub_departments.name}</span></>
                          )}
                        </div>
                      ) : <span className="text-[12.5px] text-slate-400">—</span>}
                    </td>
                    <td className={TD + ' text-right whitespace-nowrap'}>
                      <span className={'text-[14px] font-extrabold tabular-nums ' + (on ? 'text-slate-900' : 'text-slate-400')}>₹{((row.rate_paise || 0) / 100).toLocaleString('en-IN')}</span>
                      <span className="ml-1 text-[12px] font-medium text-slate-400">/ {row.rate_type}</span>
                    </td>
                    <td className={TD}>
                      <button type="button" role="switch" aria-checked={on}
                        onClick={function () { toggleActive(row) }}
                        title={on ? 'Click to make inactive' : 'Click to make active'}
                        className="flex items-center gap-2 h-8">
                        <span className={'relative inline-flex w-9 h-5 shrink-0 rounded-full transition-colors ' + (on ? 'bg-emerald-500' : 'bg-slate-300')}>
                          <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ' + (on ? 'translate-x-4' : '')} />
                        </span>
                        <span className={'text-[12.5px] leading-none font-semibold ' + (on ? 'text-emerald-700' : 'text-slate-400')}>{on ? 'Active' : 'Inactive'}</span>
                      </button>
                    </td>
                    <td className={TD + ' text-right whitespace-nowrap'}>
                      <div className="flex items-center gap-0.5 justify-end">
                        <button type="button" onClick={function () { openEdit(row) }} title="Edit" aria-label="Edit"
                          className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-700 transition-colors">
                          <Icon name="edit" size={15} />
                        </button>
                        <button type="button" onClick={function () { deleteRow(row) }} title="Delete" aria-label="Delete"
                          className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 hover:bg-rose-50 hover:text-rose-600 transition-colors">
                          <Icon name="trash" size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {filtered.length === 0 && (
            <p className="px-5 py-8 text-center text-[13px] font-medium text-slate-500">
              No entries match{q ? ' "' + search.trim() + '"' : ''}{status !== 'all' ? ' (' + (status === 'on' ? 'active' : 'inactive') + ')' : ''}.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

export default CasualRoster
