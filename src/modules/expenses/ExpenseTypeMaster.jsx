import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import VoiceInput from '../../components/ui/VoiceInput'
import DescriptionNote from '../../components/ui/DescriptionNote'
import { appConfirm } from '../../components/ui/AppDialog'
import Modal from '../../components/ui/Modal'
import Icon from '../../components/ui/Icon'
import { useDragReorder, moveItem, DragHandle, DropLine } from '../../components/ui/DragReorder'

var FIELD_TYPES = [
  { value: 'text', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'select', label: 'Dropdown' },
  { value: 'date', label: 'Date' },
  { value: 'textarea', label: 'Text Area' },
  { value: 'lookup', label: 'System Lookup' },
]

var LOOKUP_SOURCES = [
  { value: 'vendors', label: 'Vendors' },
  { value: 'job_departments', label: 'Employees by Department' },
  { value: 'venues', label: 'Venues' },
]

// ═══════════════════════════════════════════════
// FIELD EDITOR — edit extra_fields for a sub-type
// ═══════════════════════════════════════════════
function FieldEditor({ subType, typeName, onBack, onSaved }) {
  var [fields, setFields] = useState(subType.extra_fields || [])
  var [saving, setSaving] = useState(false)
  var [editIdx, setEditIdx] = useState(null)
  var [form, setForm] = useState(null)
  var [departments, setDepartments] = useState([])

  useEffect(function () {
    supabase.from('job_departments').select('id, name').order('name')
      .then(function (r) {
        if (r.error) { console.error('job_departments load failed:', r.error); return }
        setDepartments(r.data || [])
      })
  }, [])

  function makeField() {
    return { key: '', label: '', type: 'text', required: false, options: [], source: '', allowed_dept_ids: [] }
  }

  function openAdd() {
    setForm(makeField())
    setEditIdx(-1)
  }

  function openEdit(idx) {
    var f = fields[idx]
    setForm(Object.assign({}, f, { options: f.options || [], source: f.source || '', allowed_dept_ids: f.allowed_dept_ids || [] }))
    setEditIdx(idx)
  }

  function cancelEdit() {
    setForm(null)
    setEditIdx(null)
  }

  function updateForm(key, val) {
    setForm(Object.assign({}, form, (function () { var o = {}; o[key] = val; return o })()))
  }

  function saveField() {
    if (!form.label.trim()) return
    var key = form.key || form.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_')
    var field = {
      key: key,
      label: form.label.trim(),
      type: form.type,
      required: form.required,
    }
    if (form.type === 'select') {
      field.options = (form.options || []).filter(function (o) { return o.trim() })
    }
    if (form.type === 'lookup') {
      field.source = form.source
      if (form.source === 'job_departments') {
        field.allowed_dept_ids = form.allowed_dept_ids || []
      }
    }

    var updated
    if (editIdx === -1) {
      updated = fields.concat([field])
    } else {
      updated = fields.map(function (f, i) { return i === editIdx ? field : f })
    }
    setFields(updated)
    cancelEdit()
  }

  async function removeField(idx) {
    if (!(await appConfirm('Remove this field?'))) return
    setFields(fields.filter(function (_, i) { return i !== idx }))
  }

  // Drag-to-reorder by the grip handle on each row.
  var dr = useDragReorder(function (from, to) { setFields(moveItem(fields, from, to)) })

  async function saveAll() {
    if (saving) return
    setSaving(true)
    var { error } = await supabase.from('expense_sub_types')
      .update({ extra_fields: fields })
      .eq('id', subType.id)
    if (error) { alert('Save failed: ' + error.message); setSaving(false); return }
    setSaving(false)
    if (onSaved) onSaved()
  }

  // Field edits only live here until "Save all" — make that obvious.
  var dirty = JSON.stringify(fields) !== JSON.stringify(subType.extra_fields || [])
  var INPUT = 'w-full h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[16px] sm:text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500'
  var LABEL = 'block mb-1.5 text-[12px] font-bold text-slate-700'
  var ICON_BTN = 'inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 transition-colors disabled:opacity-30 disabled:pointer-events-none'
  var TYPE_ICON = { text: 'typography', number: 'percent', select: 'list', date: 'calendar', textarea: 'fileText', lookup: 'link' }
  function typeLabel(v) { var t = FIELD_TYPES.find(function (x) { return x.value === v }); return t ? t.label : v }

  return (
    <div className="bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <Modal open={!!form} onClose={cancelEdit} title={editIdx === -1 ? 'Add field' : 'Edit field'} subtitle={typeName + ' › ' + subType.name}>
        {form && (
          <form onSubmit={function (e) { e.preventDefault(); if (form.label.trim() && !(form.type === 'lookup' && !form.source)) saveField() }} className="space-y-4">
            <div>
              <label className={LABEL}>Label <span className="text-rose-500">*</span></label>
              <input type="text" value={form.label} autoFocus
                onChange={function (e) { updateForm('label', e.target.value) }}
                placeholder="e.g. Vendor Name, Distance (km)" className={INPUT + ' font-semibold'} />
            </div>

            <div>
              <label className={LABEL}>Type</label>
              <div className="grid grid-cols-3 gap-1.5">
                {FIELD_TYPES.map(function (t) {
                  var on = form.type === t.value
                  return (
                    <button key={t.value} type="button" onClick={function () { updateForm('type', t.value) }} aria-pressed={on}
                      className={'h-10 px-2 rounded-lg border text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors ' +
                        (on ? 'border-indigo-500 bg-indigo-50 text-indigo-700 ring-2 ring-indigo-500/15' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50')}>
                      <Icon name={TYPE_ICON[t.value] || 'typography'} size={14} />{t.label}
                    </button>
                  )
                })}
              </div>
            </div>

            {form.type === 'lookup' && (
              <div>
                <label className={LABEL}>Pick from <span className="text-rose-500">*</span></label>
                <SmartSelect value={form.source} onChange={function (e) { updateForm('source', e.target.value) }} className={INPUT}>
                  <option value="">Select source...</option>
                  {LOOKUP_SOURCES.map(function (s) { return <option key={s.value} value={s.value}>{s.label}</option> })}
                </SmartSelect>
              </div>
            )}

            {form.type === 'lookup' && form.source === 'job_departments' && (
              <div className="rounded-xl border border-slate-200 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-bold text-slate-800">Only employees from</span>
                  <span className="text-[12px] font-semibold text-slate-500 tabular-nums">{(form.allowed_dept_ids || []).length ? (form.allowed_dept_ids || []).length + ' of ' + departments.length : 'All departments'}</span>
                </div>
                <p className="mt-0.5 mb-2 text-[12px] text-slate-500">Leave all unticked to show every employee.</p>
                <div className="max-h-48 overflow-y-auto grid grid-cols-2 gap-1">
                  {departments.map(function (d) {
                    var checked = (form.allowed_dept_ids || []).indexOf(d.id) !== -1
                    return (
                      <label key={d.id} className={'flex items-center gap-2 px-2 py-1.5 rounded-md text-[13px] cursor-pointer ' + (checked ? 'bg-indigo-50 text-indigo-800 font-semibold' : 'text-slate-700 hover:bg-slate-50')}>
                        <input type="checkbox" checked={checked}
                          onChange={function () {
                            var current = (form.allowed_dept_ids || []).slice()
                            var i = current.indexOf(d.id)
                            if (i !== -1) current.splice(i, 1)
                            else current.push(d.id)
                            updateForm('allowed_dept_ids', current)
                          }}
                          className="w-4 h-4 rounded accent-indigo-600" />
                        <span className="truncate">{d.name}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            )}

            {form.type === 'select' && (
              <div>
                <label className={LABEL}>Options <span className="font-medium text-slate-400">(one per line)</span></label>
                <textarea
                  value={(form.options || []).join('\n')}
                  onChange={function (e) { updateForm('options', e.target.value.split('\n')) }}
                  rows={4}
                  placeholder={"Option 1\nOption 2\nOption 3"}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300/80 bg-white text-[16px] sm:text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs resize-none focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500" />
              </div>
            )}

            <button type="button" role="switch" aria-checked={!!form.required} onClick={function () { updateForm('required', !form.required) }}
              className="w-full flex items-center justify-between gap-3 rounded-xl border border-slate-200 px-3.5 py-3 text-left hover:bg-slate-50 transition-colors">
              <span>
                <span className="block text-[13.5px] font-bold text-slate-800">Required</span>
                <span className="block text-[12px] text-slate-500">The expense can't be submitted without this field.</span>
              </span>
              <span className={'relative inline-flex w-9 h-5 shrink-0 rounded-full transition-colors ' + (form.required ? 'bg-indigo-600' : 'bg-slate-300')}>
                <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ' + (form.required ? 'translate-x-4' : '')} />
              </span>
            </button>

            <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
              <button type="button" onClick={cancelEdit}
                className="inline-flex items-center justify-center h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[13px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50">Cancel</button>
              <button type="submit" disabled={!form.label.trim() || (form.type === 'lookup' && !form.source)}
                className="inline-flex items-center justify-center h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed">
                {editIdx === -1 ? 'Add field' : 'Done'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      <div className="px-5 pt-5 pb-4">
        <button onClick={onBack} className="mb-1 inline-flex items-center gap-1 text-[13px] font-semibold text-indigo-600 hover:text-indigo-800">
          <Icon name="arrowLeft" size={14} />Back
        </button>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium text-slate-500 truncate">{typeName} <span className="text-slate-300">›</span> <span className="font-semibold text-slate-700">{subType.name}</span></p>
            <div className="mt-0.5 flex items-center gap-2">
              <h2 className="font-display text-[21px] leading-tight font-extrabold tracking-[-0.01em] text-slate-900">Custom Fields</h2>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{fields.length}</span>
            </div>
            <p className="mt-1 text-[13px] font-medium text-slate-500">Extra questions asked when someone adds this expense</p>
          </div>
          <button onClick={openAdd}
            className="inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 text-[14px] font-semibold hover:bg-indigo-100 transition-colors">
            <Icon name="plus" size={15} />Add field
          </button>
        </div>
      </div>

      {fields.length === 0 ? (
        <div className="px-6 pb-12 pt-4 text-center border-t border-slate-100">
          <span className="mx-auto mt-6 mb-3 w-11 h-11 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center"><Icon name="list" size={20} /></span>
          <p className="font-display text-[15px] font-bold text-slate-800">No custom fields yet</p>
          <p className="mt-1 text-[13px] text-slate-500">Only the standard expense details will be asked.</p>
        </div>
      ) : (
        <div className="border-t border-slate-200 divide-y divide-slate-100">
          {fields.map(function (f, idx) {
            var src = f.type === 'lookup' && f.source ? (LOOKUP_SOURCES.find(function (s) { return s.value === f.source }) || {}).label || f.source : ''
            return (
              <div key={f.key + '_' + idx} {...dr.rowProps(idx)}
                className={'relative flex items-center gap-3 pl-2 pr-5 py-3 transition-colors ' +
                  (dr.isDragged(idx) ? 'bg-indigo-50/70 opacity-60' : 'hover:bg-slate-50/70')}>
                <DropLine edge={dr.dropEdge(idx)} />
                <DragHandle {...dr.handleProps(idx)} label={'Drag to reorder ' + f.label} />
                <span className="w-5 text-center text-[12px] font-bold text-slate-400 tabular-nums">{idx + 1}</span>
                <span className="w-9 h-9 shrink-0 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">
                  <Icon name={TYPE_ICON[f.type] || 'typography'} size={16} />
                </span>
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[14px] font-bold text-slate-900">{f.label}</span>
                    {f.required && <span className="px-1.5 py-0.5 rounded-md bg-rose-50 text-rose-600 text-[11px] font-bold">Required</span>}
                  </div>
                  <div className="text-[12.5px] font-medium text-slate-500 truncate">
                    {typeLabel(f.type)}
                    {src && <> · from <span className="font-semibold text-sky-700">{src}</span></>}
                    {f.type === 'select' && f.options && f.options.length > 0 && <> · {f.options.join(', ')}</>}
                  </div>
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button type="button" onClick={function () { openEdit(idx) }} title="Edit" aria-label="Edit"
                    className={ICON_BTN + ' hover:bg-slate-100 hover:text-slate-700'}><Icon name="edit" size={15} /></button>
                  <button type="button" onClick={function () { removeField(idx) }} title="Remove" aria-label="Remove"
                    className={ICON_BTN + ' hover:bg-rose-50 hover:text-rose-600'}><Icon name="trash" size={15} /></button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <div className="px-5 py-3 bg-slate-50/70 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <span className={'inline-flex items-center gap-1.5 text-[12.5px] font-semibold ' + (dirty ? 'text-amber-700' : 'text-slate-400')}>
          <span className={'w-1.5 h-1.5 rounded-full ' + (dirty ? 'bg-amber-500' : 'bg-slate-300')} />
          {dirty ? 'Unsaved changes' : 'All changes saved'}
        </span>
        <button onClick={saveAll} disabled={saving || !dirty}
          className="inline-flex items-center justify-center gap-1.5 h-10 px-5 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
          <Icon name="check" size={15} />{saving ? 'Saving...' : 'Save fields'}
        </button>
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════
// SUB-TYPE LIST — for a given expense type
// ═══════════════════════════════════════════════
function SubTypeList({ expenseType, onBack }) {
  var [subTypes, setSubTypes] = useState([])
  var [loading, setLoading] = useState(true)
  var [editId, setEditId] = useState(null)
  var [form, setForm] = useState({ name: '', description: '' })
  var [saving, setSaving] = useState(false)
  var [fieldView, setFieldView] = useState(null)

  var [expenseCounts, setExpenseCounts] = useState({})
  var [stSearch, setStSearch] = useState('')

  // Drag-to-reorder; the new order is saved straight away (sort_order 0, 1, 2…).
  var stDr = useDragReorder(async function (from, to) {
    var next = moveItem(subTypes, from, to)
    setSubTypes(next)
    var results = await Promise.all(next.map(function (st, i) {
      return st.sort_order === i ? null : supabase.from('expense_sub_types').update({ sort_order: i }).eq('id', st.id)
    }))
    var failed = results.find(function (r) { return r && r.error })
    if (failed) alert('Reorder failed: ' + failed.error.message)
    load()
  })

  useEffect(function () { load() }, [])

  async function load() {
    var { data } = await supabase.from('expense_sub_types')
      .select('*')
      .eq('expense_type_id', expenseType.id)
      .order('sort_order')
      .order('name')
    var list = data || []
    setSubTypes(list)
    setLoading(false)
    // Compute live-expense count per sub-type (excludes soft-deleted parents)
    if (list.length > 0) {
      var ids = list.map(function (r) { return r.id })
      try {
        var { data: allocs } = await supabase.from('expense_allocations')
          .select('expense_sub_type_id, expenses!inner(id,deleted_at)')
          .in('expense_sub_type_id', ids)
          .is('expenses.deleted_at', null)
        var perType = {}
        ;(allocs || []).forEach(function (row) {
          var k = row.expense_sub_type_id
          if (!perType[k]) perType[k] = new Set()
          perType[k].add(row.expenses.id)
        })
        var counts = {}
        Object.keys(perType).forEach(function (k) { counts[k] = perType[k].size })
        setExpenseCounts(counts)
      } catch (_) { setExpenseCounts({}) }
    } else {
      setExpenseCounts({})
    }
  }

  function openAdd() {
    setForm({ name: '', description: '' })
    setEditId('new')
  }

  function openEdit(st) {
    setForm({ name: st.name, description: st.description || '' })
    setEditId(st.id)
  }

  function cancelEdit() {
    setForm({ name: '', description: '' })
    setEditId(null)
  }

  async function saveSubType() {
    if (!form.name.trim() || saving) return
    setSaving(true)
    if (editId === 'new') {
      var { error } = await supabase.from('expense_sub_types').insert({
        expense_type_id: expenseType.id,
        name: form.name.trim(),
        description: form.description.trim() || null,
        sort_order: subTypes.length,
      })
      if (error) { alert('Add failed: ' + error.message); setSaving(false); return }
    } else {
      var { error: uErr } = await supabase.from('expense_sub_types').update({
        name: form.name.trim(),
        description: form.description.trim() || null,
      }).eq('id', editId)
      if (uErr) { alert('Update failed: ' + uErr.message); setSaving(false); return }
    }
    setSaving(false)
    cancelEdit()
    load()
  }

  async function deleteSubType(st) {
    var count = expenseCounts[st.id] || 0
    if (count > 0) {
      var hide = await appConfirm('Cannot delete "' + st.name + '" — ' + count + ' expense' + (count !== 1 ? 's' : '') + ' still use' + (count === 1 ? 's' : '') + ' it.\n\nHide it instead? (removed from new-expense dropdown, history preserved)', { confirmLabel: 'Hide it', danger: false })
      if (hide && st.active) {
        var { error: hErr } = await supabase.from('expense_sub_types').update({ active: false }).eq('id', st.id)
        if (hErr) { alert('Hide failed: ' + hErr.message); return }
        load()
      }
      return
    }
    if (!(await appConfirm('Delete "' + st.name + '"? This cannot be undone.'))) return
    var { error } = await supabase.from('expense_sub_types').delete().eq('id', st.id)
    if (error) { alert('Delete failed: ' + error.message); return }
    load()
  }

  async function toggleActive(st) {
    await supabase.from('expense_sub_types').update({ active: !st.active }).eq('id', st.id)
    load()
  }

  if (fieldView) {
    return (
      <FieldEditor
        subType={fieldView}
        typeName={expenseType.name}
        onBack={function () { setFieldView(null); load() }}
        onSaved={function () { setFieldView(null); load() }}
      />
    )
  }

  if (loading) return <p className="text-center py-8 text-slate-400 text-sm">Loading...</p>

  var sq = stSearch.trim().toLowerCase()
  var shown = subTypes.filter(function (st) { return !sq || ((st.name || '') + ' ' + (st.description || '')).toLowerCase().indexOf(sq) !== -1 })
  var activeCount = subTypes.filter(function (st) { return st.active }).length
  var totalExpenses = subTypes.reduce(function (n, st) { return n + (expenseCounts[st.id] || 0) }, 0)
  var ICON_BTN = 'inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 transition-colors'

  return (
    <div className="bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-5 pt-5 pb-4 space-y-4">
        <div>
          <button onClick={onBack} className="mb-1 inline-flex items-center gap-1 text-[13px] font-semibold text-indigo-600 hover:text-indigo-800">
            <Icon name="arrowLeft" size={14} />Expense types
          </button>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="font-display text-[21px] leading-tight font-extrabold tracking-[-0.01em] text-slate-900">{expenseType.name}</h2>
                <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{subTypes.length}</span>
              </div>
              <p className="mt-1 text-[13px] font-medium text-slate-500">
                Sub-types · <span className="text-slate-700 font-semibold">{activeCount} active</span> · <span className="text-slate-700 font-semibold">{totalExpenses} expenses</span>
              </p>
            </div>
            <button onClick={openAdd}
              className="inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 transition-colors">
              <Icon name="plus" size={15} />Add sub-type
            </button>
          </div>
        </div>
        {subTypes.length > 5 && (
          <div className="relative">
            <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input type="text" value={stSearch} onChange={function (e) { setStSearch(e.target.value) }}
              placeholder="Search sub-types..."
              className="w-full h-10 pl-9 pr-3 rounded-lg border border-slate-300/80 bg-white text-[16px] sm:text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500" />
          </div>
        )}
      </div>

      {subTypes.length === 0 ? (
        <div className="px-6 pb-14 pt-6 text-center border-t border-slate-100">
          <span className="mx-auto mt-4 mb-3 w-11 h-11 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center"><Icon name="list" size={20} /></span>
          <p className="font-display text-[15px] font-bold text-slate-800">No sub-types yet</p>
          <p className="mt-1 text-[13px] text-slate-500">Add the first one using the button above.</p>
        </div>
      ) : (
        <div className="border-t border-slate-200 divide-y divide-slate-100">
          {shown.map(function (st) {
            var idx = subTypes.indexOf(st)
            var fieldCount = (st.extra_fields || []).length
            var expCount = expenseCounts[st.id] || 0
            var on = !!st.active
            return (
              <div key={st.id} {...stDr.rowProps(idx)}
                className={'relative flex items-center gap-2 pl-2 pr-4 py-2.5 transition-colors ' + (stDr.isDragged(idx) ? 'bg-indigo-50/70 opacity-60' : on ? 'hover:bg-slate-50/70' : 'bg-slate-50/50 hover:bg-slate-50')}>
                <DropLine edge={stDr.dropEdge(idx)} />
                <DragHandle {...stDr.handleProps(idx, !!sq)} label={'Drag to reorder ' + st.name} title={sq ? 'Clear search to reorder' : 'Drag to reorder'} />
                <div role="button" tabIndex={0} onClick={function () { setFieldView(st) }} onKeyDown={function (e) { if (e.key === 'Enter') setFieldView(st) }}
                  className="flex-1 min-w-0 flex items-center gap-3 cursor-pointer">
                  <span className={'w-9 h-9 shrink-0 rounded-lg flex items-center justify-center ' + (on ? 'bg-indigo-50 text-indigo-600' : 'bg-slate-100 text-slate-400')}>
                    <Icon name="receipt" size={16} />
                  </span>
                  <div className="min-w-0">
                    <div className={'text-[14px] font-bold truncate ' + (on ? 'text-slate-900' : 'text-slate-400')}>{st.name}</div>
                    <div className="text-[12.5px] font-medium text-slate-500">
                      {fieldCount > 0 ? fieldCount + ' field' + (fieldCount !== 1 ? 's' : '') : 'No custom fields'}
                      {' · '}
                      {expCount > 0 ? <span className="text-emerald-700 font-semibold">{expCount} expense{expCount !== 1 ? 's' : ''}</span> : 'not used yet'}
                    </div>
                    <DescriptionNote text={st.description} />
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button type="button" onClick={function () { setFieldView(st) }}
                    className="hidden sm:inline-flex items-center gap-1 h-8 px-2.5 rounded-lg text-[12.5px] font-semibold text-indigo-600 hover:bg-indigo-50 transition-colors">
                    <Icon name="settings" size={14} />Fields
                  </button>
                  <button type="button" role="switch" aria-checked={on} onClick={function () { toggleActive(st) }}
                    title={on ? 'On — shows in new expenses. Click to turn off' : 'Off — hidden from new expenses. Click to turn on'}
                    className="flex items-center gap-2 h-8 px-1.5">
                    <span className={'relative inline-flex w-9 h-5 shrink-0 rounded-full transition-colors ' + (on ? 'bg-emerald-500' : 'bg-slate-300')}>
                      <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ' + (on ? 'translate-x-4' : '')} />
                    </span>
                    <span className={'hidden sm:inline w-6 text-[12.5px] font-semibold ' + (on ? 'text-emerald-700' : 'text-slate-400')}>{on ? 'On' : 'Off'}</span>
                  </button>
                  <button type="button" onClick={function () { openEdit(st) }} title="Rename / description" aria-label={'Edit ' + st.name}
                    className={ICON_BTN + ' hover:bg-slate-100 hover:text-slate-700'}><Icon name="edit" size={15} /></button>
                  <button type="button" onClick={function () { deleteSubType(st) }} title="Delete" aria-label={'Delete ' + st.name}
                    className={ICON_BTN + ' hover:bg-rose-50 hover:text-rose-600'}><Icon name="trash" size={15} /></button>
                </div>
              </div>
            )
          })}
          {shown.length === 0 && (
            <p className="px-5 py-8 text-center text-[13px] font-medium text-slate-500">No sub-types match "{stSearch.trim()}".</p>
          )}
        </div>
      )}

      {/* Add/Edit form. It used to render below the whole list, so on a long
          list the pencil looked like it did nothing — a popup is always in view. */}
      <Modal open={!!editId} onClose={cancelEdit}
        title={editId === 'new' ? 'Add sub-type' : 'Edit sub-type'}
        subtitle={expenseType.name}>
        <form onSubmit={function (e) { e.preventDefault(); saveSubType() }} className="space-y-4">
          <div>
            <label className="block mb-1.5 text-[12px] font-bold text-slate-700">Name <span className="text-rose-500">*</span></label>
            <input type="text" value={form.name} autoFocus
              onChange={function (e) { setForm(Object.assign({}, form, { name: e.target.value })) }}
              placeholder="e.g. Fuel, Electricity, Cab"
              className="w-full h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[16px] sm:text-[14px] font-semibold text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500" />
          </div>
          <div>
            <label className="block mb-1.5 text-[12px] font-bold text-slate-700">Description <span className="font-medium text-slate-400">(optional)</span></label>
            <VoiceInput type="text" value={form.description}
              onChange={function (e) { setForm(Object.assign({}, form, { description: e.target.value })) }}
              placeholder="What is this sub-type used for?"
              className="w-full h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[16px] sm:text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500" />
          </div>
          <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
            <button type="button" onClick={cancelEdit}
              className="inline-flex items-center justify-center h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[13px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50">Cancel</button>
            <button type="submit" disabled={!form.name.trim() || saving}
              className="inline-flex items-center justify-center h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed">
              {saving ? 'Saving...' : (editId === 'new' ? 'Add sub-type' : 'Save changes')}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}

// ═══════════════════════════════════════════════
// MAIN — expense types list
// ═══════════════════════════════════════════════
function ExpenseTypeMaster({ onBack }) {
  var [types, setTypes] = useState([])
  var [loading, setLoading] = useState(true)
  var [editId, setEditId] = useState(null)
  var [form, setForm] = useState({ name: '', description: '', icon: '', department_id: '', sub_department_id: '' })
  var [saving, setSaving] = useState(false)
  var [subView, setSubView] = useState(null)
  var [departments, setDepartments] = useState([])
  var [subDepartments, setSubDepartments] = useState([])
  var [search, setSearch] = useState('')
  var [deptFilter, setDeptFilter] = useState('')
  // Accordion: only one department group open at a time. undefined = not
  // touched yet (first group opens), null = user closed them all.
  var [openGroup, setOpenGroup] = useState(undefined)

  useEffect(function () {
    load()
    supabase.from('departments').select('id, name').eq('active', true).order('name').then(function (r) { setDepartments(r.data || []) })
    supabase.from('sub_departments').select('id, name, department_id').eq('active', true).order('name').then(function (r) { setSubDepartments(r.data || []) })
  }, [])

  async function load() {
    var { data } = await supabase.from('expense_types')
      .select('*, expense_sub_types(id)')
      .eq('active', true)
      .order('sort_order')
      .order('name')
    setTypes(data || [])
    setLoading(false)
  }

  function openAdd() {
    setForm({ name: '', description: '', icon: '', department_id: '', sub_department_id: '' })
    setEditId('new')
  }

  function openEdit(t) {
    setForm({ name: t.name, description: t.description || '', icon: t.icon || '', department_id: t.department_id ? String(t.department_id) : '', sub_department_id: t.sub_department_id ? String(t.sub_department_id) : '' })
    setEditId(t.id)
  }

  function cancelEdit() {
    setForm({ name: '', description: '', icon: '', department_id: '', sub_department_id: '' })
    setEditId(null)
  }

  async function saveType() {
    if (!form.name.trim() || saving) return
    setSaving(true)
    var payload = {
      name: form.name.trim(),
      description: form.description.trim() || null,
      icon: form.icon.trim() || null,
      department_id: form.department_id ? Number(form.department_id) : null,
      sub_department_id: form.sub_department_id ? Number(form.sub_department_id) : null,
    }
    if (editId === 'new') {
      payload.sort_order = types.length
      payload.active = true
      var { error } = await supabase.from('expense_types').insert(payload)
      if (error) { alert('Add failed: ' + error.message); setSaving(false); return }
    } else {
      var { error: uErr } = await supabase.from('expense_types').update(payload).eq('id', editId)
      if (uErr) { alert('Update failed: ' + uErr.message); setSaving(false); return }
    }
    setSaving(false)
    cancelEdit()
    load()
  }

  async function deleteType(t) {
    var subCount = (t.expense_sub_types || []).length
    var msg = 'Delete "' + t.name + '"?'
    if (subCount > 0) msg += ' This will also delete ' + subCount + ' sub-type' + (subCount > 1 ? 's' : '') + '.'
    if (!(await appConfirm(msg))) return
    var { error } = await supabase.from('expense_types').delete().eq('id', t.id)
    if (error) { alert('Delete failed: ' + error.message); return }
    load()
  }

  async function toggleActive(t) {
    await supabase.from('expense_types').update({ active: !t.active }).eq('id', t.id)
    load()
  }

  if (subView) {
    return <SubTypeList expenseType={subView} onBack={function () { setSubView(null); load() }} />
  }

  if (loading) return <p className="text-center py-8 text-slate-400 text-sm">Loading...</p>

  var INPUT = 'h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[16px] sm:text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500 transition disabled:bg-slate-50 disabled:text-slate-400'
  var LABEL = 'block mb-1.5 text-[12px] font-bold text-slate-700'
  var BTN_PRIMARY = 'inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0'
  var BTN_GHOST = 'inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[13px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors'
  var ICON_BTN = 'inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-500 transition-colors'

  var q = search.trim().toLowerCase()
  var filtered = types.filter(function (t) {
    if (deptFilter === 'none' && t.department_id) return false
    if (deptFilter && deptFilter !== 'none' && String(t.department_id || '') !== deptFilter) return false
    if (q) {
      var hay = (t.name || '').toLowerCase() + ' ' + (t.description || '').toLowerCase()
      if (hay.indexOf(q) === -1) return false
    }
    return true
  })
  var groupMap = {}
  filtered.forEach(function (t) {
    var key = String(t.department_id || 0)
    if (!groupMap[key]) {
      var d = t.department_id ? departments.find(function (x) { return x.id === t.department_id }) : null
      groupMap[key] = { key: key, label: d ? d.name : 'Unassigned', deptId: t.department_id || 0, items: [] }
    }
    groupMap[key].items.push(t)
  })
  var groups = Object.keys(groupMap).map(function (k) { return groupMap[k] }).sort(function (a, b) {
    if (a.deptId === 0 && b.deptId !== 0) return 1
    if (b.deptId === 0 && a.deptId !== 0) return -1
    return a.label.localeCompare(b.label)
  })
  var forceOpen = !!q
  var totalSubs = types.reduce(function (s, t) { return s + (t.expense_sub_types || []).length }, 0)
  var activeGroup = openGroup === undefined ? (groups[0] && groups[0].key) : openGroup

  var formOpen = editId != null
  var formSubDepts = form.department_id ? subDepartments.filter(function (sd) { return sd.department_id === Number(form.department_id) }) : []
  var previewDept = form.department_id ? departments.find(function (d) { return String(d.id) === form.department_id }) : null
  var previewSubDept = form.sub_department_id ? subDepartments.find(function (sd) { return String(sd.id) === form.sub_department_id }) : null

  return (
    <div className="bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <Modal open={formOpen} onClose={cancelEdit} title={editId === 'new' ? 'Add expense type' : 'Edit expense type'}
        subtitle="Sub-types and their custom fields are managed inside each type.">
        <form onSubmit={function (e) { e.preventDefault(); saveType() }} className="space-y-5">
          {/* Live preview — how the row will look in the list */}
          <div className="flex items-center gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3">
            <span className="w-10 h-10 shrink-0 rounded-lg bg-white border border-indigo-100 text-indigo-600 flex items-center justify-center text-[19px]">
              {form.icon ? form.icon : <Icon name="receipt" size={17} />}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={'text-[14.5px] font-bold truncate ' + (form.name.trim() ? 'text-slate-900' : 'text-slate-400')}>{form.name.trim() || 'Expense type name'}</span>
                {previewSubDept && <span className="px-1.5 py-0.5 rounded-md bg-sky-50 text-sky-700 text-[11px] font-bold">{previewSubDept.name}</span>}
              </div>
              <div className="text-[12px] font-medium text-slate-500">{previewDept ? previewDept.name : 'All departments'}</div>
            </div>
          </div>

          <div>
            <label className={LABEL}>Name <span className="text-rose-500">*</span></label>
            <input type="text" value={form.name} autoFocus
              onChange={function (e) { setForm(Object.assign({}, form, { name: e.target.value })) }}
              placeholder="e.g. Transport, Vendor Payment, Utility" className={INPUT + ' w-full font-semibold'} />
          </div>

          <div>
            <label className={LABEL}>Description <span className="font-medium text-slate-400">(optional)</span></label>
            <VoiceInput type="text" value={form.description}
              onChange={function (e) { setForm(Object.assign({}, form, { description: e.target.value })) }}
              placeholder="What is this type used for?" className={INPUT + ' w-full'} />
          </div>

          <div className="rounded-xl border border-slate-200 p-3.5 space-y-3">
            <div>
              <div className="text-[13px] font-bold text-slate-800">Shows for</div>
              <div className="text-[12px] font-medium text-slate-500">Leave on "All" to show this type to every department.</div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={LABEL}>Department</label>
                <SmartSelect value={form.department_id}
                  onChange={function (e) { setForm(Object.assign({}, form, { department_id: e.target.value, sub_department_id: '' })) }}
                  className={INPUT + ' w-full'}>
                  <option value="">All departments</option>
                  {departments.map(function (d) { return <option key={d.id} value={String(d.id)}>{d.name}</option> })}
                </SmartSelect>
              </div>
              <div>
                <label className={LABEL}>Sub-department</label>
                <SmartSelect value={form.sub_department_id} disabled={formSubDepts.length === 0}
                  onChange={function (e) { setForm(Object.assign({}, form, { sub_department_id: e.target.value })) }}
                  className={INPUT + ' w-full'}>
                  <option value="">{form.department_id ? 'All' : 'Pick a department first'}</option>
                  {formSubDepts.map(function (sd) { return <option key={sd.id} value={String(sd.id)}>{sd.name}</option> })}
                </SmartSelect>
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
            <button type="button" onClick={cancelEdit} className={BTN_GHOST}>Cancel</button>
            <button type="submit" disabled={!form.name.trim() || saving} className={BTN_PRIMARY}>
              {editId === 'new' && <Icon name="plus" size={15} />}
              {saving ? 'Saving...' : (editId === 'new' ? 'Add type' : 'Save changes')}
            </button>
          </div>
        </form>
      </Modal>

      <div className="px-5 pt-5 pb-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            {onBack && (
              <button onClick={onBack} className="mb-1 inline-flex items-center gap-1 text-[13px] font-semibold text-indigo-600 hover:text-indigo-800">
                <Icon name="arrowLeft" size={14} />Back
              </button>
            )}
            <div className="flex items-center gap-2">
              <h2 className="font-display text-[21px] leading-tight font-extrabold tracking-[-0.01em] text-slate-900">Expense Types</h2>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{types.length}</span>
            </div>
            <p className="mt-1 text-[13px] font-medium text-slate-500">
              Manage types, sub-types and custom fields · <span className="text-slate-700 font-semibold">{totalSubs} sub-types</span>
            </p>
          </div>
          <button onClick={openAdd} className={BTN_PRIMARY}>
            <Icon name="plus" size={15} />Add type
          </button>
        </div>

        {types.length > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input type="text" value={search} onChange={function (e) { setSearch(e.target.value) }}
                placeholder="Search types..." className={INPUT + ' w-full pl-9'} />
            </div>
            <SmartSelect value={deptFilter} onChange={function (e) { setDeptFilter(e.target.value) }} className={INPUT + ' sm:w-52'} aria-label="Filter by department">
              <option value="">All departments</option>
              <option value="none">Unassigned</option>
              {departments.map(function (d) { return <option key={d.id} value={String(d.id)}>{d.name}</option> })}
            </SmartSelect>
            {(search || deptFilter) && (
              <button type="button" onClick={function () { setSearch(''); setDeptFilter('') }} className={BTN_GHOST}>Reset</button>
            )}
          </div>
        )}
      </div>

      {types.length === 0 ? (
        <div className="px-6 pb-14 pt-6 text-center">
          <span className="mx-auto mb-3 w-11 h-11 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center"><Icon name="receipt" size={20} /></span>
          <p className="font-display text-[15px] font-bold text-slate-800">No expense types yet</p>
          <p className="mt-1 text-[13px] text-slate-500">Add the first one using the button above.</p>
        </div>
      ) : filtered.length === 0 ? (
        <p className="px-5 pb-10 pt-4 text-center text-[13px] font-medium text-slate-500">No types match the filters.</p>
      ) : (
        <div className="border-t border-slate-200">
          {groups.map(function (g) {
            var open = forceOpen || g.key === activeGroup
            var gSubs = g.items.reduce(function (s, t) { return s + (t.expense_sub_types || []).length }, 0)
            return (
              <div key={g.key} className="border-b border-slate-200 last:border-b-0">
                <button type="button" onClick={function () { setOpenGroup(open ? null : g.key) }} aria-expanded={open}
                  className="w-full flex items-center gap-2.5 px-5 py-2.5 bg-slate-50 hover:bg-slate-100/80 transition-colors text-left">
                  <Icon name="chevronRight" size={15} className={'text-slate-400 transition-transform ' + (open ? 'rotate-90' : '')} />
                  <span className="text-[12px] font-bold text-slate-700 uppercase tracking-[0.08em]">{g.label}</span>
                  <span className="px-1.5 py-0.5 rounded-md bg-white border border-slate-200 text-[11px] font-bold text-slate-600 tabular-nums">{g.items.length}</span>
                  <span className="ml-auto text-[12px] font-medium text-slate-400 tabular-nums">{gSubs} sub-types</span>
                </button>
                {open && (
                  <div className="divide-y divide-slate-100">
                    {g.items.map(function (t) {
                      var subCount = (t.expense_sub_types || []).length
                      var sd = t.sub_department_id ? subDepartments.find(function (x) { return x.id === t.sub_department_id }) : null
                      return (
                        <div key={t.id} className="group flex items-center gap-3 px-5 py-3 hover:bg-slate-50/70 transition-colors">
                          <div role="button" tabIndex={0} onClick={function () { setSubView(t) }} onKeyDown={function (e) { if (e.key === 'Enter') setSubView(t) }} className="flex-1 min-w-0 flex items-center gap-3 text-left cursor-pointer">
                            <span className="w-9 h-9 shrink-0 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center text-[17px]">
                              {t.icon ? t.icon : <Icon name="receipt" size={16} />}
                            </span>
                            <span className="min-w-0">
                              <span className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[14px] font-bold text-slate-900">{t.name}</span>
                                {sd && <span className="px-1.5 py-0.5 rounded-md bg-sky-50 text-sky-700 text-[11px] font-bold">{sd.name}</span>}
                              </span>
                              <span className="block text-[12.5px] font-medium text-slate-500">
                                {subCount} sub-type{subCount !== 1 ? 's' : ''}
                              </span>
                              <DescriptionNote text={t.description} />
                            </span>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button type="button" onClick={function () { setSubView(t) }}
                              className="hidden sm:inline-flex items-center gap-1 h-8 px-2.5 rounded-lg text-[12.5px] font-semibold text-indigo-600 hover:bg-indigo-50 transition-colors">
                              Sub-types<Icon name="chevronRight" size={14} />
                            </button>
                            <button type="button" onClick={function () { openEdit(t) }} title="Edit" aria-label="Edit"
                              className={ICON_BTN + ' hover:bg-slate-100 hover:text-slate-700'}>
                              <Icon name="edit" size={15} />
                            </button>
                            <button type="button" onClick={function () { deleteType(t) }} title="Delete" aria-label="Delete"
                              className={ICON_BTN + ' hover:bg-rose-50 hover:text-rose-600'}>
                              <Icon name="trash" size={15} />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default ExpenseTypeMaster
