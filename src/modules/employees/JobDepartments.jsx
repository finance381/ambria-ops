import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import { logActivity } from '../../lib/logger'
import { useRealtime } from '../../lib/useRealtime'
import { dupExists } from '../../lib/format'
import { appConfirm } from '../../components/ui/AppDialog'
import Modal from '../../components/ui/Modal'
import Icon from '../../components/ui/Icon'
import { useDragReorder, moveItem, DragHandle } from '../../components/ui/DragReorder'

// Same look as Masters > Categories / Income Types.
var INPUT = 'h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500 transition'
var BTN_PRIMARY = 'inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0'
var BTN_GHOST = 'inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[13px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors'
var CARD = 'bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)]'
var LABEL = 'block mb-1.5 text-[12px] font-bold text-slate-700'
var TH = 'px-5 py-2.5 text-[11px] font-bold text-slate-700 uppercase tracking-[0.08em] whitespace-nowrap'
var TD = 'px-5 py-1.5 align-middle'

function JobDepartments() {
  var [rows, setRows] = useState([])
  var [loading, setLoading] = useState(true)
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')
  var [search, setSearch] = useState('')
  var [status, setStatus] = useState('all') // 'all' | 'on' | 'off'
  var [addOpen, setAddOpen] = useState(false)

  var [newName, setNewName] = useState('')

  var [editing, setEditing] = useState(null) // row id
  var [editName, setEditName] = useState('')

  useRealtime(['job_departments'], function () { if (!saving) loadAll() })

  useEffect(function () { loadAll() }, [])

  async function loadAll() {
    var { data, error: err } = await supabase.from('job_departments')
      .select('*').order('sort_order').order('name')
    if (err) { setError(err.message) } else { setRows(data || []) }
    setLoading(false)
  }

  async function addRow(e) {
    e.preventDefault()
    if (saving) return
    if (!newName.trim()) return
    if (dupExists(rows, function (r) { return r.name }, newName)) {
      setError('Job department "' + newName.trim() + '" already exists'); return
    }
    setSaving(true); setError('')
    // New departments go to the bottom of the list; drag to move them.
    var maxSort = rows.reduce(function (m, r) { return Math.max(m, Number(r.sort_order) || 0) }, 0)
    var payload = { name: newName.trim(), sort_order: maxSort + 10, is_active: true }
    var { error: err } = await supabase.from('job_departments').insert(payload)
    if (err) { setError(err.message) } else {
      try { await logActivity('JOBDEPT_CREATE', newName.trim()) } catch (_) {}
      setNewName(''); setAddOpen(false); loadAll()
    }
    setSaving(false)
  }

  function openEdit(row) {
    setEditing(row.id)
    setEditName(row.name)
    setError('')
  }

  async function saveEdit(row) {
    if (saving) return
    if (!editName.trim()) return
    if (dupExists(rows, function (r) { return r.name }, editName, row.id)) {
      setError('Job department "' + editName.trim() + '" already exists'); return
    }
    setSaving(true); setError('')
    var payload = { name: editName.trim() }
    var { error: err } = await supabase.from('job_departments').update(payload).eq('id', row.id)
    if (err) { setError(err.message) } else {
      try { await logActivity('JOBDEPT_UPDATE', row.name + ' → ' + editName.trim()) } catch (_) {}
      setEditing(null); loadAll()
    }
    setSaving(false)
  }

  async function toggleActive(row) {
    if (saving) return
    setSaving(true)
    var { error: err } = await supabase.from('job_departments')
      .update({ is_active: !row.is_active }).eq('id', row.id)
    if (err) { setError(err.message) } else {
      try { await logActivity('JOBDEPT_TOGGLE', row.name + ' → ' + (row.is_active ? 'inactive' : 'active')) } catch (_) {}
      loadAll()
    }
    setSaving(false)
  }

  async function deleteRow(row) {
    if (!(await appConfirm('Delete job department "' + row.name + '"? Employees tagged with this dept will lose the tag.'))) return
    setSaving(true); setError('')
    var { error: err } = await supabase.from('job_departments').delete().eq('id', row.id)
    if (err) { setError('Delete failed: ' + err.message) } else {
      try { await logActivity('JOBDEPT_DELETE', row.name) } catch (_) {}
      loadAll()
    }
    setSaving(false)
  }

  // Drag-to-reorder replaces typing order numbers: the new order is saved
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
      return supabase.from('job_departments').update({ sort_order: r.sort_order }).eq('id', r.id)
    }))
    var failed = results.find(function (res) { return res.error })
    if (failed) { setError('Reorder failed: ' + failed.error.message); loadAll() }
  })

  if (loading) {
    return <p className="text-sm text-slate-400 text-center py-8">Loading...</p>
  }

  var q = search.trim().toLowerCase()
  var searched = rows.filter(function (r) { return !q || r.name.toLowerCase().indexOf(q) !== -1 })
  var onCount = searched.filter(function (r) { return r.is_active }).length
  var offCount = searched.length - onCount
  var filtered = searched.filter(function (r) { return status === 'all' || (status === 'on' ? r.is_active : !r.is_active) })
  var activeTotal = rows.filter(function (r) { return r.is_active }).length
  // Hidden rows would make the drop spot ambiguous, so drag only on the full list.
  var canDrag = !q && status === 'all'
  var editingRow = editing ? rows.find(function (r) { return r.id === editing }) : null
  var segs = [
    { key: 'all', label: 'All', n: searched.length },
    { key: 'on', label: 'Active', n: onCount },
    { key: 'off', label: 'Inactive', n: offCount },
  ]

  function closeAdd() { setAddOpen(false); setNewName(''); setError('') }
  function closeEdit() { setEditing(null); setError('') }

  function errorBox() {
    return error ? <p className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-[13px] text-rose-700">{error}</p> : null
  }

  function formFields(name, setName, autoFocus) {
    return (
      <div>
        <label className={LABEL}>Department name <span className="text-rose-500">*</span></label>
        <input type="text" value={name} onChange={function (e) { setName(e.target.value) }} autoFocus={autoFocus}
          placeholder="e.g. Venue Sales" className={INPUT + ' w-full'} />
      </div>
    )
  }

  return (
    <div className={CARD + ' overflow-hidden'}>
      <Modal open={addOpen} onClose={closeAdd} title="Add job department"
        subtitle="Added at the bottom of the list. Drag the grip to change its position in pickers.">
        <form onSubmit={addRow} className="space-y-4">
          {errorBox()}
          {formFields(newName, setNewName, true)}
          <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
            <button type="button" onClick={closeAdd} className={BTN_GHOST}>Cancel</button>
            <button type="submit" disabled={saving || !newName.trim()} className={BTN_PRIMARY}>
              <Icon name="plus" size={15} />{saving ? 'Adding...' : 'Add department'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal open={!!editingRow} onClose={closeEdit} title="Edit job department">
        {editingRow && (
          <form onSubmit={function (e) { e.preventDefault(); saveEdit(editingRow) }} className="space-y-4">
            {errorBox()}
            {formFields(editName, setEditName, true)}
            <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
              <button type="button" onClick={closeEdit} className={BTN_GHOST}>Cancel</button>
              <button type="submit" disabled={saving || !editName.trim()} className={BTN_PRIMARY}>
                {saving ? 'Saving...' : 'Save changes'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      <div className="px-5 pt-5 pb-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-display text-[21px] leading-tight font-extrabold tracking-[-0.01em] text-slate-900">Job Departments</h2>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{rows.length}</span>
            </div>
            <p className="mt-1 text-[13px] font-medium text-slate-500">
              Tagged on employees and used in pickers · <span className="text-slate-700 font-semibold">{activeTotal} active</span>
            </p>
          </div>
          <button onClick={function () { setError(''); setAddOpen(true) }} className={BTN_PRIMARY}>
            <Icon name="plus" size={15} />Add department
          </button>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input type="text" value={search} onChange={function (e) { setSearch(e.target.value) }}
              placeholder="Search job departments..." className={INPUT + ' w-full pl-9'} />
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
        {!addOpen && !editingRow && errorBox()}
      </div>

      {rows.length === 0 ? (
        <div className="px-6 pb-14 pt-6 text-center">
          <span className="mx-auto mb-3 w-11 h-11 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center"><Icon name="users" size={20} /></span>
          <p className="font-display text-[15px] font-bold text-slate-800">No job departments yet</p>
          <p className="mt-1 text-[13px] text-slate-500">Add the first one using the button above.</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[480px] text-left">
            <thead>
              <tr className="bg-slate-50 border-y border-slate-200">
                <th className={TH + ' w-20 !px-3'}>#</th>
                <th className={TH}>Department</th>
                <th className={TH + ' w-36'}>Status</th>
                <th className={TH + ' w-24'}></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map(function (row) {
                var idx = rows.indexOf(row)
                var edge = dr.dropEdge(idx)
                return (
                  <tr key={row.id} {...dr.rowProps(idx)}
                    className={'transition-colors ' + (edge === 'top' ? '[&>td]:shadow-[inset_0_2px_0_#6366f1] ' : edge === 'bottom' ? '[&>td]:shadow-[inset_0_-2px_0_#6366f1] ' : '') + (dr.isDragged(idx) ? 'bg-indigo-50/70 opacity-60' : row.is_active ? 'hover:bg-slate-50/70' : 'bg-slate-50/40 hover:bg-slate-50')}>
                    <td className={TD + ' !px-3'}>
                      <div className="flex items-center gap-0.5">
                        <DragHandle {...dr.handleProps(idx, !canDrag)} label={'Drag to reorder ' + row.name}
                          title={canDrag ? 'Drag to reorder' : 'Clear search and filters to reorder'} />
                        <span className="w-5 text-center text-[12px] font-bold text-slate-400 tabular-nums">{idx + 1}</span>
                      </div>
                    </td>
                    <td className={TD}>
                      <div className="flex items-center min-h-10 gap-3 min-w-0">
                        <span className={'w-8 h-8 shrink-0 rounded-lg flex items-center justify-center ' + (row.is_active ? 'bg-indigo-50 text-indigo-600' : 'bg-slate-100 text-slate-400')}>
                          <Icon name="users" size={15} />
                        </span>
                        <span className={'text-[14px] font-bold truncate ' + (row.is_active ? 'text-slate-900' : 'text-slate-400')}>{row.name}</span>
                      </div>
                    </td>
                    <td className={TD}>
                      <button type="button" role="switch" aria-checked={!!row.is_active} disabled={saving}
                        onClick={function () { toggleActive(row) }}
                        title={row.is_active ? 'Click to make inactive' : 'Click to make active'}
                        className="flex items-center gap-2 h-8 disabled:opacity-60">
                        <span className={'relative inline-flex w-9 h-5 shrink-0 rounded-full transition-colors ' + (row.is_active ? 'bg-emerald-500' : 'bg-slate-300')}>
                          <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ' + (row.is_active ? 'translate-x-4' : '')} />
                        </span>
                        <span className={'text-[12.5px] leading-none font-semibold ' + (row.is_active ? 'text-emerald-700' : 'text-slate-400')}>{row.is_active ? 'Active' : 'Inactive'}</span>
                      </button>
                    </td>
                    <td className={TD + ' text-right whitespace-nowrap'}>
                      <div className="flex items-center min-h-10 gap-0.5 justify-end">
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
              No job departments match{q ? ' "' + search.trim() + '"' : ''}{status !== 'all' ? ' (' + (status === 'on' ? 'active' : 'inactive') + ')' : ''}.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

export default JobDepartments
