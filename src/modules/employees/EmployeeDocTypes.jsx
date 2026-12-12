import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import { logActivity } from '../../lib/logger'
import { appConfirm } from '../../components/ui/AppDialog'
import Modal from '../../components/ui/Modal'
import Icon from '../../components/ui/Icon'
import { useDragReorder, moveItem, DragHandle } from '../../components/ui/DragReorder'

// Same look as Masters > Job Departments / Casual Roster.
var INPUT = 'h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[16px] sm:text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500 transition'
var BTN_PRIMARY = 'inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0'
var BTN_GHOST = 'inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[13px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors'
var CARD = 'bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)]'
var LABEL = 'block mb-1.5 text-[12px] font-bold text-slate-700'
var TH = 'px-3 py-2.5 text-[11px] font-bold text-slate-700 uppercase tracking-[0.08em] whitespace-nowrap'
var TD = 'px-3 py-2 align-middle'

var EMPTY_FORM = { key: '', label: '', mandatory: false, has_expiry: false, active: true }

function toKey(s) { return (s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') }

function Switch({ on, onClick, disabled, label, tone }) {
  var bg = on ? (tone === 'emerald' ? 'bg-emerald-500' : 'bg-indigo-600') : 'bg-slate-300'
  return (
    <button type="button" role="switch" aria-checked={!!on} aria-label={label} title={label} onClick={onClick} disabled={disabled}
      className="inline-flex items-center h-8 disabled:opacity-50 disabled:cursor-not-allowed">
      <span className={'relative inline-flex w-9 h-5 shrink-0 rounded-full transition-colors ' + bg}>
        <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ' + (on ? 'translate-x-4' : '')} />
      </span>
    </button>
  )
}

function EmployeeDocTypes({ profile }) {
  var perms = (profile && profile.permissions) || []
  var isAdmin = profile?.role === 'admin' || perms.indexOf('feature_admin') !== -1
  var canEdit = isAdmin || perms.indexOf('admin_masters') !== -1 || perms.indexOf('feature_employees') !== -1
  var canDelete = isAdmin || perms.indexOf('admin_masters') !== -1

  var [rows, setRows] = useState([])
  var [loading, setLoading] = useState(true)
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')
  var [search, setSearch] = useState('')
  var [status, setStatus] = useState('all') // 'all' | 'on' | 'off'

  // Add / edit popup. editRow null + formOpen = adding.
  var [formOpen, setFormOpen] = useState(false)
  var [editRow, setEditRow] = useState(null)
  var [form, setForm] = useState(EMPTY_FORM)
  var [keyTouched, setKeyTouched] = useState(false)

  useEffect(function () { load() }, [])

  async function load() {
    var { data, error: e } = await supabase.from('employee_document_types')
      .select('id, key, label, mandatory, has_expiry, sort_order, active')
      .order('sort_order', { ascending: true }).order('label')
    if (e) { setError(e.message); setLoading(false); return }
    setRows(data || [])
    setLoading(false)
  }

  function openAdd() {
    setForm(EMPTY_FORM); setEditRow(null); setKeyTouched(false); setError(''); setFormOpen(true)
  }

  function openEdit(row) {
    setForm({ key: row.key, label: row.label, mandatory: !!row.mandatory, has_expiry: !!row.has_expiry, active: !!row.active })
    setEditRow(row); setError(''); setFormOpen(true)
  }

  function closeForm() { setFormOpen(false); setEditRow(null); setError('') }

  function setF(field, val) { setForm(function (prev) { var n = Object.assign({}, prev); n[field] = val; return n }) }

  async function submitForm(ev) {
    ev.preventDefault()
    if (saving) return
    if (!form.label.trim()) { setError('Label required'); return }
    setSaving(true); setError('')
    if (editRow) {
      var { error: e } = await supabase.from('employee_document_types')
        .update({ label: form.label.trim(), mandatory: !!form.mandatory, has_expiry: !!form.has_expiry, active: !!form.active })
        .eq('id', editRow.id)
      setSaving(false)
      if (e) { setError(e.message); return }
      try { await logActivity('EMP_DOC_TYPE_UPDATE', editRow.key) } catch (_) {}
    } else {
      var k = toKey(form.key || form.label)
      if (!k) { setSaving(false); setError('Key required (lowercase, no spaces)'); return }
      var maxSort = rows.reduce(function (m, r) { return Math.max(m, Number(r.sort_order) || 0) }, 0)
      var { error: e2 } = await supabase.from('employee_document_types').insert({
        key: k,
        label: form.label.trim(),
        mandatory: !!form.mandatory,
        has_expiry: !!form.has_expiry,
        sort_order: maxSort + 10,
        active: true,
      })
      setSaving(false)
      if (e2) { setError(e2.message); return }
      try { await logActivity('EMP_DOC_TYPE_CREATE', k) } catch (_) {}
    }
    closeForm()
    load()
  }

  // One-click flags straight from the table (optimistic, reverts on error).
  async function patchRow(row, patch) {
    setError('')
    setRows(function (prev) { return prev.map(function (r) { return r.id === row.id ? Object.assign({}, r, patch) : r }) })
    var { error: e } = await supabase.from('employee_document_types').update(patch).eq('id', row.id)
    if (e) { setError(e.message); load(); return }
    try { await logActivity('EMP_DOC_TYPE_UPDATE', row.key) } catch (_) {}
  }

  async function deleteRow(row) {
    if (saving) return
    if (!(await appConfirm('Delete "' + row.label + '"? Existing employee documents of this type stay in place but will no longer appear as an option.'))) return
    setSaving(true)
    var { error: e } = await supabase.from('employee_document_types').delete().eq('id', row.id)
    setSaving(false)
    if (e) { setError(e.message); return }
    try { await logActivity('EMP_DOC_TYPE_DELETE', row.key) } catch (_) {}
    load()
  }

  // Drag-to-reorder replaces typing sort numbers: the new order is saved
  // straight away as 10, 20, 30… (only rows whose number changed are written).
  var dr = useDragReorder(async function (from, to) {
    var next = moveItem(rows, from, to).map(function (r, i) { return Object.assign({}, r, { sort_order: (i + 1) * 10 }) })
    var changed = next.filter(function (r) {
      var old = rows.find(function (o) { return o.id === r.id })
      return !old || Number(old.sort_order) !== r.sort_order
    })
    setRows(next)
    setError('')
    var results = await Promise.all(changed.map(function (r) {
      return supabase.from('employee_document_types').update({ sort_order: r.sort_order }).eq('id', r.id)
    }))
    var failed = results.find(function (res) { return res.error })
    if (failed) { setError('Reorder failed: ' + failed.error.message); load() }
  })

  if (!canEdit) {
    return <p className="text-slate-400 text-sm text-center py-8">Not permitted.</p>
  }

  if (loading) {
    return <p className="text-slate-400 text-sm text-center py-8">Loading...</p>
  }

  var q = search.trim().toLowerCase()
  var searched = rows.filter(function (r) { return !q || (r.label + ' ' + r.key).toLowerCase().indexOf(q) !== -1 })
  var onCount = searched.filter(function (r) { return r.active }).length
  var offCount = searched.length - onCount
  var filtered = searched.filter(function (r) { return status === 'all' || (status === 'on' ? r.active : !r.active) })
  var activeTotal = rows.filter(function (r) { return r.active }).length
  var mandatoryTotal = rows.filter(function (r) { return r.active && r.mandatory }).length
  var canDrag = !q && status === 'all'
  var segs = [
    { key: 'all', label: 'All', n: searched.length },
    { key: 'on', label: 'Active', n: onCount },
    { key: 'off', label: 'Inactive', n: offCount },
  ]

  function switchRow(title, desc, on, onClick, disabled) {
    return (
      <button type="button" role="switch" aria-checked={!!on} onClick={onClick} disabled={disabled}
        className="w-full flex items-center justify-between gap-3 rounded-xl border border-slate-200 px-3.5 py-3 text-left hover:bg-slate-50 transition-colors disabled:opacity-50">
        <span>
          <span className="block text-[13.5px] font-bold text-slate-800">{title}</span>
          <span className="block text-[12px] text-slate-500">{desc}</span>
        </span>
        <span className={'relative inline-flex w-9 h-5 shrink-0 rounded-full transition-colors ' + (on ? 'bg-indigo-600' : 'bg-slate-300')}>
          <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ' + (on ? 'translate-x-4' : '')} />
        </span>
      </button>
    )
  }

  return (
    <div className={CARD + ' overflow-hidden'}>
      <Modal open={formOpen} onClose={closeForm} title={editRow ? 'Edit document type' : 'Add document type'}
        subtitle="Documents HR can attach to an employee's profile.">
        <form onSubmit={submitForm} className="space-y-4">
          {error && <p className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-[13px] text-rose-700">{error}</p>}
          <div>
            <label className={LABEL}>Label <span className="text-rose-500">*</span></label>
            <input type="text" value={form.label} autoFocus
              onChange={function (e) {
                var v = e.target.value
                setForm(function (prev) {
                  var n = Object.assign({}, prev, { label: v })
                  if (!editRow && !keyTouched) n.key = toKey(v)
                  return n
                })
              }}
              placeholder="e.g. Aadhaar Card" className={INPUT + ' w-full font-semibold'} />
          </div>
          <div>
            <label className={LABEL}>Key {editRow && <span className="font-medium text-slate-400">(can't be changed)</span>}</label>
            <input type="text" value={form.key} disabled={!!editRow}
              onChange={function (e) { setKeyTouched(true); setF('key', e.target.value) }}
              placeholder="aadhaar_card" className={INPUT + ' w-full disabled:bg-slate-50 disabled:text-slate-500'} />
            {!editRow && <p className="mt-1 text-[12px] text-slate-500">Filled from the label. Lowercase letters, numbers and _ only.</p>}
          </div>
          <div className="space-y-2">
            {switchRow('Mandatory', 'Every employee must upload this document.', form.mandatory, function () { setF('mandatory', !form.mandatory) })}
            {switchRow('Has expiry', 'Asks for an expiry date when the document is uploaded.', form.has_expiry, function () { setF('has_expiry', !form.has_expiry) })}
            {editRow && switchRow('Active', 'Inactive types no longer show as an option.', form.active, function () { setF('active', !form.active) })}
          </div>
          <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
            <button type="button" onClick={closeForm} className={BTN_GHOST}>Cancel</button>
            <button type="submit" disabled={saving || !form.label.trim()} className={BTN_PRIMARY}>
              {!editRow && <Icon name="plus" size={15} />}
              {saving ? 'Saving...' : (editRow ? 'Save changes' : 'Add type')}
            </button>
          </div>
        </form>
      </Modal>

      <div className="px-5 pt-5 pb-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-display text-[21px] leading-tight font-extrabold tracking-[-0.01em] text-slate-900">Employee Document Types</h2>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{rows.length}</span>
            </div>
            <p className="mt-1 text-[13px] font-medium text-slate-500">
              Documents HR can attach to employees · <span className="text-slate-700 font-semibold">{activeTotal} active</span> · <span className="text-slate-700 font-semibold">{mandatoryTotal} mandatory</span>
            </p>
          </div>
          <button onClick={openAdd} className={BTN_PRIMARY}>
            <Icon name="plus" size={15} />Add document type
          </button>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input type="text" value={search} onChange={function (e) { setSearch(e.target.value) }}
              placeholder="Search document types..." className={INPUT + ' w-full pl-9'} />
          </div>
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
        {!formOpen && error && <p className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-[13px] text-rose-700">{error}</p>}
      </div>

      {rows.length === 0 ? (
        <div className="px-6 pb-14 pt-6 text-center">
          <span className="mx-auto mb-3 w-11 h-11 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center"><Icon name="fileText" size={20} /></span>
          <p className="font-display text-[15px] font-bold text-slate-800">No document types yet</p>
          <p className="mt-1 text-[13px] text-slate-500">Add the first one using the button above.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left">
            <thead>
              <tr className="bg-slate-50 border-y border-slate-200">
                <th className={TH + ' w-10'}></th>
                <th className={TH}>Document</th>
                <th className={TH + ' w-28 text-center'}>Mandatory</th>
                <th className={TH + ' w-28 text-center'}>Has expiry</th>
                <th className={TH + ' w-28 text-center'}>Active</th>
                <th className={TH + ' w-24'}></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map(function (r) {
                var idx = rows.indexOf(r)
                var on = !!r.active
                // Drop marker as a coloured edge on the cells (a <span> can't sit inside a <tr>).
                var edge = dr.dropEdge(idx)
                return (
                  <tr key={r.id} {...dr.rowProps(idx)}
                    className={'transition-colors ' + (edge === 'top' ? '[&>td]:shadow-[inset_0_2px_0_#6366f1] ' : edge === 'bottom' ? '[&>td]:shadow-[inset_0_-2px_0_#6366f1] ' : '') + (dr.isDragged(idx) ? 'bg-indigo-50/70 opacity-60' : on ? 'hover:bg-slate-50/70' : 'bg-slate-50/40 hover:bg-slate-50')}>
                    <td className={TD}>
                      <DragHandle {...dr.handleProps(idx, !canDrag)} label={'Drag to reorder ' + r.label}
                        title={canDrag ? 'Drag to reorder' : 'Clear search and filters to reorder'} />
                    </td>
                    <td className={TD}>
                      <div className="flex items-center gap-3 min-w-0">
                        <span className={'w-8 h-8 shrink-0 rounded-lg flex items-center justify-center ' + (on ? 'bg-indigo-50 text-indigo-600' : 'bg-slate-100 text-slate-400')}>
                          <Icon name="fileText" size={15} />
                        </span>
                        <div className="min-w-0">
                          <div className={'text-[14px] font-bold truncate ' + (on ? 'text-slate-900' : 'text-slate-400')}>{r.label}</div>
                          <div className="mt-0.5 text-[12px] font-medium text-slate-500 truncate">{r.key.replace(/_/g, ' ')}</div>
                        </div>
                      </div>
                    </td>
                    <td className={TD + ' text-center'}>
                      <Switch on={r.mandatory} label={'Mandatory: ' + r.label} onClick={function () { patchRow(r, { mandatory: !r.mandatory }) }} />
                    </td>
                    <td className={TD + ' text-center'}>
                      <Switch on={r.has_expiry} label={'Has expiry: ' + r.label} onClick={function () { patchRow(r, { has_expiry: !r.has_expiry }) }} />
                    </td>
                    <td className={TD + ' text-center'}>
                      <Switch on={r.active} tone="emerald" label={'Active: ' + r.label} onClick={function () { patchRow(r, { active: !r.active }) }} />
                    </td>
                    <td className={TD + ' text-right whitespace-nowrap'}>
                      <div className="flex items-center gap-0.5 justify-end">
                        <button type="button" onClick={function () { openEdit(r) }} title="Edit" aria-label="Edit"
                          className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-700 transition-colors">
                          <Icon name="edit" size={15} />
                        </button>
                        {canDelete && (
                          <button type="button" onClick={function () { deleteRow(r) }} title="Delete" aria-label="Delete"
                            className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 hover:bg-rose-50 hover:text-rose-600 transition-colors">
                            <Icon name="trash" size={15} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {filtered.length === 0 && (
            <p className="px-5 py-8 text-center text-[13px] font-medium text-slate-500">
              No document types match{q ? ' "' + search.trim() + '"' : ''}{status !== 'all' ? ' (' + (status === 'on' ? 'active' : 'inactive') + ')' : ''}.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

export default EmployeeDocTypes
