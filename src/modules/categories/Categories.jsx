import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import Modal from '../../components/ui/Modal'
import { logActivity } from '../../lib/logger'
import { useRealtime } from '../../lib/useRealtime'
import { dupExists } from '../../lib/format'
import { appConfirm } from '../../components/ui/AppDialog'
import Icon from '../../components/ui/Icon'
import { useDragReorder, moveItem, DragHandle, DropLine } from '../../components/ui/DragReorder'
import { hasPerm } from '../../lib/permissions'

// Shared looks for the page's inputs, buttons and tables.
var INPUT = 'h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[14px] text-slate-900 placeholder:text-slate-400 placeholder:normal-case placeholder:font-sans shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500 transition'
var INPUT_SM = 'h-9 px-3 rounded-lg border border-slate-300/80 bg-white text-[13px] text-slate-900 placeholder:text-slate-400 placeholder:normal-case placeholder:font-sans shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500 transition'
var BTN_PRIMARY = 'inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0'
var BTN_PRIMARY_SM = 'inline-flex items-center justify-center gap-1 h-9 px-3.5 rounded-lg bg-indigo-600 text-white text-[13px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shrink-0'
var BTN_GHOST = 'inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-slate-300/80 bg-white text-[13px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors'
var BTN_DANGER = 'inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-rose-200 bg-white text-[13px] font-semibold text-rose-600 shadow-xs hover:bg-rose-50 transition-colors'
var CARD = 'bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)]'
var LABEL = 'block mb-1.5 text-[12px] font-bold text-slate-700'
var TH = 'px-5 py-2.5 text-[11px] font-bold text-slate-700 uppercase tracking-[0.08em] whitespace-nowrap'
var TD = 'px-5 py-1.5 align-middle'

// Venue names were typed in all caps in places ("CAFE (JANAKPURI)") and mixed
// case in others; ALL-CAPS ones are shown in title case so the list reads
// evenly. Names already in mixed case are left exactly as typed.
function venueLabel(name) {
  if (!name || name !== name.toUpperCase()) return name || ''
  return name.toLowerCase().replace(/(^|[\s(/&-])([a-z])/g, function (m, pre, ch) { return pre + ch.toUpperCase() })
}

// A steady colour per category code (same code, same colour every time), so
// the code column reads as a set of distinct labels instead of one blue wall.
var CODE_TONES = [
  'bg-indigo-50 text-indigo-600 ring-1 ring-inset ring-indigo-600/10',
  'bg-sky-50 text-sky-600 ring-1 ring-inset ring-sky-600/10',
  'bg-emerald-50 text-emerald-600 ring-1 ring-inset ring-emerald-600/10',
  'bg-amber-50 text-amber-600 ring-1 ring-inset ring-amber-600/10',
  'bg-rose-50 text-rose-600 ring-1 ring-inset ring-rose-600/10',
  'bg-violet-50 text-violet-600 ring-1 ring-inset ring-violet-600/10',
  'bg-teal-50 text-teal-600 ring-1 ring-inset ring-teal-600/10',
  'bg-orange-50 text-orange-600 ring-1 ring-inset ring-orange-600/10',
]
function codeTone(code) {
  if (!code) return 'bg-slate-50 text-slate-300 ring-1 ring-inset ring-slate-200'
  var h = 0
  for (var i = 0; i < code.length; i++) h = (h * 31 + code.charCodeAt(i)) >>> 0
  return CODE_TONES[h % CODE_TONES.length]
}

function Categories({ profile }) {
  var canExport = hasPerm(profile?.permsNew, 'exports.categories')
  var [tab, setTab] = useState('departments')
  // The department / venue / category group open on the right of its tab.
  var [selDeptId, setSelDeptId] = useState(null)
  var [selVenueId, setSelVenueId] = useState(null)
  var [selCatGroup, setSelCatGroup] = useState(null)
  // Which left-panel "Add ..." button has been opened into its form.
  var [addOpen, setAddOpen] = useState(null)
  // The "Add category" pop-up on the Categories tab.
  var [catAddOpen, setCatAddOpen] = useState(false)
  var [importSummary, setImportSummary] = useState(null)
  var [departments, setDepartments] = useState([])
  var [categories, setCategories] = useState([])
  var [subCategories, setSubCategories] = useState([])
  var [venues, setVenues] = useState([])
  var [loading, setLoading] = useState(true)
  useRealtime(['categories', 'sub_categories', 'departments', 'sub_departments', 'venues', 'sub_venues', 'income_types'], function () { if (!saving) loadAll() })

  // Add form state
  var [newDept, setNewDept] = useState('')
  var [newCat, setNewCat] = useState('')
  var [newCatCode, setNewCatCode] = useState('')
  var [newVenueCode, setNewVenueCode] = useState('')
  var [newVenueName, setNewVenueName] = useState('')
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')

  // Inline edit for depts/venues
  var [editing, setEditing] = useState(null)
  var [editVal, setEditVal] = useState('')
  var [editVal2, setEditVal2] = useState('')
  var [deptSearch, setDeptSearch] = useState('')
  var [catSearch, setCatSearch] = useState('')
  // Type filter on the Categories tab: '' (all), 'consumable' or 'asset'.
  var [catType, setCatType] = useState('')
  var [venueSearch, setVenueSearch] = useState('')
  var [subVenues, setSubVenues] = useState([])
  var [newSubVenue, setNewSubVenue] = useState({}) // { venueId: value }
  var [editDeptCats, setEditDeptCats] = useState([])
  // Filter text for the category checklist in the department edit form.
  var [deptCatFilter, setDeptCatFilter] = useState('')
  var [subDepartments, setSubDepartments] = useState([])
  var [newSubDept, setNewSubDept] = useState({}) // { deptId: value }
  var [newCatSubDept, setNewCatSubDept] = useState('')
  var [editCatSubDept, setEditCatSubDept] = useState('')
  var [editingSubDept, setEditingSubDept] = useState(null) // { id, name }
  var [editSubDeptName, setEditSubDeptName] = useState('')
  var [editSubDeptCatIds, setEditSubDeptCatIds] = useState([])
  var [newSubDeptCode, setNewSubDeptCode] = useState({})
  var [editSubDeptCode, setEditSubDeptCode] = useState('')

  // Expense type lookups (for category defaults)
  var [expenseTypes, setExpenseTypes] = useState([])
  var [expenseSubTypes, setExpenseSubTypes] = useState([])

  // Income types (Wallet > Collect > Other Income's "type of income" dropdown)
  var [incomeTypes, setIncomeTypes] = useState([])
  var [newIncomeType, setNewIncomeType] = useState('')
  var [incomeTypeSearch, setIncomeTypeSearch] = useState('')
  var [incAddOpen, setIncAddOpen] = useState(false)
  var [incStatus, setIncStatus] = useState('all') // 'all' | 'on' | 'off'

  // Category edit modal
  var [editCat, setEditCat] = useState(null)
  var [editCatName, setEditCatName] = useState('')
  var [editCatCode, setEditCatCode] = useState('')
  var [editCatConsumable, setEditCatConsumable] = useState(true)
  var [editCatDefaultExpTypeId, setEditCatDefaultExpTypeId] = useState('')
  var [editCatDefaultExpSubTypeId, setEditCatDefaultExpSubTypeId] = useState('')
  var [editDeptHideFromLists, setEditDeptHideFromLists] = useState(false)
  var [editDeptIsDefault, setEditDeptIsDefault] = useState(false)
  var [editCatDims, setEditCatDims] = useState([])
  // Dimension fields reorder by drag (pointer-based, works on touch too).
  var dimDr = useDragReorder(function (from, to) { setEditCatDims(function (prev) { return moveItem(prev, from, to) }) })
  var [editCatSubs, setEditCatSubs] = useState([])
  var [newDimName, setNewDimName] = useState('')
  var [newSubName, setNewSubName] = useState('')

  useEffect(function () {
    loadAll()
  }, [])

  async function loadAll() {
    var [deptRes, catRes, subRes, venueRes, subDeptRes, subVenueRes, etRes, estRes, itRes] = await Promise.all([
      supabase.from('departments').select('*').order('name'),
      supabase.from('categories').select('*').order('name'),
      supabase.from('sub_categories').select('*, categories(name)').order('name'),
      supabase.from('venues').select('*').order('code'),
      supabase.from('sub_departments').select('*').order('name'),
      supabase.from('sub_venues').select('*').order('name'),
      supabase.from('expense_types').select('id, name').eq('active', true).order('sort_order').order('name'),
      supabase.from('expense_sub_types').select('id, name, expense_type_id').eq('active', true).order('sort_order').order('name'),
      supabase.from('income_types').select('*').order('sort_order').order('name'),
    ])
    // departments.category_ids is an ad-hoc bigint[] column -- PostgREST
    // hands its elements back as JSON strings, which would otherwise never
    // match categories' own (integer) ids in the checkboxes below.
    setDepartments((deptRes.data || []).map(function (d) {
      return Object.assign({}, d, { category_ids: (d.category_ids || []).map(Number) })
    }))
    setCategories(catRes.data || [])
    setSubCategories(subRes.data || [])
    setVenues(venueRes.data || [])
    setSubDepartments(subDeptRes.data || [])
    setSubVenues(subVenueRes.data || [])
    setExpenseTypes(etRes.data || [])
    setExpenseSubTypes(estRes.data || [])
    setIncomeTypes(itRes.data || [])
    setLoading(false)
  }

  // ═══ DEPARTMENT CRUD ═══

  async function addDepartment(e) {
    e.preventDefault()
    if (!newDept.trim()) return
    if (dupExists(departments, function (d) { return d.name }, newDept)) { setError('Department "' + newDept.trim() + '" already exists'); return }
    setSaving(true); setError('')
    var { error: err } = await supabase.from('departments').insert({ name: newDept.trim() })
    if (err) { setError(err.message) } else { logActivity('DEPT_CREATE', newDept.trim()); setNewDept(''); loadAll() }
    setSaving(false)
  }

  async function toggleDepartment(dept) {
    await supabase.from('departments').update({ active: !dept.active }).eq('id', dept.id)
    logActivity('DEPT_TOGGLE', dept.name + ' → ' + (dept.active ? 'inactive' : 'active'))
    loadAll()
  }

  async function deleteDepartment(dept) {
    if (!(await appConfirm('Delete department "' + dept.name + '"?'))) return
    var { error: err } = await supabase.from('departments').delete().eq('id', dept.id)
    if (err) { setError(err.message) } else { logActivity('DEPT_DELETE', dept.name); loadAll() }
  }

  async function saveEditDept(dept) {
    if (!editVal.trim()) return
    if (dupExists(departments, function (d) { return d.name }, editVal, dept.id)) { setError('Department "' + editVal.trim() + '" already exists'); return }
    if (editDeptIsDefault) {
      // Preclear other defaults so the partial unique index doesn't reject
      await supabase.from('departments').update({ is_inventory_default: false }).neq('id', dept.id).eq('is_inventory_default', true)
    }
    var { error: err } = await supabase.from('departments').update({ name: editVal.trim(), category_ids: editDeptCats, hide_from_lists: !!editDeptHideFromLists, is_inventory_default: !!editDeptIsDefault }).eq('id', dept.id)
    if (err) { setError(err.message) } else { logActivity('DEPT_UPDATE', dept.name + (editDeptIsDefault ? ' | ★ inventory default' : '')); setEditing(null); loadAll() }
  }
  async function addSubDepartment(deptId) {
    var val = (newSubDept[deptId] || '').trim()
    if (!val) return
    var code = (newSubDeptCode[deptId] || '').trim().toUpperCase() || null
    var deptSubs = subDepartments.filter(function (sd) { return sd.department_id === deptId })
    if (dupExists(deptSubs, function (sd) { return sd.name }, val)) { setError('Sub-department "' + val + '" already exists in this department'); return }
    if (code && dupExists(deptSubs, function (sd) { return sd.code }, code)) { setError('Sub-department code "' + code + '" already exists in this department'); return }
    setSaving(true); setError('')
    var { error: err } = await supabase.from('sub_departments').insert({ name: val, department_id: deptId, code: code })
    if (err) { setError(err.message) } else {
      logActivity('SUB_DEPT_CREATE', (code ? code + ' — ' : '') + val)
      setNewSubDept(function (prev) { return Object.assign({}, prev, { [deptId]: '' }) })
      setNewSubDeptCode(function (prev) { return Object.assign({}, prev, { [deptId]: '' }) })
      loadAll()
    }
    setSaving(false)
  }

  async function deleteSubDepartment(sd) {
    if (!(await appConfirm('Delete sub-department "' + sd.name + '"?'))) return
    var { error: err } = await supabase.from('sub_departments').delete().eq('id', sd.id)
    if (err) { setError(err.message) } else { logActivity('SUB_DEPT_DELETE', sd.name); loadAll() }
  }

  async function toggleSubDepartment(sd) {
    await supabase.from('sub_departments').update({ active: !sd.active }).eq('id', sd.id)
    loadAll()
  }
  function openEditSubDept(sd) {
    setEditingSubDept(sd)
    setEditSubDeptName(sd.name)
    setEditSubDeptCode(sd.code || '')
    var catIds = categories.filter(function (c) { return c.sub_department_id === sd.id }).map(function (c) { return c.id })
    setEditSubDeptCatIds(catIds)
  }

  async function saveEditSubDept() {
    if (!editingSubDept || !editSubDeptName.trim()) return
    var siblingSubs = subDepartments.filter(function (sd) { return sd.department_id === editingSubDept.department_id })
    if (dupExists(siblingSubs, function (sd) { return sd.name }, editSubDeptName, editingSubDept.id)) { setError('Sub-department "' + editSubDeptName.trim() + '" already exists in this department'); return }
    var sdCode = editSubDeptCode.trim().toUpperCase() || null
    if (sdCode && dupExists(siblingSubs, function (sd) { return sd.code }, sdCode, editingSubDept.id)) { setError('Sub-department code "' + sdCode + '" already exists in this department'); return }
    setSaving(true); setError('')
    // Update sub-dept name and code
    var { error: upErr } = await supabase.from('sub_departments').update({ name: editSubDeptName.trim(), code: sdCode }).eq('id', editingSubDept.id)
    if (upErr) { setError(upErr.message); setSaving(false); return }
    // Remove sub_department_id from categories no longer selected
    var oldCatIds = categories.filter(function (c) { return c.sub_department_id === editingSubDept.id }).map(function (c) { return c.id })
    var toRemove = oldCatIds.filter(function (id) { return !editSubDeptCatIds.includes(id) })
    var toAdd = editSubDeptCatIds.filter(function (id) { return !oldCatIds.includes(id) })
    if (toRemove.length > 0) {
      await supabase.from('categories').update({ sub_department_id: null }).in('id', toRemove)
    }
    if (toAdd.length > 0) {
      await supabase.from('categories').update({ sub_department_id: editingSubDept.id }).in('id', toAdd)
    }
    logActivity('SUB_DEPT_UPDATE', editSubDeptName.trim() + ' | ' + editSubDeptCatIds.length + ' categories')
    setEditingSubDept(null)
    loadAll()
    setSaving(false)
  }
  // ═══ CATEGORY CRUD ═══
  async function addCategory(e) {
    e.preventDefault()
    if (!newCat.trim()) return
    var codeVal = newCatCode.trim().toUpperCase()
    if (dupExists(categories, function (c) { return c.name }, newCat)) { setError('Category "' + newCat.trim() + '" already exists'); return }
    if (codeVal && dupExists(categories, function (c) { return c.code }, codeVal)) { setError('Category code "' + codeVal + '" already exists'); return }
    setSaving(true); setError('')
    var payload = { name: newCat.trim() }
    if (codeVal) payload.code = codeVal
    if (newCatSubDept) payload.sub_department_id = Number(newCatSubDept)
    var { error: err } = await supabase.from('categories').insert(payload)
    if (err) { setError(err.message) } else { logActivity('CAT_CREATE', newCat.trim()); setNewCat(''); setNewCatCode(''); setNewCatSubDept(''); setCatAddOpen(false); loadAll() }
    setSaving(false)
  }

  async function deleteCategory(cat) {
    if (!(await appConfirm('Delete category "' + cat.name + '"? Items using it will become uncategorized.'))) return
    var { error: err } = await supabase.from('categories').delete().eq('id', cat.id)
    if (err) { setError(err.message) } else { logActivity('CAT_DELETE', cat.name); loadAll() }
  }

  // ═══ CATEGORY EDIT MODAL ═══
  function openEditCat(cat) {
    setEditCat(cat)
    setEditCatName(cat.name)
    setEditCatCode(cat.code || '')
    setEditCatConsumable(cat.consumable !== false)
    setEditCatDims(cat.dimension_fields || [])
    setEditCatSubs(subCategories.filter(function (s) { return s.category_id === cat.id }))
    setEditCatSubDept(cat.sub_department_id ? String(cat.sub_department_id) : '')
    setEditCatDefaultExpTypeId(cat.default_expense_type_id ? String(cat.default_expense_type_id) : '')
    setEditCatDefaultExpSubTypeId(cat.default_expense_sub_type_id ? String(cat.default_expense_sub_type_id) : '')
    setNewDimName('')
    setNewDimType('number')
    setEditDimIdx(null)
    setEditDimOptions([])
    setNewDimOption('')
    setNewSubName('')
    setError('')
  }

  var [newDimType, setNewDimType] = useState('number')
  var [editDimIdx, setEditDimIdx] = useState(null)
  var [editDimOptions, setEditDimOptions] = useState([])
  var [newDimOption, setNewDimOption] = useState('')
  var [dimPasteOpen, setDimPasteOpen] = useState(false)
  var [dimPasteText, setDimPasteText] = useState('')

  function addDimField() {
    if (!newDimName.trim()) return
    var exists = editCatDims.some(function (d) { return d.name.toLowerCase() === newDimName.trim().toLowerCase() })
    if (exists) { setError('Dimension "' + newDimName.trim() + '" already exists'); return }
    var field = { name: newDimName.trim(), type: newDimType, nameGen: false }
    if (newDimType === 'select') field.options = []
    setEditCatDims(function (prev) { return prev.concat([field]) })
    setNewDimName('')
    setNewDimType('number')
    setError('')
  }

  function updateDimType(index, newType) {
    setEditCatDims(function (prev) { return prev.map(function (d, i) {
      if (i !== index) return d
      var updated = { name: d.name, type: newType }
      if (newType === 'select') updated.options = d.options || []
      return updated
    }) })
  }

  function openDimOptions(index) {
    setEditDimIdx(index)
    setEditDimOptions((editCatDims[index].options || []).slice())
    setNewDimOption('')
  }

  function closeDimOptions() { setEditDimIdx(null); setEditDimOptions([]); setNewDimOption(''); setDimPasteOpen(false); setDimPasteText('') }

  function saveDimOptions() {
    setEditCatDims(function (prev) { return prev.map(function (d, i) {
      if (i !== editDimIdx) return d
      return Object.assign({}, d, { options: editDimOptions })
    }) })
    closeDimOptions()
  }

  function removeDimField(index) {
    setEditCatDims(function (prev) { return prev.filter(function (_, i) { return i !== index }) })
  }

  async function addEditSubCat() {
    if (!newSubName.trim() || !editCat) return
    if (dupExists(editCatSubs, function (s) { return s.name }, newSubName)) { setError('Sub-category "' + newSubName.trim() + '" already exists in this category'); return }
    setSaving(true); setError('')
    var { data, error: err } = await supabase.from('sub_categories')
      .insert({ name: newSubName.trim(), category_id: editCat.id })
      .select().single()
    if (err) { setError(err.message) } else {
      setEditCatSubs(function (prev) { return [...prev, data] })
      setNewSubName('')
    }
    setSaving(false)
  }

  async function deleteEditSubCat(subId) {
    var { error: err } = await supabase.from('sub_categories').delete().eq('id', subId)
    if (err) { setError(err.message) } else {
      setEditCatSubs(function (prev) { return prev.filter(function (s) { return s.id !== subId }) })
    }
  }

  async function saveEditSubCat(sub) {
    if (!editVal.trim()) return
    if (dupExists(editCatSubs, function (s) { return s.name }, editVal, sub.id)) { setError('Sub-category "' + editVal.trim() + '" already exists in this category'); return }
    setSaving(true); setError('')
    var { error: err } = await supabase.from('sub_categories').update({ name: editVal.trim() }).eq('id', sub.id)
    if (err) { setError(err.message) } else {
      setEditCatSubs(function (prev) {
        return prev.map(function (s) { return s.id === sub.id ? Object.assign({}, s, { name: editVal.trim() }) : s })
      })
      setEditing(null)
      logActivity('SUBCAT_UPDATE', sub.name + ' → ' + editVal.trim())
    }
    setSaving(false)
  }

  async function saveEditCat(e) {
    e.preventDefault()
    if (!editCatName.trim()) return
    var codeVal = editCatCode.trim().toUpperCase()
    if (dupExists(categories, function (c) { return c.name }, editCatName, editCat.id)) { setError('Category "' + editCatName.trim() + '" already exists'); return }
    if (codeVal && dupExists(categories, function (c) { return c.code }, codeVal, editCat.id)) { setError('Category code "' + codeVal + '" already exists'); return }
    setSaving(true); setError('')
    var { error: err } = await supabase.from('categories').update({
      name: editCatName.trim(),
      code: codeVal || null,
      dimension_fields: editCatDims,
      sub_department_id: editCatSubDept ? Number(editCatSubDept) : null,
      consumable: editCatConsumable,
      default_expense_type_id: editCatDefaultExpTypeId ? Number(editCatDefaultExpTypeId) : null,
      default_expense_sub_type_id: editCatDefaultExpSubTypeId ? Number(editCatDefaultExpSubTypeId) : null,
    }).eq('id', editCat.id)
    if (err) { setError(err.message) } else {
      setEditCat(null)
      loadAll()
    }
    setSaving(false)
  }

  // ═══ VENUE CRUD ═══
  async function addVenue(e) {
    e.preventDefault()
    if (!newVenueCode.trim() || !newVenueName.trim()) return
    var codeVal = newVenueCode.trim().toUpperCase()
    if (dupExists(venues, function (v) { return v.code }, codeVal)) { setError('Venue code "' + codeVal + '" already exists'); return }
    if (dupExists(venues, function (v) { return v.name }, newVenueName)) { setError('Venue name "' + newVenueName.trim() + '" already exists'); return }
    setSaving(true); setError('')
    var { error: err } = await supabase.from('venues').insert({ code: codeVal, name: newVenueName.trim() })
    if (err) { setError(err.message) } else { setNewVenueCode(''); setNewVenueName(''); loadAll() }
    setSaving(false)
  }

  async function toggleVenue(venue) {
    await supabase.from('venues').update({ active: !venue.active }).eq('id', venue.id)
    loadAll()
  }

  async function deleteVenue(venue) {
    if (!(await appConfirm('Delete venue "' + venue.code + ' — ' + venue.name + '"?'))) return
    var { error: err } = await supabase.from('venues').delete().eq('id', venue.id)
    if (err) { setError(err.message) } else { loadAll() }
  }

  async function addSubVenue(venueId) {
    var val = (newSubVenue[venueId] || '').trim()
    if (!val) return
    var venueSubs = subVenues.filter(function (sv) { return sv.venue_id === venueId })
    if (dupExists(venueSubs, function (sv) { return sv.name }, val)) { setError('Sub-venue "' + val + '" already exists in this venue'); return }
    setSaving(true); setError('')
    var { error: err } = await supabase.from('sub_venues').insert({ name: val, venue_id: venueId })
    if (err) { setError(err.message) } else {
      setNewSubVenue(function (prev) { return Object.assign({}, prev, { [venueId]: '' }) })
      loadAll()
    }
    setSaving(false)
  }

  async function deleteSubVenue(sv) {
    if (!(await appConfirm('Delete sub-venue "' + sv.name + '"?'))) return
    await supabase.from('sub_venues').delete().eq('id', sv.id)
    loadAll()
  }

  async function toggleSubVenue(sv) {
    await supabase.from('sub_venues').update({ active: !sv.active }).eq('id', sv.id)
    loadAll()
  }

  async function saveEditVenue(venue) {
    if (!editVal.trim() || !editVal2.trim()) return
    var codeVal = editVal.trim().toUpperCase()
    if (dupExists(venues, function (v) { return v.code }, codeVal, venue.id)) { setError('Venue code "' + codeVal + '" already exists'); return }
    if (dupExists(venues, function (v) { return v.name }, editVal2, venue.id)) { setError('Venue name "' + editVal2.trim() + '" already exists'); return }
    var { error: err } = await supabase.from('venues').update({ code: codeVal, name: editVal2.trim() }).eq('id', venue.id)
    if (err) { setError(err.message) } else { setEditing(null); loadAll() }
  }

  // ═══ INCOME TYPE CRUD (Wallet > Collect > Other Income) ═══

  async function addIncomeType(e) {
    e.preventDefault()
    if (!newIncomeType.trim()) return
    if (dupExists(incomeTypes, function (t) { return t.name }, newIncomeType)) { setError('Income type "' + newIncomeType.trim() + '" already exists'); return }
    setSaving(true); setError('')
    var { error: err } = await supabase.from('income_types').insert({ name: newIncomeType.trim(), sort_order: incomeTypes.length })
    if (err) { setError(err.message) } else { setNewIncomeType(''); setIncAddOpen(false); loadAll() }
    setSaving(false)
  }

  async function toggleIncomeType(t) {
    await supabase.from('income_types').update({ active: !t.active }).eq('id', t.id)
    loadAll()
  }

  async function deleteIncomeType(t) {
    if (!(await appConfirm('Delete income type "' + t.name + '"?'))) return
    var { error: err } = await supabase.from('income_types').delete().eq('id', t.id)
    if (err) { setError(err.message) } else { loadAll() }
  }

  async function saveEditIncomeType(t) {
    if (!editVal.trim()) return
    if (dupExists(incomeTypes, function (x) { return x.name }, editVal, t.id)) { setError('Income type "' + editVal.trim() + '" already exists'); return }
    var { error: err } = await supabase.from('income_types').update({ name: editVal.trim() }).eq('id', t.id)
    if (err) { setError(err.message) } else { setEditing(null); loadAll() }
  }

  // ═══ CSV EXPORT/IMPORT ═══
  function exportCSV() {
    function esc(v) { var s = String(v == null ? '' : v); if (s.indexOf(',') !== -1 || s.indexOf('"') !== -1 || s.indexOf('\n') !== -1) return '"' + s.replace(/"/g, '""') + '"'; return s }
    var headers = ['ID', 'Category', 'Code', 'Department', 'Sub-department', 'Item Type', 'Dimension Fields', 'Sub-categories']
    var rows = []
    categories.forEach(function (cat) {
      var dept = ''
      var subDeptName = ''
      if (cat.sub_department_id) {
        var sd = subDepartments.find(function (s) { return s.id === cat.sub_department_id })
        if (sd) {
          subDeptName = sd.name
          var d = departments.find(function (dp) { return dp.id === sd.department_id })
          if (d) dept = d.name
        }
      }
      var itemType = cat.consumable === false ? 'Asset' : 'Consumable'
      var dims = (cat.dimension_fields || []).map(function (df) {
        var t = df.type || 'number'
        var parts = df.name
        if (t !== 'number') parts = parts + ' [' + t + ']'
        if (t === 'select' && df.options && df.options.length > 0) parts = parts + ' (' + df.options.join('|') + ')'
        if (df.nameGen) parts = parts + ' *nameGen'
        return parts
      }).join('; ')
      var subs = subCategories.filter(function (s) { return Number(s.category_id) === Number(cat.id) }).map(function (s) { return s.name }).join('; ')
      rows.push([cat.id, cat.name, cat.code || '', dept, subDeptName, itemType, dims, subs].map(esc).join(','))
    })
    var csv = '\uFEFF' + headers.join(',') + '\n' + rows.join('\n')
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'ambria_categories_' + new Date().toISOString().split('T')[0] + '.csv'; a.click()
  }

  function parseCsvLine(line) {
    var result = []; var current = ''; var inQuotes = false
    for (var i = 0; i < line.length; i++) {
      var ch = line[i]
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') { current += '"'; i++ }
        else if (ch === '"') { inQuotes = false }
        else { current += ch }
      } else {
        if (ch === '"') { inQuotes = true }
        else if (ch === ',') { result.push(current.trim()); current = '' }
        else { current += ch }
      }
    }
    result.push(current.trim())
    return result
  }

  function parseDimField(raw) {
    var s = String(raw || '').trim()
    if (!s) return null
    var nameGen = false
    if (s.indexOf('*nameGen') !== -1) { nameGen = true; s = s.replace('*nameGen', '').trim() }
    var type = 'number'
    var options = []
    var typeMatch = s.match(/\[(\w+)\]/)
    if (typeMatch) { type = typeMatch[1].toLowerCase(); s = s.replace(typeMatch[0], '').trim() }
    var optMatch = s.match(/\((.+)\)\s*$/)
    if (optMatch) {
      options = optMatch[1].split('|').map(function (o) { return o.trim() }).filter(Boolean)
      s = s.replace(optMatch[0], '').trim()
    }
    var name = s.trim()
    if (!name) return null
    // Defensive: if name still has structural chars, the CSV round-trip mangled this dim.
    // Signal caller to skip the whole dims column and preserve existing DB value.
    if (/[[\]()|]/.test(name)) return { _garbled: true, raw: raw }
    var df = { name: name, type: type, nameGen: nameGen }
    if (type === 'select') df.options = options
    return df
  }

  function idsEqual(a, b) {
    var aA = Array.isArray(a) ? a.slice() : []
    var bA = Array.isArray(b) ? b.slice() : []
    if (aA.length !== bA.length) return false
    aA.sort(); bA.sort()
    for (var i = 0; i < aA.length; i++) if (aA[i] !== bA[i]) return false
    return true
  }

  function dimsEqual(a, b) {
    var aA = Array.isArray(a) ? a : []
    var bA = Array.isArray(b) ? b : []
    if (aA.length !== bA.length) return false
    for (var i = 0; i < aA.length; i++) {
      var x = aA[i] || {}; var y = bA[i] || {}
      if ((x.name || '') !== (y.name || '')) return false
      if ((x.type || 'number') !== (y.type || 'number')) return false
      if (!!x.nameGen !== !!y.nameGen) return false
      if ((x.type || 'number') === 'select') {
        var xo = (x.options || []).slice().sort()
        var yo = (y.options || []).slice().sort()
        if (xo.length !== yo.length) return false
        for (var j = 0; j < xo.length; j++) if (xo[j] !== yo[j]) return false
      }
    }
    return true
  }

  async function importCSV(e) {
    var file = e.target.files?.[0]
    if (!file) return
    var input = e.target
    var text = await file.text()
    var lines = text.split(/\r?\n/).filter(function (l) { return l.trim() })
    if (lines.length < 2) { alert('CSV must have header + at least 1 row'); input.value = ''; return }

    // Header-indexed lookup (resilient to reordering)
    var header = parseCsvLine(lines[0]).map(function (h) { return h.replace(/^\uFEFF/, '').trim().toLowerCase() })
    function idx(name) { return header.indexOf(name.toLowerCase()) }
    function col(row, name) { var i = idx(name); return i === -1 ? '' : (row[i] || '').trim() }
    if (idx('category') === -1) { alert('CSV must have a "Category" column'); input.value = ''; return }

    var hasHeader = { id: idx('id') !== -1, code: idx('code') !== -1, dept: idx('department') !== -1, subDept: idx('sub-department') !== -1, itemType: idx('item type') !== -1, dims: idx('dimension fields') !== -1, subs: idx('sub-categories') !== -1 }

    // Master-data lookup maps
    var subDeptByKey = {}
    subDepartments.forEach(function (sd) {
      var d = departments.find(function (dp) { return dp.id === sd.department_id })
      if (d) subDeptByKey[d.name.toLowerCase() + '||' + sd.name.toLowerCase()] = sd
    })

    setSaving(true) // gates useRealtime.loadAll — one final refresh instead of N
    var created = 0; var updated = 0; var unchanged = 0; var subsCreated = 0; var skipped = 0; var skippedRows = []

    for (var r = 1; r < lines.length; r++) {
      var raw = parseCsvLine(lines[r])
      var catName = col(raw, 'category')
      if (!catName) continue

      try {
        var rowId = hasHeader.id ? col(raw, 'id') : ''
        var catCode = col(raw, 'code').toUpperCase()
        var deptName = col(raw, 'department')
        var subDeptName = col(raw, 'sub-department')
        var itemType = col(raw, 'item type').toLowerCase()
        var dimsRaw = col(raw, 'dimension fields')
        var subsRaw = col(raw, 'sub-categories')

        // Resolve sub_department_id (hard skip if provided but unresolved)
        var subDeptId = null
        if (hasHeader.subDept) {
          if (subDeptName && deptName) {
            var sd = subDeptByKey[deptName.toLowerCase() + '||' + subDeptName.toLowerCase()]
            if (!sd) { skipped++; skippedRows.push({ row: r + 1, cat: catName, reason: 'Unknown sub-dept "' + deptName + ' → ' + subDeptName + '"' }); continue }
            subDeptId = sd.id
          } else if (subDeptName && !deptName) {
            skipped++; skippedRows.push({ row: r + 1, cat: catName, reason: 'Sub-dept "' + subDeptName + '" needs Department column filled' }); continue
          }
        }

        // Parse dimension fields (detect garbled ones — CSV editors sometimes mangle)
        var dimFields = []; var dimGarbled = false
        if (hasHeader.dims && dimsRaw) {
          dimsRaw.split(';').forEach(function (d) {
            var df = parseDimField(d)
            if (df && df._garbled) { dimGarbled = true; return }
            if (df) dimFields.push(df)
          })
        }

        // Match: ID first, then name
        var existing = null
        if (rowId) existing = categories.find(function (c) { return String(c.id) === rowId })
        if (!existing) existing = categories.find(function (c) { return c.name.toLowerCase() === catName.toLowerCase() })

        var catId
        if (existing) {
          catId = existing.id
          // Change-detection: build minimal payload with only fields that ACTUALLY differ.
          // A sub-dept-only edit must not overwrite dims/expense/etc, even if headers are present.
          var payload = {}
          if (existing.name !== catName) payload.name = catName
          if (hasHeader.code) {
            var curCode = existing.code || null
            var newCode = catCode || null
            if (curCode !== newCode) payload.code = newCode
          }
          if (hasHeader.subDept && (existing.sub_department_id || null) !== subDeptId) {
            payload.sub_department_id = subDeptId
          }
          if (hasHeader.itemType) {
            var newCons = itemType === 'asset' ? false : true
            var curCons = existing.consumable !== false
            if (curCons !== newCons) payload.consumable = newCons
          }
          if (hasHeader.dims) {
            if (dimGarbled) {
              skippedRows.push({ row: r + 1, cat: catName, warning: true, reason: 'dimension_fields skipped — one or more dims parsed garbled (likely Excel/CSV round-trip). Existing dims preserved.' })
            } else if (!dimsEqual(existing.dimension_fields || [], dimFields)) {
              payload.dimension_fields = dimFields
            }
          }

          if (Object.keys(payload).length === 0) {
            unchanged++
          } else {
            var { error: updErr } = await supabase.from('categories').update(payload).eq('id', catId)
            if (updErr) { skipped++; skippedRows.push({ row: r + 1, cat: catName, reason: 'Update failed: ' + updErr.message }); continue }
            updated++
          }
        } else {
          // New row: include everything parsed
          var payload = { name: catName }
          if (hasHeader.code) payload.code = catCode || null
          if (hasHeader.subDept) payload.sub_department_id = subDeptId
          if (hasHeader.itemType) payload.consumable = itemType === 'asset' ? false : true
          if (hasHeader.dims && !dimGarbled) payload.dimension_fields = dimFields
          payload.status = 'approved'
          var { data: newRow, error: insErr } = await supabase.from('categories').insert(payload).select().single()
          if (insErr || !newRow) { skipped++; skippedRows.push({ row: r + 1, cat: catName, reason: 'Insert failed: ' + (insErr?.message || 'unknown') }); continue }
          catId = newRow.id
          created++
        }

        // Sub-categories: create missing (never delete)
        if (hasHeader.subs && subsRaw && catId) {
          var subNames = subsRaw.split(';').map(function (n) { return n.trim() }).filter(Boolean)
          for (var si = 0; si < subNames.length; si++) {
            var nm = subNames[si]
            var existSub = subCategories.find(function (s) { return s.category_id === catId && s.name.toLowerCase() === nm.toLowerCase() })
            if (!existSub) {
              var { error: subErr } = await supabase.from('sub_categories').insert({ name: nm, category_id: catId, status: 'approved' })
              if (!subErr) subsCreated++
            }
          }
        }

        } catch (err) {
        skipped++
        skippedRows.push({ row: r + 1, cat: catName, reason: err?.message || 'Unexpected error' })
      }
    }

    try { await logActivity('IMPORT_CSV', 'CATEGORIES | ' + created + ' created, ' + updated + ' updated, ' + unchanged + ' unchanged, ' + subsCreated + ' sub-cats, ' + skipped + ' skipped') } catch (_) {}
    setImportSummary({ created: created, updated: updated, unchanged: unchanged, subsCreated: subsCreated, skipped: skipped, skippedRows: skippedRows })
    input.value = ''
    setSaving(false)
    loadAll()
  }

  function downloadSkippedCsv() {
    if (!importSummary || !importSummary.skippedRows || importSummary.skippedRows.length === 0) return
    function esc(v) { var s = String(v == null ? '' : v); if (s.indexOf(',') !== -1 || s.indexOf('"') !== -1 || s.indexOf('\n') !== -1) return '"' + s.replace(/"/g, '""') + '"'; return s }
    var rows = importSummary.skippedRows.map(function (s) { return [s.row, s.cat, s.warning ? 'warning' : 'skipped', s.reason].map(esc).join(',') })
    var csv = '\uFEFF' + 'Row,Category,Type,Reason\n' + rows.join('\n')
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'categories_import_skipped_' + new Date().toISOString().split('T')[0] + '.csv'; a.click()
  }

  if (loading) {
    return <p className="text-[13px] font-semibold text-slate-400">Loading...</p>
  }

  // ── Small building blocks ──────────────────────────────────────────────
  // Plain helpers that return markup (not components), so typing in their
  // inputs never remounts them and loses focus.
  function searchBox(value, setValue, placeholder) {
    return (
      <div className="relative">
        <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
        <input type="text" value={value}
          onChange={function (e) { setValue(e.target.value) }}
          placeholder={placeholder}
          className={INPUT + ' w-full pl-9'} />
      </div>
    )
  }
  function statusPill(active) {
    return (
      <span className={'inline-flex items-center gap-1.5 h-6 px-2 rounded-full text-[12px] font-semibold ' +
        (active ? 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-600/20' : 'bg-slate-100 text-slate-500 ring-1 ring-inset ring-slate-300/60')}>
        <span className={'w-1.5 h-1.5 rounded-full ' + (active ? 'bg-emerald-500' : 'bg-slate-400')} />
        {active ? 'Active' : 'Inactive'}
      </span>
    )
  }
  // On/off switch with its state written beside it -- reads at a glance and
  // is the control at the same time.
  function switchToggle(on, onClick) {
    return (
      <button type="button" role="switch" aria-checked={on} onClick={onClick}
        title={on ? 'Click to turn off' : 'Click to turn on'}
        className="flex items-center gap-2 h-8">
        <span className={'relative inline-flex w-9 h-5 shrink-0 rounded-full transition-colors ' + (on ? 'bg-emerald-500' : 'bg-slate-300')}>
          <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ' + (on ? 'translate-x-4' : '')} />
        </span>
        <span className={'text-[12.5px] leading-none font-semibold ' + (on ? 'text-emerald-700' : 'text-slate-400')}>{on ? 'On' : 'Off'}</span>
      </button>
    )
  }
  function iconBtn(icon, label, onClick, danger) {
    return (
      <button type="button" onClick={onClick} title={label} aria-label={label}
        className={'inline-flex items-center justify-center align-middle w-8 h-8 rounded-lg text-slate-500 transition-colors ' +
          (danger ? 'hover:bg-rose-50 hover:text-rose-600' : 'hover:bg-slate-100 hover:text-slate-700')}>
        <Icon name={icon} size={15} />
      </button>
    )
  }
  function codeChip(code) {
    return code
      ? <span className="inline-flex items-center align-middle h-6 px-2 rounded-md bg-slate-100 text-[12px] font-bold tracking-[0.04em] text-slate-700">{code}</span>
      : <span className="text-slate-300">—</span>
  }
  function initials(name) {
    return String(name || '?').trim().split(/\s+/).slice(0, 2).map(function (w) { return w.charAt(0) }).join('').toUpperCase()
  }
  function emptyState(icon, title, text) {
    return (
      <div className={CARD + ' px-6 py-14 text-center'}>
        <span className="mx-auto mb-3 w-11 h-11 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center"><Icon name={icon} size={20} /></span>
        <p className="font-display text-[15px] font-bold text-slate-800">{title}</p>
        {text && <p className="mt-1 text-[13px] text-slate-500">{text}</p>}
      </div>
    )
  }

  // Top picker of a list/detail tab: title + count, search and "add new" on
  // one row, then every item as a selectable tile in a wrapping grid, so the
  // whole list is visible at once. Tiles are one compact line: name, a count
  // pill and an optional tag; `sub` shows on hover.
  // rows: { key, title, sub, count, active, tag }
  function masterPanel(o) {
    // Picking a tile also brings the detail card (the element right after
    // this panel) into view, so a long sub-list doesn't need a manual scroll.
    function pick(key, e) {
      o.onPick(key)
      var panel = e.currentTarget.closest('[data-master-panel]')
      setTimeout(function () {
        var next = panel && panel.nextElementSibling
        if (!next) return
        next.style.scrollMarginTop = '16px'
        next.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }, 60)
    }
    return (
      <div className={CARD} data-master-panel="">
        <div className="flex flex-wrap items-center gap-3 px-5 py-3 border-b border-slate-100">
          <div className="flex items-center gap-2 mr-auto">
            <h3 className="font-display text-[17px] font-extrabold tracking-[-0.01em] text-slate-900">{o.title}</h3>
            <span className="h-6 min-w-6 px-2 inline-flex items-center justify-center rounded-full bg-indigo-50 text-[12px] font-bold text-indigo-700 ring-1 ring-inset ring-indigo-600/15 tabular-nums">{o.total}</span>
          </div>
          <div className="w-full sm:w-64 [&_input]:h-9 [&_input]:text-[13px]">{searchBox(o.search, o.setSearch, o.searchPlaceholder)}</div>
          {o.footer && <div className="w-full sm:w-auto">{o.footer}</div>}
        </div>
        {o.rows.length === 0 ? (
          <p className="px-5 py-8 text-center text-[13px] text-slate-400">No matches</p>
        ) : (
          <ul className="p-3 grid gap-2 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
            {o.rows.map(function (r) {
              var on = r.key === o.selKey
              return (
                <li key={r.key} className="min-w-0">
                  <button type="button" onClick={function (e) { pick(r.key, e) }} aria-pressed={on}
                    title={r.sub ? r.title + ' · ' + r.sub : r.title}
                    className={'group relative w-full h-full min-h-11 flex items-center gap-2 pl-3.5 pr-2.5 py-2 rounded-xl border text-left transition-all ' +
                      (on
                        ? "border-indigo-500 bg-indigo-50 ring-1 ring-indigo-500 shadow-sm shadow-indigo-600/10"
                        : 'border-slate-200 bg-white shadow-xs hover:border-indigo-300 hover:shadow-sm')}>
                    <span className={'min-w-0 flex-1 break-words leading-snug text-[14px] font-bold tracking-[-0.005em] ' + (!r.active ? 'text-slate-400 line-through' : on ? 'text-indigo-800' : 'text-slate-900 group-hover:text-indigo-700')}>{r.title}</span>
                    {r.count > 0 && (
                      <span className={'shrink-0 min-w-5 h-5 px-1.5 inline-flex items-center justify-center rounded-full text-[11px] font-bold tabular-nums ' +
                        (on ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700')}>{r.count}</span>
                    )}
                    {r.tag}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    )
  }

  // Big header of the right-hand detail card.
  function detailHeader(mono, title, active, tags, meta, actions) {
    return (
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3.5 min-w-0">
          <span className={'shrink-0 w-12 h-12 rounded-xl flex items-center justify-center text-[14px] font-bold ' +
            (active ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-600/30' : 'bg-slate-100 text-slate-400')}>{mono}</span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className={'font-display text-[21px] leading-tight font-extrabold tracking-[-0.015em] ' + (active ? 'text-slate-900' : 'text-slate-400 line-through')}>{title}</h2>
              {statusPill(active)}
              {tags}
            </div>
            <p className="mt-1 text-[13px] font-medium text-slate-500">{meta}</p>
          </div>
        </div>
        {actions}
      </div>
    )
  }
  function headerActions(onEdit, active, onToggle, onDelete) {
    return (
      <div className="flex items-center gap-2 shrink-0">
        <button type="button" onClick={onEdit} className={BTN_GHOST}><Icon name="edit" size={14} />Edit</button>
        <button type="button" onClick={onToggle} className={BTN_GHOST}>
          {active
            ? <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M5.6 5.6l12.8 12.8" /></svg>
            : <Icon name="check" size={14} />}
          {active ? 'Deactivate' : 'Activate'}
        </button>
        <button type="button" onClick={onDelete} className={BTN_DANGER}><Icon name="trash" size={14} />Delete</button>
      </div>
    )
  }
  // "Sub-departments  7" with its add form on the right.
  function sectionBar(title, count, form) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-t border-slate-100">
        <div className="flex items-center gap-2">
          <h3 className="font-display text-[15px] font-bold text-slate-900">{title}</h3>
          <span className="h-5 min-w-5 px-1.5 inline-flex items-center justify-center rounded-full bg-slate-100 text-[11.5px] font-bold text-slate-700 tabular-nums">{count}</span>
        </div>
        {form}
      </div>
    )
  }

  // ── Detail panels ──────────────────────────────────────────────────────
  function renderDeptPanel(dept) {
    var isEditing = editing === 'dept-' + dept.id
    var deptCatNames = (dept.category_ids || []).map(function (cid) {
      var c = categories.find(function (cat) { return cat.id === cid })
      return c ? c.name : null
    }).filter(Boolean)
    var deptSubDepts = subDepartments.filter(function (sd) { return sd.department_id === dept.id })
    var anyCats = deptSubDepts.some(function (sd) { return categories.some(function (c) { return c.sub_department_id === sd.id }) })
    // Sub-department codes only matter for Decor (Decor Var Cost matches its
    // sheets by code); elsewhere they are just a label, so the column and the
    // code inputs show only when Decor or a sub-department already has one.
    var showCode = String(dept.name || '').trim().toLowerCase() === 'decor' ||
      deptSubDepts.some(function (sd) { return !!sd.code })

    return (
      <div className={CARD + ' overflow-hidden'}>
        <div className="p-5">
          {(function () {
            var approved = categories.filter(function (c) { return c.status === 'approved' })
            var q = deptCatFilter.trim().toLowerCase()
            var shown = q ? approved.filter(function (c) { return c.name.toLowerCase().indexOf(q) !== -1 }) : approved
            var shownIds = shown.map(function (c) { return c.id })
            var selCount = approved.filter(function (c) { return editDeptCats.indexOf(c.id) !== -1 }).length
            var allShownSel = shownIds.length > 0 && shownIds.every(function (id) { return editDeptCats.indexOf(id) !== -1 })
            var noneShownSel = !shownIds.some(function (id) { return editDeptCats.indexOf(id) !== -1 })
            // Compact one-line toggle so the settings sit beside the name
            // field; the longer explanation shows on hover.
            function optionCard(checked, onChange, title, desc) {
              return (
                <label title={desc} className={'flex items-center gap-2.5 h-10 px-3 rounded-lg border cursor-pointer whitespace-nowrap transition-colors ' +
                  (checked ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-slate-300/80 bg-white text-slate-700 hover:bg-slate-50')}>
                  <input type="checkbox" checked={checked} onChange={function (e) { onChange(e.target.checked) }}
                    className="w-4 h-4 shrink-0 rounded border-slate-300 accent-indigo-600" />
                  <span className="text-[13.5px] font-semibold truncate">{title}</span>
                </label>
              )
            }
            function closeEdit() { setEditing(null); setDeptCatFilter('') }
            // The edit form opens as a pop-up over the page; the detail card
            // underneath keeps showing the department as it is.
            return (
              <Modal open={isEditing} onClose={closeEdit} wide
                title={'Edit department: ' + dept.name}
                subtitle="Name, visibility and the inventory categories it uses."
                leading={<span className="shrink-0 w-9 h-9 rounded-lg bg-indigo-600 text-white flex items-center justify-center text-[12px] font-bold">{initials(dept.name)}</span>}>
              <div className="space-y-5">
                <div className="flex flex-wrap items-end gap-3">
                  <div className="w-full sm:w-72">
                    <label className={LABEL}>Department name</label>
                    <input type="text" value={editVal} onChange={function (e) { setEditVal(e.target.value) }}
                      className={INPUT + ' w-full'} autoFocus
                      onKeyDown={function (e) { if (e.key === 'Enter') saveEditDept(dept); if (e.key === 'Escape') closeEdit() }} />
                  </div>
                  <div className="min-w-0">
                    <p className={LABEL}>Settings</p>
                    <div className="flex flex-wrap gap-2">
                      {optionCard(editDeptHideFromLists, setEditDeptHideFromLists, 'Hide from lists',
                        'Not shown in dropdowns or allocation. Still visible in admin reports.')}
                      {optionCard(editDeptIsDefault, setEditDeptIsDefault, '★ Default for Inventory master',
                        'Inventory items page opens filtered to this department.')}
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 overflow-hidden">
                  <div className="flex flex-wrap items-center gap-3 px-4 py-3 bg-slate-50/80 border-b border-slate-200">
                    <div className="flex items-center gap-2 mr-auto">
                      <span className="text-[14px] font-semibold text-slate-800">Inventory categories</span>
                      <span className="h-6 px-2 inline-flex items-center rounded-full bg-indigo-100 text-[12px] font-semibold text-indigo-700 tabular-nums">
                        {selCount} of {approved.length} selected
                      </span>
                    </div>
                    <div className="relative w-full sm:w-56">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"><Icon name="search" size={14} /></span>
                      <input type="text" value={deptCatFilter} onChange={function (e) { setDeptCatFilter(e.target.value) }}
                        placeholder="Filter categories..." className={INPUT_SM + ' w-full pl-8'} />
                    </div>
                    <button type="button" className={BTN_GHOST + ' disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-white'}
                      disabled={allShownSel}
                      onClick={function () { setEditDeptCats(function (prev) { return prev.concat(shownIds.filter(function (id) { return prev.indexOf(id) === -1 })) }) }}>
                      Select all
                    </button>
                    <button type="button" className={BTN_GHOST + ' disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-white'}
                      disabled={noneShownSel}
                      onClick={function () { setEditDeptCats(function (prev) { return prev.filter(function (id) { return shownIds.indexOf(id) === -1 }) }) }}>
                      Clear
                    </button>
                  </div>
                  {shown.length === 0 ? (
                    <p className="px-4 py-8 text-center text-[13px] text-slate-400">No categories match</p>
                  ) : (
                    <div className="p-3 grid gap-1 grid-cols-1 sm:grid-cols-2 md:grid-cols-3 max-h-[45vh] overflow-y-auto">
                      {shown.map(function (cat) {
                        var checked = editDeptCats.includes(cat.id)
                        return (
                          <label key={cat.id} className={'flex items-center gap-2.5 h-9 px-2.5 rounded-lg cursor-pointer text-[13px] transition-colors ' +
                            (checked ? 'bg-indigo-50 text-indigo-800 font-semibold' : 'text-slate-700 hover:bg-slate-50')}>
                            <input type="checkbox" checked={checked}
                              onChange={function () {
                                setEditDeptCats(function (prev) {
                                  return checked ? prev.filter(function (id) { return id !== cat.id }) : prev.concat([cat.id])
                                })
                              }}
                              className="w-4 h-4 shrink-0 rounded border-slate-300 accent-indigo-600" />
                            <span className="truncate" title={cat.name}>{cat.name}</span>
                          </label>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
                  <button type="button" onClick={closeEdit} className={BTN_GHOST + ' h-10'}>Cancel</button>
                  <button type="button" onClick={function () { saveEditDept(dept); setDeptCatFilter('') }} disabled={!editVal.trim()} className={BTN_PRIMARY}>
                    <Icon name="check" size={15} />Save changes
                  </button>
                </div>
              </div>
              </Modal>
            )
          })()}
          {detailHeader(
            initials(dept.name), dept.name, dept.active,
            <>
              {dept.hide_from_lists && <span className="h-6 px-2 inline-flex items-center rounded-full text-[12px] font-semibold bg-amber-50 text-amber-700 ring-1 ring-inset ring-amber-600/20" title="Hidden from lookup lists; visible in admin reports">Hidden</span>}
              {dept.is_inventory_default && <span className="h-6 px-2 inline-flex items-center rounded-full text-[12px] font-semibold bg-yellow-50 text-yellow-800 ring-1 ring-inset ring-yellow-600/20" title="Default department for Inventory master — filters AdminItems on load">★ Inventory Default</span>}
            </>,
            (function () {
              var onN = deptSubDepts.filter(function (sd) { return sd.active }).length
              var bits = [deptSubDepts.length + ' sub-department' + (deptSubDepts.length !== 1 ? 's' : ''), onN + ' on']
              if (deptSubDepts.length - onN > 0) bits.push((deptSubDepts.length - onN) + ' off')
              if (deptCatNames.length > 0) bits.push('Categories: ' + deptCatNames.join(', '))
              return bits.join('  ·  ')
            })(),
            headerActions(
              function () { setEditing('dept-' + dept.id); setEditVal(dept.name); setEditDeptCats(dept.category_ids || []); setEditDeptHideFromLists(!!dept.hide_from_lists); setEditDeptIsDefault(!!dept.is_inventory_default) },
              dept.active,
              function () { toggleDepartment(dept) },
              function () { deleteDepartment(dept) }
            )
          )}
        </div>

        {sectionBar('Sub-departments', deptSubDepts.length,
          <div className="flex gap-2 w-full sm:w-auto">
            {showCode && <input type="text" value={newSubDeptCode[dept.id] || ''}
              onChange={function (e) { setNewSubDeptCode(function (prev) { return Object.assign({}, prev, { [dept.id]: e.target.value }) }) }}
              placeholder="Code"
              className={INPUT_SM + ' w-20 uppercase font-semibold tracking-wide'} />}
            <input type="text" value={newSubDept[dept.id] || ''}
              onChange={function (e) { setNewSubDept(function (prev) { return Object.assign({}, prev, { [dept.id]: e.target.value }) }) }}
              placeholder="New sub-department name"
              className={INPUT_SM + ' flex-1 sm:w-64 min-w-0'}
              onKeyDown={function (e) { if (e.key === 'Enter') { e.preventDefault(); addSubDepartment(dept.id) } }} />
            <button onClick={function () { addSubDepartment(dept.id) }}
              disabled={!(newSubDept[dept.id] || '').trim() || saving}
              className={BTN_PRIMARY_SM}><Icon name="plus" size={14} />Add</button>
          </div>
        )}

        {(function () {
          // Sub-department edit pop-up, opened by the pencil on a row.
          var esd = editingSubDept && editingSubDept.department_id === dept.id ? editingSubDept : null
          var deptCatIds = dept.category_ids || []
          var deptCats = categories.filter(function (c) { return deptCatIds.includes(c.id) && c.status === 'approved' })
          var deptCatIdList = deptCats.map(function (c) { return c.id })
          function closeSd() { setEditingSubDept(null) }
          return (
            <Modal open={!!esd} onClose={closeSd} wide
              title={'Edit sub-department' + (esd ? ': ' + esd.name : '')}
              subtitle={'In ' + dept.name + ' · name and the categories it handles.'}>
              <div className="space-y-5">
                <div className="flex flex-wrap items-end gap-3">
                  {showCode && (
                    <div className="w-28">
                      <label className={LABEL}>Code</label>
                      <input type="text" value={editSubDeptCode} onChange={function (e) { setEditSubDeptCode(e.target.value) }}
                        placeholder="e.g. KIT" className={INPUT + ' w-full uppercase font-semibold tracking-wide'} />
                    </div>
                  )}
                  <div className="flex-1 min-w-56">
                    <label className={LABEL}>Sub-department name</label>
                    <input type="text" value={editSubDeptName} onChange={function (e) { setEditSubDeptName(e.target.value) }}
                      className={INPUT + ' w-full'} autoFocus
                      onKeyDown={function (e) { if (e.key === 'Enter') saveEditSubDept(); if (e.key === 'Escape') closeSd() }} />
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 overflow-hidden">
                  <div className="flex flex-wrap items-center gap-3 px-4 py-3 bg-slate-50/80 border-b border-slate-200">
                    <div className="flex items-center gap-2 mr-auto">
                      <span className="text-[14px] font-semibold text-slate-800">Categories</span>
                      {deptCats.length > 0 && (
                        <span className="h-6 px-2 inline-flex items-center rounded-full bg-indigo-100 text-[12px] font-semibold text-indigo-700 tabular-nums">
                          {editSubDeptCatIds.filter(function (id) { return deptCatIdList.indexOf(id) !== -1 }).length} of {deptCats.length} selected
                        </span>
                      )}
                    </div>
                    {deptCats.length > 0 && (
                      <>
                        <button type="button" className={BTN_GHOST}
                          onClick={function () { setEditSubDeptCatIds(function (prev) { return prev.concat(deptCatIdList.filter(function (id) { return prev.indexOf(id) === -1 })) }) }}>
                          Select all
                        </button>
                        <button type="button" className={BTN_GHOST}
                          onClick={function () { setEditSubDeptCatIds(function (prev) { return prev.filter(function (id) { return deptCatIdList.indexOf(id) === -1 }) }) }}>
                          Clear
                        </button>
                      </>
                    )}
                  </div>
                  {deptCats.length === 0 ? (
                    <div className="px-4 py-8 text-center">
                      <p className="text-[13.5px] font-semibold text-slate-600">No categories tagged to {dept.name}</p>
                      <p className="mt-1 text-[12.5px] text-slate-400">Tick inventory categories in <b className="font-semibold text-slate-500">Edit department</b> first, then assign them here.</p>
                    </div>
                  ) : (
                    <div className="p-3 grid gap-1 grid-cols-1 sm:grid-cols-2 md:grid-cols-3 max-h-[45vh] overflow-y-auto">
                      {deptCats.map(function (cat) {
                        var checked = editSubDeptCatIds.includes(cat.id)
                        return (
                          <label key={cat.id} className={'flex items-center gap-2.5 h-9 px-2.5 rounded-lg cursor-pointer text-[13px] transition-colors ' +
                            (checked ? 'bg-indigo-50 text-indigo-800 font-semibold' : 'text-slate-700 hover:bg-slate-50')}>
                            <input type="checkbox" checked={checked}
                              onChange={function () {
                                setEditSubDeptCatIds(function (prev) {
                                  return checked ? prev.filter(function (id) { return id !== cat.id }) : prev.concat([cat.id])
                                })
                              }}
                              className="w-4 h-4 shrink-0 rounded border-slate-300 accent-indigo-600" />
                            <span className="truncate" title={cat.name}>{cat.name}</span>
                          </label>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
                  <button type="button" onClick={closeSd} className={BTN_GHOST + ' h-10'}>Cancel</button>
                  <button type="button" onClick={saveEditSubDept} disabled={saving || !editSubDeptName.trim()} className={BTN_PRIMARY}>
                    <Icon name="check" size={15} />{saving ? 'Saving...' : 'Save changes'}
                  </button>
                </div>
              </div>
            </Modal>
          )
        })()}

        {deptSubDepts.length === 0 ? (
          <p className="px-5 pb-6 pt-1 text-[13px] text-slate-400">No sub-departments yet — add the first one above.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[440px] text-left">
              <thead>
                <tr className="bg-slate-50 border-y border-slate-200">
                  {showCode && <th className={TH + ' w-28'}>Code</th>}
                  <th className={TH + (anyCats ? ' w-1/4' : ' w-1/2')}>Name</th>
                  {anyCats && <th className={TH}>Categories</th>}
                  <th className={TH + ' w-32'}>Status</th>
                  <th className={TH + ' w-24 text-right'}></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {deptSubDepts.map(function (sd) {
                  var sdCats = categories.filter(function (c) { return c.sub_department_id === sd.id })
                  return (
                    <tr key={sd.id} className="hover:bg-slate-50/70 transition-colors">
                      {showCode && <td className={TD}><div className="flex items-center min-h-9 gap-0.5 ">{codeChip(sd.code)}</div></td>}
                      <td className={TD}><div className="flex items-center min-h-9 gap-0.5 ">
                        <span className={'text-[14px] font-semibold ' + (sd.active ? 'text-slate-900' : 'text-slate-400')}>{sd.name}</span>
                      </div></td>
                      {anyCats && (
                        <td className={TD + ' py-2'}><div className="flex flex-wrap items-center min-h-9 gap-1.5">
                          {sdCats.length > 0
                            ? sdCats.map(function (c) {
                              return <span key={c.id} className="inline-flex items-center h-6 px-2 rounded-md bg-slate-100 text-[12px] font-medium text-slate-600 whitespace-nowrap">{c.name}</span>
                            })
                            : <span className="text-slate-300">—</span>}
                        </div></td>
                      )}
                      <td className={TD}><div className="flex items-center min-h-9 gap-0.5 ">{switchToggle(sd.active, function () { toggleSubDepartment(sd) })}</div></td>
                      <td className={TD + ' text-right whitespace-nowrap'}><div className="flex items-center min-h-9 gap-0.5 justify-end">
                        {iconBtn('edit', 'Edit', function () { openEditSubDept(sd) })}
                        {iconBtn('trash', 'Delete', function () { deleteSubDepartment(sd) }, true)}
                      </div></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )
  }

  function renderVenuePanel(v) {
    var vSubs = subVenues.filter(function (sv) { return sv.venue_id === v.id })
    return (
      <div className={CARD + ' overflow-hidden'}>
        <div className="p-5">
          <Modal open={editing === 'ven-' + v.id} onClose={function () { setEditing(null) }}
            title={'Edit venue: ' + venueLabel(v.name)} subtitle="Short code and the venue's name.">
            <div className="space-y-5">
              {error && <p className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-[13px] text-rose-700">{error}</p>}
              <div className="flex gap-3">
                <div className="w-28 shrink-0">
                  <label className={LABEL}>Code</label>
                  <input type="text" value={editVal} onChange={function (e) { setEditVal(e.target.value.toUpperCase()) }}
                    placeholder="e.g. KTM" className={INPUT + ' w-full uppercase font-semibold tracking-wide'} />
                </div>
                <div className="flex-1 min-w-0">
                  <label className={LABEL}>Venue name</label>
                  <input type="text" value={editVal2} onChange={function (e) { setEditVal2(e.target.value) }} autoFocus
                    className={INPUT + ' w-full'}
                    onKeyDown={function (e) { if (e.key === 'Enter') saveEditVenue(v); if (e.key === 'Escape') setEditing(null) }} />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
                <button type="button" onClick={function () { setEditing(null) }} className={BTN_GHOST + ' h-10'}>Cancel</button>
                <button type="button" onClick={function () { saveEditVenue(v) }} disabled={!editVal.trim() || !editVal2.trim()} className={BTN_PRIMARY}>
                  <Icon name="check" size={15} />Save changes
                </button>
              </div>
            </div>
          </Modal>
          {detailHeader(
            v.code, venueLabel(v.name), v.active, null,
            (function () {
              var onN = vSubs.filter(function (sv) { return sv.active }).length
              if (vSubs.length === 0) return 'Code ' + v.code + '  ·  No sub-venues yet'
              return ['Code ' + v.code, vSubs.length + ' sub-venue' + (vSubs.length !== 1 ? 's' : ''), onN + ' on'].join('  ·  ')
            })(),
            headerActions(
              function () { setError(''); setEditing('ven-' + v.id); setEditVal(v.code); setEditVal2(v.name) },
              v.active,
              function () { toggleVenue(v) },
              function () { deleteVenue(v) }
            )
          )}
        </div>

        {sectionBar('Sub-venues', vSubs.length,
          <div className="flex gap-2 w-full sm:w-auto">
            <input type="text" value={newSubVenue[v.id] || ''}
              onChange={function (e) { setNewSubVenue(function (prev) { return Object.assign({}, prev, { [v.id]: e.target.value }) }) }}
              placeholder="New sub-venue name"
              className={INPUT_SM + ' flex-1 sm:w-72 min-w-0'}
              onKeyDown={function (e) { if (e.key === 'Enter') { e.preventDefault(); addSubVenue(v.id) } }} />
            <button type="button" onClick={function () { addSubVenue(v.id) }}
              disabled={!(newSubVenue[v.id] || '').trim() || saving}
              className={BTN_PRIMARY_SM}><Icon name="plus" size={14} />Add</button>
          </div>
        )}

        {vSubs.length === 0 ? (
          <div className="mx-5 mb-5 mt-1 flex items-center gap-3 px-4 py-4 rounded-xl border border-dashed border-slate-200 bg-slate-50/60">
            <span className="shrink-0 w-9 h-9 rounded-lg bg-white ring-1 ring-slate-200 flex items-center justify-center text-slate-400"><Icon name="mapPin" size={16} /></span>
            <div>
              <p className="text-[13.5px] font-semibold text-slate-700">No sub-venues yet</p>
              <p className="text-[12.5px] text-slate-500">Halls, lawns or rooms inside this venue. Type a name above and press Add.</p>
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[420px] text-left">
              <thead>
                <tr className="bg-slate-50 border-y border-slate-200">
                  <th className={TH + ' w-1/2'}>Name</th>
                  <th className={TH + ' w-32'}>Status</th>
                  <th className={TH + ' w-16 text-right'}></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {vSubs.map(function (sv) {
                  return (
                    <tr key={sv.id} className="hover:bg-slate-50/70 transition-colors">
                      <td className={TD}><div className="flex items-center min-h-9 gap-0.5 ">
                        <span className={'inline-flex items-center gap-2 text-[14px] font-semibold ' + (sv.active ? 'text-slate-900' : 'text-slate-400')}>
                          <Icon name="mapPin" size={14} className="text-slate-400" />{sv.name}
                        </span>
                      </div></td>
                      <td className={TD}><div className="flex items-center min-h-9 gap-0.5 ">{switchToggle(sv.active, function () { toggleSubVenue(sv) })}</div></td>
                      <td className={TD + ' text-right'}><div className="flex items-center min-h-9 gap-0.5 justify-end">{iconBtn('trash', 'Delete', function () { deleteSubVenue(sv) }, true)}</div></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {/* Tabs */}
      <div className="min-w-0">
        <div className="flex w-fit max-w-full gap-1 p-1 bg-slate-200/60 rounded-xl overflow-x-auto">
          {['departments', 'categories', 'venues', 'income_types'].map(function (t) {
            var labels = { departments: 'Departments', categories: 'Categories', venues: 'Venues', income_types: 'Income Types' }
            var icons = { departments: 'building', categories: 'tag', venues: 'mapPin', income_types: 'wallet' }
            var counts = { departments: departments.length, categories: categories.length, venues: venues.length, income_types: incomeTypes.length }
            var on = tab === t
            return (
              <button
                key={t}
                onClick={function () { setTab(t); setError(''); setEditing(null) }}
                className={'inline-flex items-center gap-2 whitespace-nowrap h-9 px-4 rounded-lg text-[13.5px] font-semibold transition-all ' +
                  (on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800')}
              >
                <Icon name={icons[t]} size={15} className={on ? 'text-indigo-600' : 'text-slate-400'} />
                {labels[t]}
                <span className={'h-5 min-w-5 px-1.5 inline-flex items-center justify-center rounded-full text-[11.5px] tabular-nums ' + (on ? 'bg-indigo-50 text-indigo-700' : 'bg-white/70 text-slate-500')}>{counts[t]}</span>
              </button>
            )
          })}
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 text-[13px] text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-4 py-3">
          <Icon name="alert" size={16} className="shrink-0 mt-0.5" />
          {error}
        </div>
      )}

      {/* ═══ DEPARTMENTS ═══ */}
      {tab === 'departments' && (function () {
        var list = departments.filter(function (dept) {
          return !deptSearch || dept.name.toLowerCase().includes(deptSearch.toLowerCase())
        })
        var sel = departments.find(function (d) { return d.id === selDeptId }) || list[0] || departments[0]
        return (
          <div className="space-y-5">
            {masterPanel({
              title: 'Departments', total: departments.length,
              search: deptSearch, setSearch: setDeptSearch, searchPlaceholder: 'Search departments...',
              rows: list.map(function (d) {
                var n = subDepartments.filter(function (sd) { return sd.department_id === d.id }).length
                return {
                  key: d.id, title: d.name, active: d.active, count: n,
                  sub: n + ' sub-department' + (n !== 1 ? 's' : ''),
                  tag: d.hide_from_lists ? <span className="shrink-0 h-5 px-1.5 inline-flex items-center rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700">Hidden</span> : null,
                }
              }),
              selKey: sel && sel.id,
              onPick: function (k) { setSelDeptId(k); setEditing(null); setEditingSubDept(null) },
              footer: addOpen !== 'dept' ? (
                <button type="button" onClick={function () { setAddOpen('dept') }} className={BTN_PRIMARY + ' w-full sm:w-auto'}>
                  <Icon name="plus" size={15} />Add Department
                </button>
              ) : (
                <form onSubmit={function (e) { addDepartment(e) }} className="flex gap-2 sm:w-80">
                  <input type="text" autoFocus value={newDept} onChange={function (e) { setNewDept(e.target.value) }}
                    onKeyDown={function (e) { if (e.key === 'Escape') { setAddOpen(null); setNewDept('') } }}
                    placeholder="New department name"
                    className={INPUT_SM + ' flex-1 min-w-0'} />
                  <button type="submit" disabled={saving || !newDept.trim()} className={BTN_PRIMARY_SM}>Add</button>
                  <button type="button" onClick={function () { setAddOpen(null); setNewDept('') }} aria-label="Cancel"
                    className="inline-flex items-center justify-center w-9 h-9 rounded-lg text-slate-500 hover:bg-slate-100"><Icon name="close" size={15} /></button>
                </form>
              ),
            })}
            <div className="min-w-0">
              {sel ? renderDeptPanel(sel) : emptyState('building', 'No departments yet', 'Add your first department using the button above.')}
            </div>
          </div>
        )
      })()}

      {/* ═══ CATEGORIES + SUB-CATEGORIES ═══ */}
      {tab === 'categories' && (function () {
        var searchLower = catSearch.toLowerCase()
        var searchedCats = categories.filter(function (cat) {
          return !catSearch || cat.name.toLowerCase().includes(searchLower) || (cat.code || '').toLowerCase().includes(searchLower)
        })
        // Asset = consumable explicitly false; anything else counts as consumable.
        var typeCounts = { '': searchedCats.length, consumable: 0, asset: 0 }
        searchedCats.forEach(function (cat) { typeCounts[cat.consumable === false ? 'asset' : 'consumable']++ })
        var matchingCats = searchedCats.filter(function (cat) {
          if (!catType) return true
          return catType === 'asset' ? cat.consumable === false : cat.consumable !== false
        })
        // Type filter lives in the table's TYPE header: a styled label with a
        // transparent native <SmartSelect> over it, so it opens the OS picker.
        var typeLabels = { '': 'All types', consumable: 'Consumable', asset: 'Asset' }
        var typeSelect = (
          <SmartSelect value={catType} onChange={function (e) { setCatType(e.target.value) }} aria-label="Filter by type"
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer">
            {['', 'consumable', 'asset'].map(function (k) {
              return <option key={k || 'all'} value={k}>{typeLabels[k]} ({typeCounts[k]})</option>
            })}
          </SmartSelect>
        )
        var typeHeader = !catType ? (
          <div className="relative inline-flex items-center gap-1 h-7 -ml-2 px-2 rounded-md hover:bg-slate-200/70 transition-colors">
            <span>Type</span>
            <Icon name="chevronDown" size={12} />
            {typeSelect}
          </div>
        ) : (
          // Active filter: a soft pill in normal case with the type's own
          // dot, its count, and an x that clears it.
          <div className="inline-flex items-center h-7 -ml-1 rounded-full bg-white ring-1 ring-inset ring-indigo-300 shadow-xs normal-case tracking-normal">
            <div className="relative inline-flex items-center gap-1.5 h-full pl-2.5 pr-1.5 rounded-l-full hover:bg-indigo-50 transition-colors">
              <span className={'w-2 h-2 rounded-full ' + (catType === 'asset' ? 'bg-blue-500' : 'bg-slate-400')} />
              <span className="text-[12.5px] font-semibold text-slate-800">{typeLabels[catType]}</span>
              <span className="text-[11.5px] font-semibold text-indigo-600 tabular-nums">{typeCounts[catType]}</span>
              <Icon name="chevronDown" size={12} className="text-slate-400" />
              {typeSelect}
            </div>
            <button type="button" onClick={function () { setCatType('') }} aria-label="Clear type filter" title="Clear filter"
              className="inline-flex items-center justify-center w-5 h-5 mr-1 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors">
              <Icon name="close" size={11} />
            </button>
          </div>
        )
        var byDept = {}
        matchingCats.forEach(function (cat) {
          var sd = subDepartments.find(function (s) { return s.id === cat.sub_department_id })
          var key = sd ? String(sd.department_id) : '__unassigned'
          if (!byDept[key]) byDept[key] = []
          byDept[key].push(cat)
        })
        var deptGroups = departments.filter(function (d) { return byDept[String(d.id)] }).map(function (d) {
          return { key: 'd' + d.id, deptName: d.name, cats: byDept[String(d.id)].slice().sort(function (a, b) { return a.name.localeCompare(b.name) }) }
        })
        if (byDept.__unassigned) {
          deptGroups.push({ key: 'unassigned', deptName: 'Unassigned', cats: byDept.__unassigned.slice().sort(function (a, b) { return a.name.localeCompare(b.name) }) })
        }
        var g = deptGroups.find(function (x) { return x.key === selCatGroup }) || deptGroups[0]
        // Grouped by ALL categories (not the searched ones), so typing in the
        // search never flips the layout. With one group only there is nothing
        // to pick: no tile row, and search + buttons sit in the table's header.
        var allGroupKeys = {}
        categories.forEach(function (cat) {
          var sd = subDepartments.find(function (s) { return s.id === cat.sub_department_id })
          allGroupKeys[sd ? String(sd.department_id) : '__unassigned'] = true
        })
        var singleKeys = Object.keys(allGroupKeys)
        var singleCat = singleKeys.length <= 1
        var singleName = singleKeys[0] === '__unassigned' ? 'Unassigned'
          : ((departments.find(function (d) { return String(d.id) === singleKeys[0] }) || {}).name || 'Categories')
        var gg = g || { key: 'none', deptName: singleCat ? singleName : 'No matches', cats: [] }
        var catTools = (
          <div className="flex flex-wrap gap-2">
            {canExport && (
              <button type="button" onClick={exportCSV} className={BTN_GHOST + ' h-10'}>
                <Icon name="download" size={14} />Export CSV
              </button>
            )}
            <label className={BTN_GHOST + ' h-10 cursor-pointer'}>
              <Icon name="fileText" size={14} />Import CSV
              <input type="file" accept=".csv" onChange={importCSV} className="hidden" />
            </label>
            <button type="button" onClick={function () { setError(''); setCatAddOpen(true) }} className={BTN_PRIMARY}>
              <Icon name="plus" size={15} />Add Category
            </button>
          </div>
        )
        function closeCatAdd() { setCatAddOpen(false); setNewCat(''); setNewCatCode(''); setNewCatSubDept('') }

        return (
          <div className="space-y-4">
            <Modal open={catAddOpen} onClose={closeCatAdd}
              title="Add category"
              subtitle="Give it a short code and, if it belongs to one, a sub-department.">
              <form onSubmit={addCategory} className="space-y-4">
                {error && <p className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-[13px] text-rose-700">{error}</p>}
                <div className="flex gap-3">
                  <div className="w-32 shrink-0">
                    <label className={LABEL}>Code</label>
                    <input type="text" value={newCatCode} onChange={function (e) { setNewCatCode(e.target.value.toUpperCase()) }}
                      placeholder="e.g. LGT" className={INPUT + ' w-full uppercase font-semibold tracking-wide'} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <label className={LABEL}>Category name <span className="text-rose-500">*</span></label>
                    <input type="text" value={newCat} onChange={function (e) { setNewCat(e.target.value) }} autoFocus
                      placeholder="e.g. Lighting" className={INPUT + ' w-full'} />
                  </div>
                </div>
                {subDepartments.length > 0 && (
                  <div>
                    <label className={LABEL}>Sub-department <span className="font-normal text-slate-400">(optional)</span></label>
                    <SmartSelect value={newCatSubDept} onChange={function (e) { setNewCatSubDept(e.target.value) }}
                      className={INPUT + ' w-full'}>
                      <option value="">No sub-department</option>
                      {subDepartments.filter(function (sd) { return sd.active }).map(function (sd) {
                        var dept = departments.find(function (d) { return d.id === sd.department_id })
                        return <option key={sd.id} value={sd.id}>{dept?.name ? dept.name + ' → ' : ''}{sd.name}</option>
                      })}
                    </SmartSelect>
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
                  <button type="button" onClick={closeCatAdd} className={BTN_GHOST + ' h-10'}>Cancel</button>
                  <button type="submit" disabled={saving || !newCat.trim()} className={BTN_PRIMARY}>
                    <Icon name="plus" size={15} />{saving ? 'Adding...' : 'Add category'}
                  </button>
                </div>
              </form>
            </Modal>

            {importSummary && (
              <div className="bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-[13px]">
                <div className="text-slate-700">
                  <span className="font-semibold text-indigo-700">Import done:</span>
                  <span className="ml-2">{importSummary.created} created</span>
                  <span className="ml-2">· {importSummary.updated} updated</span>
                  {importSummary.unchanged > 0 && <span className="ml-2 text-slate-500">· {importSummary.unchanged} unchanged</span>}
                  <span className="ml-2">· {importSummary.subsCreated} sub-cats</span>
                  {importSummary.skipped > 0 && <span className="ml-2 text-amber-700 font-semibold">· {importSummary.skipped} skipped</span>}
                </div>
                <div className="flex items-center gap-2">
                  {importSummary.skippedRows && importSummary.skippedRows.length > 0 && (
                    <button onClick={downloadSkippedCsv} className={BTN_GHOST}>
                      Download skipped/warnings CSV
                    </button>
                  )}
                  {iconBtn('close', 'Close', function () { setImportSummary(null) })}
                </div>
              </div>
            )}

            {categories.length === 0 ? (
              <div className="space-y-4">
                <div className="flex justify-end">{catTools}</div>
                {emptyState('tag', 'No categories yet', 'Use “Add Category” to create the first one.')}
              </div>
            ) : (
              <div className="space-y-5">
                {!singleCat && masterPanel({
                  title: 'By department', total: categories.length,
                  search: catSearch, setSearch: setCatSearch, searchPlaceholder: 'Search categories...',
                  rows: deptGroups.map(function (x) {
                    return { key: x.key, title: x.deptName, active: true, count: x.cats.length, sub: x.cats.length + ' categor' + (x.cats.length === 1 ? 'y' : 'ies') }
                  }),
                  selKey: g && g.key,
                  onPick: function (k) { setSelCatGroup(k) },
                  footer: catTools,
                })}
                <div className="min-w-0">
                  {!g && !singleCat && !catType ? emptyState('search', 'No matches', 'Try a different search.') : (
                    <div className={CARD + ' overflow-hidden'}>
                      <div className="p-5 flex flex-wrap items-center gap-3">
                        <div className="flex items-center gap-3.5 mr-auto">
                          <span className="shrink-0 w-12 h-12 rounded-xl flex items-center justify-center text-[14px] font-bold bg-indigo-600 text-white shadow-sm shadow-indigo-600/30">{initials(gg.deptName)}</span>
                          <div>
                            <h2 className="font-display text-[20px] leading-tight font-bold tracking-[-0.01em] text-slate-900">{gg.deptName}</h2>
                            <p className="mt-1 text-[13px] text-slate-500">{gg.cats.length} categor{gg.cats.length === 1 ? 'y' : 'ies'}{(catSearch || catType) && singleCat ? ' matching' : ''}</p>
                          </div>
                        </div>
                        {singleCat && (
                          <>
                            <div className="w-full sm:w-64">{searchBox(catSearch, setCatSearch, 'Search categories...')}</div>
                            {catTools}
                          </>
                        )}
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[680px] text-left">
                          <thead>
                            <tr className="bg-slate-50 border-y border-slate-200">
                              <th className={TH}>Category</th>
                              <th className={TH + ' w-[24%]'}>Sub-department</th>
                              <th className={TH + ' w-32 text-center'}>Sub-categories</th>
                              <th className={TH + ' w-28 text-center'}>Dimensions</th>
                              <th className={TH + ' w-36'}>{typeHeader}</th>
                              <th className={TH + ' w-24 text-right'}><span className="sr-only">Actions</span></th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {gg.cats.map(function (cat) {
                              var subCount = subCategories.filter(function (s) { return s.category_id === cat.id }).length
                              var dims = cat.dimension_fields || []
                              var sd = subDepartments.find(function (s) { return s.id === cat.sub_department_id })
                              return (
                                <tr key={cat.id} className="group hover:bg-slate-50/70 transition-colors">
                                  <td className={TD + ' py-2'}><div className="flex items-center min-h-9 gap-3">
                                    <span className={'shrink-0 min-w-10 h-6 px-1.5 inline-flex items-center justify-center rounded-md text-[11px] font-semibold tracking-[0.03em] ' + codeTone(cat.code)}>{cat.code || '—'}</span>
                                    <span className="min-w-0">
                                      <span className="block text-[14px] font-bold text-slate-900 leading-snug group-hover:text-indigo-700 transition-colors">{cat.name}</span>
                                      {(subCount > 0 || dims.length > 0) && (
                                        <span className="block text-[12px] font-medium text-slate-500 leading-snug">
                                          {subCount > 0 ? subCount + ' sub-categor' + (subCount === 1 ? 'y' : 'ies') : ''}
                                          {subCount > 0 && dims.length > 0 ? ' · ' : ''}
                                          {dims.length > 0 ? dims.map(function (d) { return d.name }).join(', ') : ''}
                                        </span>
                                      )}
                                    </span>
                                  </div></td>
                                  <td className={TD}><div className="flex items-center min-h-9 gap-2">
                                    {sd
                                      ? <><span className="w-1.5 h-1.5 rounded-full bg-slate-300 shrink-0" /><span className="text-[13px] text-slate-600">{sd.name}</span></>
                                      : <span className="text-[13px] text-slate-300">Not set</span>}
                                  </div></td>
                                  <td className={TD}><div className="flex items-center min-h-9 justify-center">
                                    {subCount > 0
                                      ? <span className="min-w-8 h-6 px-2 inline-flex items-center justify-center rounded-md bg-slate-100 text-[12.5px] font-semibold text-slate-700 tabular-nums">{subCount}</span>
                                      : <span className="text-slate-300">—</span>}
                                  </div></td>
                                  <td className={TD}><div className="flex items-center min-h-9 justify-center">
                                    {dims.length > 0
                                      ? <span title={dims.map(function (d) { return d.name }).join(', ')} className="min-w-8 h-6 px-2 inline-flex items-center justify-center rounded-md bg-slate-100 text-[12.5px] font-semibold text-slate-700 tabular-nums">{dims.length}</span>
                                      : <span className="text-slate-300">—</span>}
                                  </div></td>
                                  <td className={TD}><div className="flex items-center min-h-9">
                                    <span className={'h-6 pl-2 pr-2.5 inline-flex items-center gap-1.5 rounded-full text-[12px] font-semibold ' +
                                      (cat.consumable === false ? 'bg-blue-50 text-blue-700 ring-1 ring-inset ring-blue-600/20' : 'bg-slate-100 text-slate-600 ring-1 ring-inset ring-slate-300/60')}>
                                      <span className={'w-1.5 h-1.5 rounded-full ' + (cat.consumable === false ? 'bg-blue-500' : 'bg-slate-400')} />
                                      {cat.consumable === false ? 'Asset' : 'Consumable'}
                                    </span>
                                  </div></td>
                                  <td className={TD + ' text-right whitespace-nowrap'}><div className="flex items-center min-h-9 gap-0.5 justify-end">
                                    {iconBtn('edit', 'Edit', function () { openEditCat(cat) })}
                                    {iconBtn('trash', 'Delete', function () { deleteCategory(cat) }, true)}
                                  </div></td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                        {gg.cats.length === 0 && <p className="px-5 py-8 text-center text-[13px] text-slate-400">No categories match{catSearch ? ' “' + catSearch + '”' : ''}{catType ? ' in ' + (catType === 'asset' ? 'Asset' : 'Consumable') : ''}</p>}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )
      })()}

      {/* ═══ VENUES ═══ */}
      {tab === 'venues' && (function () {
        var list = venues.filter(function (v) {
          return !venueSearch || v.name.toLowerCase().includes(venueSearch.toLowerCase()) || v.code.toLowerCase().includes(venueSearch.toLowerCase())
        })
        var sel = venues.find(function (v) { return v.id === selVenueId }) || list[0] || venues[0]
        return (
          <div className="space-y-5">
            {masterPanel({
              title: 'Venues', total: venues.length,
              search: venueSearch, setSearch: setVenueSearch, searchPlaceholder: 'Search venues...',
              rows: list.map(function (v) {
                var n = subVenues.filter(function (sv) { return sv.venue_id === v.id }).length
                return {
                  key: v.id, title: venueLabel(v.name), active: v.active, count: n,
                  sub: n > 0 ? n + ' sub-venue' + (n !== 1 ? 's' : '') : 'No sub-venues',
                  tag: v.code ? <span className="shrink-0 h-5 px-1.5 inline-flex items-center rounded bg-indigo-50 ring-1 ring-inset ring-indigo-600/15 text-[11px] font-extrabold tracking-[0.04em] text-indigo-700">{v.code}</span> : null,
                }
              }),
              selKey: sel && sel.id,
              onPick: function (k) { setSelVenueId(k); setEditing(null) },
              footer: addOpen !== 'venue' ? (
                <button type="button" onClick={function () { setAddOpen('venue') }} className={BTN_PRIMARY + ' w-full sm:w-auto'}>
                  <Icon name="plus" size={15} />Add Venue
                </button>
              ) : (
                <form onSubmit={function (e) { addVenue(e) }} className="flex gap-2 sm:w-96">
                  <input type="text" value={newVenueCode} onChange={function (e) { setNewVenueCode(e.target.value) }}
                    placeholder="Code"
                    className={INPUT_SM + ' w-16 uppercase font-semibold tracking-wide'} />
                  <input type="text" value={newVenueName} onChange={function (e) { setNewVenueName(e.target.value) }}
                    placeholder="Venue name"
                    className={INPUT_SM + ' flex-1 min-w-0'} />
                  <button type="submit" disabled={saving || !newVenueCode.trim() || !newVenueName.trim()} className={BTN_PRIMARY_SM}>Add</button>
                  <button type="button" onClick={function () { setAddOpen(null) }} aria-label="Cancel"
                    className="inline-flex items-center justify-center w-9 h-9 shrink-0 rounded-lg text-slate-500 hover:bg-slate-100"><Icon name="close" size={15} /></button>
                </form>
              ),
            })}
            <div className="min-w-0">
              {sel ? renderVenuePanel(sel) : emptyState('mapPin', 'No venues yet', 'Add your first venue using the button above.')}
            </div>
          </div>
        )
      })()}

      {tab === 'income_types' && (function () {
        // Most names start with a department prefix ("ADD-Furniture Income");
        // it's shown as a code chip so the actual name reads first.
        function splitName(name) {
          var m = /^([A-Za-z]{1,6})\s*-\s*(.+)$/.exec(name || '')
          return m ? { code: m[1].toUpperCase(), rest: m[2] } : { code: '', rest: name || '' }
        }
        var q = incomeTypeSearch.trim().toLowerCase()
        var searched = incomeTypes.filter(function (t) { return !q || t.name.toLowerCase().includes(q) })
        var onCount = searched.filter(function (t) { return t.active }).length
        var offCount = searched.length - onCount
        var shown = searched.filter(function (t) { return incStatus === 'all' || (incStatus === 'on' ? t.active : !t.active) })
        var activeTotal = incomeTypes.filter(function (t) { return t.active }).length
        var editingInc = typeof editing === 'string' && editing.indexOf('inc-') === 0
          ? incomeTypes.find(function (t) { return 'inc-' + t.id === editing }) : null
        function closeIncAdd() { setIncAddOpen(false); setNewIncomeType(''); setError('') }
        function closeIncEdit() { setEditing(null); setError('') }
        var segs = [
          { key: 'all', label: 'All', n: searched.length },
          { key: 'on', label: 'On', n: onCount },
          { key: 'off', label: 'Off', n: offCount },
        ]

        return (
          <div className={CARD + ' overflow-hidden'}>
            <Modal open={incAddOpen} onClose={closeIncAdd}
              title="Add income type"
              subtitle={'Shows up in Wallet > Collect > Other Income.'}>
              <form onSubmit={addIncomeType} className="space-y-4">
                {error && <p className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-[13px] text-rose-700">{error}</p>}
                <div>
                  <label className={LABEL}>Income type name <span className="text-rose-500">*</span></label>
                  <input type="text" value={newIncomeType} onChange={function (e) { setNewIncomeType(e.target.value) }} autoFocus
                    placeholder="e.g. ADD-Scrap Income" className={INPUT + ' w-full'} />
                  <p className="mt-1.5 text-[12px] text-slate-500">Start with the department code and a dash (e.g. <span className="font-semibold text-slate-700">CD-</span>) to group it.</p>
                </div>
                <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
                  <button type="button" onClick={closeIncAdd} className={BTN_GHOST + ' h-10'}>Cancel</button>
                  <button type="submit" disabled={saving || !newIncomeType.trim()} className={BTN_PRIMARY}>
                    <Icon name="plus" size={15} />{saving ? 'Adding...' : 'Add income type'}
                  </button>
                </div>
              </form>
            </Modal>

            <Modal open={!!editingInc} onClose={closeIncEdit} title="Edit income type">
              {editingInc && (
                <form onSubmit={function (e) { e.preventDefault(); saveEditIncomeType(editingInc) }} className="space-y-4">
                  {error && <p className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-[13px] text-rose-700">{error}</p>}
                  <div>
                    <label className={LABEL}>Income type name <span className="text-rose-500">*</span></label>
                    <input type="text" value={editVal} onChange={function (e) { setEditVal(e.target.value) }} autoFocus
                      className={INPUT + ' w-full'} />
                  </div>
                  <div className="flex justify-end gap-2 pt-4 border-t border-slate-100">
                    <button type="button" onClick={closeIncEdit} className={BTN_GHOST + ' h-10'}>Cancel</button>
                    <button type="submit" disabled={!editVal.trim()} className={BTN_PRIMARY}>Save changes</button>
                  </div>
                </form>
              )}
            </Modal>

            <div className="px-5 pt-5 pb-4 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="font-display text-[21px] leading-tight font-extrabold tracking-[-0.01em] text-slate-900">Income Types</h2>
                    <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{incomeTypes.length}</span>
                  </div>
                  <p className="mt-1 text-[13px] font-medium text-slate-500">
                    Shown in Wallet &gt; Collect &gt; Other Income · <span className="text-slate-700 font-semibold">{activeTotal} on</span>
                  </p>
                </div>
                <button onClick={function () { setError(''); setIncAddOpen(true) }} className={BTN_PRIMARY}>
                  <Icon name="plus" size={15} />Add income type
                </button>
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <div className="flex-1 min-w-0">{searchBox(incomeTypeSearch, setIncomeTypeSearch, 'Search income types...')}</div>
                <div className="inline-flex p-1 rounded-lg bg-slate-100 self-start sm:self-auto">
                  {segs.map(function (s) {
                    var on = incStatus === s.key
                    return (
                      <button key={s.key} onClick={function () { setIncStatus(s.key) }}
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

            {incomeTypes.length === 0 ? (
              <div className="px-5 pb-6">{emptyState('wallet', 'No income types yet', 'Add your first one using the button above.')}</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[480px] text-left">
                  <thead>
                    <tr className="bg-slate-50 border-y border-slate-200">
                      <th className={TH}>Income type</th>
                      <th className={TH + ' w-32'}>Status</th>
                      <th className={TH + ' w-24 text-right'}></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {shown.map(function (t) {
                      var p = splitName(t.name)
                      return (
                        <tr key={t.id} className={'transition-colors ' + (t.active ? 'hover:bg-slate-50/70' : 'bg-slate-50/40 hover:bg-slate-50')}>
                          <td className={TD}>
                            <div className="flex items-center min-h-10 gap-2.5 min-w-0">
                              <span className={'inline-flex items-center justify-center w-14 shrink-0 h-6 rounded-md text-[11.5px] font-extrabold tracking-[0.04em] ' +
                                (p.code ? (t.active ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-100' : 'bg-slate-100 text-slate-400') : 'bg-slate-50 text-slate-300')}>
                                {p.code || '—'}
                              </span>
                              <span className={'text-[14px] font-bold truncate ' + (t.active ? 'text-slate-900' : 'text-slate-400')} title={t.name}>{p.rest}</span>
                            </div>
                          </td>
                          <td className={TD}><div className="flex items-center min-h-10">{switchToggle(t.active, function () { toggleIncomeType(t) })}</div></td>
                          <td className={TD + ' text-right whitespace-nowrap'}><div className="flex items-center min-h-10 gap-0.5 justify-end">
                            {iconBtn('edit', 'Edit', function () { setError(''); setEditing('inc-' + t.id); setEditVal(t.name) })}
                            {iconBtn('trash', 'Delete', function () { deleteIncomeType(t) }, true)}
                          </div></td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                {shown.length === 0 && (
                  <p className="px-5 py-8 text-center text-[13px] font-medium text-slate-500">
                    No income types match{q ? ' "' + incomeTypeSearch.trim() + '"' : ''}{incStatus !== 'all' ? ' (' + incStatus + ')' : ''}.
                  </p>
                )}
              </div>
            )}
          </div>
        )
      })()}

      {/* ═══ EDIT CATEGORY MODAL ═══ */}
      <Modal open={!!editCat} onClose={function () { setEditCat(null) }} title="Edit category" subtitle={editCat?.name || ''} wide>
        {editCat && (function () {
          var SEC = 'rounded-xl border border-slate-200 bg-white'
          var SEC_HEAD = 'px-4 pt-3.5 pb-3 border-b border-slate-100'
          var SEC_TITLE = 'text-[14px] font-bold text-slate-900'
          var SEC_HINT = 'mt-0.5 text-[12.5px] text-slate-500'
          var LBL = 'block mb-1.5 text-[12px] font-bold text-slate-700'
          var INP = 'w-full h-10 px-3 rounded-lg border border-slate-300/80 bg-white text-[16px] sm:text-[14px] text-slate-900 placeholder:text-slate-400 shadow-xs focus:outline-none focus:ring-4 focus:ring-indigo-500/15 focus:border-indigo-500 transition'
          var SMALL_BTN = 'inline-flex items-center justify-center gap-1 h-10 px-3.5 rounded-lg text-[13px] font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed'
          var ICON_BTN = 'inline-flex items-center justify-center w-8 h-8 rounded-lg text-slate-400 transition-colors'
          var TYPE_META = {
            number: { label: 'Number', tone: 'bg-sky-50 text-sky-700' },
            text: { label: 'Text', tone: 'bg-emerald-50 text-emerald-700' },
            select: { label: 'Dropdown', tone: 'bg-violet-50 text-violet-700' },
          }
          var itemTypes = [
            { on: editCatConsumable, set: true, title: 'Consumable', desc: 'Stock is deducted when issued from requisitions', icon: 'refresh' },
            { on: !editCatConsumable, set: false, title: 'Asset', desc: 'Stock stays the same — items are relocated, not used up', icon: 'tag' },
          ]
          return (
          <form onSubmit={saveEditCat} className="space-y-4">
            {/* Basics */}
            <div className={SEC}>
              <div className={SEC_HEAD}>
                <div className={SEC_TITLE}>Basics</div>
              </div>
              <div className="p-4 grid gap-3 grid-cols-1 sm:grid-cols-[140px_minmax(0,1fr)_minmax(0,1fr)]">
                <div>
                  <label className={LBL}>Code</label>
                  <input type="text" value={editCatCode} onChange={function (e) { setEditCatCode(e.target.value.toUpperCase()) }}
                    placeholder="LGT" className={INP + ' uppercase font-semibold tracking-wide'} />
                </div>
                <div>
                  <label className={LBL}>Category name</label>
                  <input type="text" value={editCatName} onChange={function (e) { setEditCatName(e.target.value) }}
                    placeholder="e.g. Lighting" className={INP + ' font-semibold'} />
                </div>
                {subDepartments.length > 0 && (
                  <div>
                    <label className={LBL}>Sub-department</label>
                    <SmartSelect value={editCatSubDept} onChange={function (e) { setEditCatSubDept(e.target.value) }} className={INP}>
                      <option value="">None</option>
                      {subDepartments.filter(function (sd) { return sd.active }).map(function (sd) {
                        var dept = departments.find(function (d) { return d.id === sd.department_id })
                        return <option key={sd.id} value={String(sd.id)}>{dept?.name ? dept.name + ' → ' : ''}{sd.name}</option>
                      })}
                    </SmartSelect>
                  </div>
                )}
              </div>
            </div>

            {/* Item type */}
            <div className={SEC}>
              <div className={SEC_HEAD}>
                <div className={SEC_TITLE}>Item type</div>
                <div className={SEC_HINT}>Decides what happens to stock when items in this category are issued.</div>
              </div>
              <div className="p-4 grid gap-2.5 grid-cols-1 sm:grid-cols-2">
                {itemTypes.map(function (t) {
                  return (
                    <button key={t.title} type="button" onClick={function () { setEditCatConsumable(t.set) }} aria-pressed={t.on}
                      className={'flex items-start gap-3 rounded-xl border-2 px-3.5 py-3 text-left transition-colors ' +
                        (t.on ? 'border-indigo-500 bg-indigo-50/60' : 'border-slate-200 bg-white hover:border-slate-300')}>
                      <span className={'mt-0.5 w-9 h-9 shrink-0 rounded-lg flex items-center justify-center ' + (t.on ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-500')}>
                        <Icon name={t.icon} size={16} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className={'block text-[14px] font-bold ' + (t.on ? 'text-indigo-800' : 'text-slate-800')}>{t.title}</span>
                        <span className="block text-[12.5px] text-slate-500 leading-snug">{t.desc}</span>
                      </span>
                      <span className={'mt-1 w-4 h-4 shrink-0 rounded-full border-2 flex items-center justify-center ' + (t.on ? 'border-indigo-600' : 'border-slate-300')}>
                        {t.on && <span className="w-2 h-2 rounded-full bg-indigo-600" />}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Default expense type (fallback for auto-expense from purchases) */}
            {expenseTypes.length > 0 && (
              <div className={SEC}>
                <div className={SEC_HEAD}>
                  <div className={SEC_TITLE}>Default expense type</div>
                  <div className={SEC_HINT}>Used for the auto-expense when a PO item doesn't have its own expense type.</div>
                </div>
                <div className="p-4 grid gap-3 grid-cols-1 sm:grid-cols-2">
                  <div>
                    <label className={LBL}>Expense type</label>
                    <SmartSelect value={editCatDefaultExpTypeId}
                      onChange={function (e) { setEditCatDefaultExpTypeId(e.target.value); setEditCatDefaultExpSubTypeId('') }}
                      className={INP}>
                      <option value="">None (require per-PO)</option>
                      {expenseTypes.map(function (et) { return <option key={et.id} value={String(et.id)}>{et.name}</option> })}
                    </SmartSelect>
                  </div>
                  <div>
                    <label className={LBL}>Sub-type</label>
                    <SmartSelect value={editCatDefaultExpSubTypeId} disabled={!editCatDefaultExpTypeId}
                      onChange={function (e) { setEditCatDefaultExpSubTypeId(e.target.value) }}
                      className={INP + ' disabled:bg-slate-50 disabled:text-slate-400'}>
                      <option value="">{editCatDefaultExpTypeId ? 'Any sub-type' : 'Pick an expense type first'}</option>
                      {expenseSubTypes.filter(function (st) { return String(st.expense_type_id) === editCatDefaultExpTypeId }).map(function (st) {
                        return <option key={st.id} value={String(st.id)}>{st.name}</option>
                      })}
                    </SmartSelect>
                  </div>
                </div>
              </div>
            )}

            {/* Sub-categories */}
            <div className={SEC}>
              <div className={SEC_HEAD + ' flex items-center justify-between gap-2'}>
                <div className={SEC_TITLE}>Sub-categories</div>
                <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[12px] font-bold tabular-nums">{editCatSubs.length}</span>
              </div>
              <div className="p-4 space-y-3">
                {editCatSubs.length === 0 ? (
                  <p className="text-[13px] text-slate-500">No sub-categories yet.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {editCatSubs.map(function (sub) {
                      var isEditingSub = editing === 'sub-' + sub.id
                      if (isEditingSub) {
                        return (
                          <div key={sub.id} className="flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-indigo-50/50 p-1">
                            <input type="text" value={editVal} autoFocus
                              onChange={function (e) { setEditVal(e.target.value) }}
                              onKeyDown={function (e) { if (e.key === 'Enter') { e.preventDefault(); saveEditSubCat(sub) } if (e.key === 'Escape') { e.stopPropagation(); setEditing(null) } }}
                              className="w-40 h-8 px-2 rounded-md border border-slate-300 bg-white text-[16px] sm:text-[13px] focus:outline-none focus:border-indigo-500" />
                            <button type="button" onClick={function () { saveEditSubCat(sub) }} title="Save" aria-label="Save"
                              className="w-8 h-8 rounded-md bg-indigo-600 text-white flex items-center justify-center hover:bg-indigo-700"><Icon name="check" size={14} /></button>
                            <button type="button" onClick={function () { setEditing(null) }} title="Cancel" aria-label="Cancel"
                              className="w-8 h-8 rounded-md text-slate-500 flex items-center justify-center hover:bg-slate-100"><Icon name="close" size={14} /></button>
                          </div>
                        )
                      }
                      return (
                        <span key={sub.id} className="group inline-flex items-center gap-0.5 h-9 pl-3 pr-1 rounded-lg border border-slate-200 bg-slate-50 text-[13px] font-semibold text-slate-800">
                          {sub.name}
                          <button type="button" onClick={function () { setEditing('sub-' + sub.id); setEditVal(sub.name) }} title="Rename" aria-label={'Rename ' + sub.name}
                            className="ml-1 w-7 h-7 rounded-md text-slate-400 flex items-center justify-center hover:bg-white hover:text-slate-700"><Icon name="edit" size={13} /></button>
                          <button type="button" onClick={function () { deleteEditSubCat(sub.id) }} title="Delete" aria-label={'Delete ' + sub.name}
                            className="w-7 h-7 rounded-md text-slate-400 flex items-center justify-center hover:bg-rose-50 hover:text-rose-600"><Icon name="trash" size={13} /></button>
                        </span>
                      )
                    })}
                  </div>
                )}
                <div className="flex gap-2">
                  <input type="text" value={newSubName} onChange={function (e) { setNewSubName(e.target.value) }}
                    placeholder="New sub-category..." className={INP + ' flex-1'}
                    onKeyDown={function (e) { if (e.key === 'Enter') { e.preventDefault(); addEditSubCat() } }} />
                  <button type="button" onClick={addEditSubCat} disabled={!newSubName.trim()}
                    className={SMALL_BTN + ' bg-indigo-600 text-white hover:bg-indigo-700'}>
                    <Icon name="plus" size={14} />Add
                  </button>
                </div>
              </div>
            </div>

            {/* Dimensions */}
            <div className={SEC}>
              <div className={SEC_HEAD + ' flex items-start justify-between gap-2'}>
                <div>
                  <div className={SEC_TITLE}>Dimension fields</div>
                  <div className={SEC_HINT}>Extra measurements asked for each item. Drag to reorder. Fields marked "Name gen" build the item name automatically from their values.</div>
                </div>
                <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[12px] font-bold tabular-nums">{editCatDims.length}</span>
              </div>
              <div className="p-4 space-y-2">
                {editCatDims.length === 0 && (
                  <p className="text-[13px] text-slate-500">No dimensions — items in this category won't show dimension inputs.</p>
                )}
                {editCatDims.map(function (dim, i) {
                  var dimType = dim.type || 'number'
                  var meta = TYPE_META[dimType] || TYPE_META.number
                  var optsOpen = editDimIdx === i
                  return (
                    <div key={i} {...dimDr.rowProps(i)}
                      className={'relative rounded-xl border bg-white transition-colors ' + (dimDr.isDragged(i) ? 'opacity-60 border-indigo-300 bg-indigo-50/60' : optsOpen ? 'border-violet-300' : 'border-slate-200')}>
                      <DropLine edge={dimDr.dropEdge(i)} />
                      <div className="flex flex-wrap items-center gap-2 px-2 py-2">
                        <DragHandle {...dimDr.handleProps(i, editDimIdx !== null)} label={'Drag to reorder ' + dim.name} />
                        <span className="min-w-0 flex-1 text-[14px] font-bold text-slate-900 truncate">{dim.name}</span>
                        <div className="inline-flex p-0.5 rounded-lg bg-slate-100">
                          {['number', 'text', 'select'].map(function (t) {
                            var on = dimType === t
                            return (
                              <button key={t} type="button" onClick={function () { updateDimType(i, t) }}
                                className={'h-7 px-2.5 rounded-md text-[12px] font-bold transition-colors ' + (on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
                                {TYPE_META[t].label}
                              </button>
                            )
                          })}
                        </div>
                        {dimType === 'select' && (
                          <button type="button" onClick={function () { optsOpen ? closeDimOptions() : openDimOptions(i) }}
                            className={'h-8 px-2.5 rounded-lg text-[12px] font-bold border transition-colors ' + (optsOpen ? 'border-violet-400 bg-violet-50 text-violet-700' : 'border-slate-200 text-violet-700 hover:bg-violet-50')}>
                            {(dim.options || []).length} options
                          </button>
                        )}
                        <button type="button" onClick={function () { setEditCatDims(function (prev) { return prev.map(function (d, j) { if (j !== i) return d; return Object.assign({}, d, { nameGen: !d.nameGen }) }) }) }}
                          aria-pressed={!!dim.nameGen} title="Add this value to the generated item name"
                          className={'h-8 px-2.5 rounded-lg text-[12px] font-bold border transition-colors ' + (dim.nameGen ? 'border-amber-400 bg-amber-50 text-amber-700' : 'border-slate-200 text-slate-500 hover:bg-slate-50')}>
                          {dim.nameGen ? '✓ ' : ''}Name gen
                        </button>
                        <button type="button" onClick={function () { removeDimField(i) }} title="Remove field" aria-label={'Remove ' + dim.name}
                          className={ICON_BTN + ' hover:bg-rose-50 hover:text-rose-600'}><Icon name="trash" size={14} /></button>
                      </div>
                      {optsOpen && (
                        <div className="border-t border-violet-200 bg-violet-50/50 rounded-b-xl p-3 space-y-2">
                          <div className="flex items-center justify-between">
                            <p className="text-[12px] font-bold text-violet-800">Options for {dim.name}</p>
                            <button type="button" onClick={saveDimOptions} className="h-8 px-3 rounded-lg text-[12px] font-bold text-white bg-violet-600 hover:bg-violet-700">Done</button>
                          </div>
                          {editDimOptions.length === 0 && <p className="text-[12.5px] text-violet-500">No options yet — add some below.</p>}
                          <div className="flex flex-wrap gap-1.5">
                            {editDimOptions.map(function (opt, oi) {
                              var isEditingOpt = editing === 'dimopt-' + oi
                              function commitOpt() { if (editVal.trim()) { setEditDimOptions(function (prev) { return prev.map(function (o, j) { return j === oi ? editVal.trim() : o }) }); setEditing(null) } }
                              if (isEditingOpt) {
                                return (
                                  <div key={oi} className="flex items-center gap-1 rounded-lg border border-violet-300 bg-white p-1">
                                    <input type="text" value={editVal} onChange={function (e) { setEditVal(e.target.value) }} autoFocus
                                      onKeyDown={function (e) { if (e.key === 'Enter') { e.preventDefault(); commitOpt() } if (e.key === 'Escape') { e.stopPropagation(); setEditing(null) } }}
                                      className="w-32 h-7 px-2 rounded-md border border-slate-300 text-[16px] sm:text-[13px] focus:outline-none focus:border-violet-500" />
                                    <button type="button" onClick={commitOpt} aria-label="Save" className="w-7 h-7 rounded-md bg-violet-600 text-white flex items-center justify-center"><Icon name="check" size={13} /></button>
                                    <button type="button" onClick={function () { setEditing(null) }} aria-label="Cancel" className="w-7 h-7 rounded-md text-slate-500 flex items-center justify-center hover:bg-slate-100"><Icon name="close" size={13} /></button>
                                  </div>
                                )
                              }
                              return (
                                <span key={oi} className="inline-flex items-center gap-0.5 h-8 pl-2.5 pr-1 rounded-lg border border-violet-200 bg-white text-[13px] font-semibold text-slate-800">
                                  {opt}
                                  <button type="button" onClick={function () { setEditing('dimopt-' + oi); setEditVal(opt) }} aria-label={'Rename ' + opt}
                                    className="ml-0.5 w-6 h-6 rounded-md text-slate-400 flex items-center justify-center hover:bg-slate-100 hover:text-slate-700"><Icon name="edit" size={12} /></button>
                                  <button type="button" onClick={function () { setEditDimOptions(function (prev) { return prev.filter(function (_, j) { return j !== oi }) }) }} aria-label={'Remove ' + opt}
                                    className="w-6 h-6 rounded-md text-slate-400 flex items-center justify-center hover:bg-rose-50 hover:text-rose-600"><Icon name="close" size={12} /></button>
                                </span>
                              )
                            })}
                          </div>
                          <div className="flex gap-2">
                            <input type="text" value={newDimOption} onChange={function (e) { setNewDimOption(e.target.value) }}
                              placeholder="New option..." className={INP + ' flex-1 h-9'}
                              onKeyDown={function (e) { if (e.key === 'Enter') { e.preventDefault(); if (newDimOption.trim()) { setEditDimOptions(function (prev) { return prev.concat([newDimOption.trim()]) }); setNewDimOption('') } } }} />
                            <button type="button" onClick={function () { if (newDimOption.trim()) { setEditDimOptions(function (prev) { return prev.concat([newDimOption.trim()]) }); setNewDimOption('') } }} disabled={!newDimOption.trim()}
                              className={SMALL_BTN + ' h-9 bg-violet-600 text-white hover:bg-violet-700'}><Icon name="plus" size={14} />Add</button>
                            <button type="button" onClick={function () { setDimPasteOpen(function (p) { return !p }) }}
                              className={SMALL_BTN + ' h-9 border ' + (dimPasteOpen ? 'bg-violet-100 border-violet-400 text-violet-700' : 'bg-white border-violet-200 text-violet-700 hover:bg-violet-50')}>
                              <Icon name="copy" size={14} />Paste list
                            </button>
                          </div>
                          {dimPasteOpen && (
                            <div className="space-y-1.5">
                              <textarea value={dimPasteText} onChange={function (e) { setDimPasteText(e.target.value) }}
                                rows="4" placeholder={"Paste one option per line...\ne.g.\nYellow\nRed\nBlue\nGreen"}
                                className="w-full px-3 py-2 rounded-lg border border-violet-200 bg-white text-[16px] sm:text-[13.5px] focus:outline-none focus:ring-4 focus:ring-violet-500/15 focus:border-violet-500 resize-none" />
                              <div className="flex gap-2 justify-end items-center">
                                <span className="text-[12px] text-violet-500">{dimPasteText.trim() ? dimPasteText.trim().split('\n').filter(function (l) { return l.trim() }).length + ' items' : ''}</span>
                                <button type="button" onClick={function () {
                                  var lines = dimPasteText.split('\n').map(function (l) { return l.trim() }).filter(Boolean)
                                  if (lines.length === 0) return
                                  setEditDimOptions(function (prev) {
                                    var existing = prev.map(function (o) { return o.toLowerCase() })
                                    var newOpts = lines.filter(function (l) { return existing.indexOf(l.toLowerCase()) === -1 })
                                    return prev.concat(newOpts)
                                  })
                                  setDimPasteText('')
                                  setDimPasteOpen(false)
                                }} disabled={!dimPasteText.trim()}
                                  className={SMALL_BTN + ' h-9 bg-violet-600 text-white hover:bg-violet-700'}>Import {dimPasteText.trim() ? dimPasteText.trim().split('\n').filter(function (l) { return l.trim() }).length : 0} items</button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
                <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-2 mt-1 border-t border-dashed border-slate-200">
                  <input type="text" value={newDimName} onChange={function (e) { setNewDimName(e.target.value) }}
                    placeholder="New field name, e.g. Length" aria-label="New field name"
                    className={INP + ' sm:flex-1 min-w-0'}
                    onKeyDown={function (e) { if (e.key === 'Enter') { e.preventDefault(); addDimField() } }} />
                  <div className="flex items-center gap-2 shrink-0">
                    <div className="inline-flex p-1 rounded-lg bg-slate-100" role="radiogroup" aria-label="New field type">
                      {[['number', 'Number'], ['text', 'Text'], ['select', 'Dropdown']].map(function (o) {
                        var on = newDimType === o[0]
                        return (
                          <button key={o[0]} type="button" role="radio" aria-checked={on} onClick={function () { setNewDimType(o[0]) }}
                            className={'h-8 px-2.5 rounded-md text-[12.5px] font-bold transition-colors ' + (on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
                            {o[1]}
                          </button>
                        )
                      })}
                    </div>
                    <button type="button" onClick={addDimField} disabled={!newDimName.trim()}
                      title={newDimName.trim() ? 'Add field' : 'Type a field name first'}
                      className={SMALL_BTN + ' bg-indigo-600 text-white hover:bg-indigo-700'}>
                      <Icon name="plus" size={14} />Add
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {error && (
              <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-[13px] text-rose-700">{error}</div>
            )}

            <div className="flex gap-2 justify-end pt-4 border-t border-slate-100">
              <button type="button" onClick={function () { setEditCat(null) }}
                className="inline-flex items-center justify-center h-10 px-3.5 rounded-lg border border-slate-300/80 bg-white text-[13px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50">
                Cancel
              </button>
              <button type="submit" disabled={saving}
                className="inline-flex items-center justify-center h-10 px-4 rounded-lg bg-indigo-600 text-white text-[14px] font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-40">
                {saving ? 'Saving...' : 'Save category'}
              </button>
            </div>
          </form>
          )
        })()}
      </Modal>
    </div>
  )
}

export default Categories
