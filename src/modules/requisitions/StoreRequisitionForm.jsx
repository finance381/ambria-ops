import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import { fetchPickableDepartments } from '../../lib/departments'
import { logActivity } from '../../lib/logger'
import EventDatePicker from '../../components/ui/EventDatePicker'
import Icon from '../../components/ui/Icon'
import { appConfirm } from '../../components/ui/AppDialog'
import { useReferenceData } from '../../lib/referenceData.jsx'
import ExpenseTypeFields from '../expenses/ExpenseTypeFields'
import SearchDropdown from '../../components/ui/SearchDropdown'
import VoiceInput from '../../components/ui/VoiceInput'
import { scopeItemSearchQuery } from '../../lib/categories'
import { KITCHEN_SECTIONS } from '../../lib/kitchenSections'

var VENUE_LOCATIONS = ['Pantry', 'Kitchen', 'Housekeeping']

function emptyDeptRow(id) {
  return {
    id: id, departmentId: '', subDepartmentId: '', section: '', remarks: '',
    // reqNo/reqImages: the physical slip this row's items/casuals came off —
    // a requisition commonly carries one slip per department, not one for
    // the whole thing, and that slip is routinely more than one photo (a
    // multi-page slip, the front and the itemized back). reqImages is the
    // same { id, file, path, previewUrl } shape as the top-level casualSlips.
    reqNo: '', reqImages: [],
    showInventory: false, showCasual: false, showAddExpense: false, showExpense: false,
    invSearch: '', invResults: [], invSearching: false, invHlIdx: -1,
    inventoryRows: [], casualRows: [],
    // One row's optional cost line against the Catering/Venue expense-type
    // catalog — see "Add Expense" below. Adds to the row's cost the same
    // direction items/casuals do; not the same thing as expenseRows just
    // below (a credit, opposite sign, no qty/rate).
    addExpenseRows: [],
    // Which addExpenseRows line (by id) is shown expanded; every other line
    // collapses to a one-line pill — same space-saving pattern the dept rows
    // themselves use (see expandedRowId/toggleRowExpanded below).
    expandedExpenseLineId: null,
    // One row's optional credit against an expense sub-type's own ledger —
    // see "Adjust Expense" below. expense_type_id/expense_sub_type_id/meta
    // use ExpenseTypeFields' own key names directly (it reads/writes value.*
    // by those names), so its onChange patch needs no translation here.
    expenseRows: [],
  }
}

// Groups a prefill's items into one dept row per distinct (department,
// sub-department, section) combination (first-appearance order; items with
// no department go last, in their own row) -- same inventoryRows/dept-row
// shape the [editId] hydration effect below already produces, so a
// prefilled row renders and submits identically to a loaded/edited one.
//
// A Store Transfer's lines only ever carry departmentId (sub-department/
// section are picked by hand once the row lands here), so they still group
// by department alone, same as before. An Ordering Sheet's lines carry a
// resolved subDepartmentId and section too (one of the 7 ORDERING_SECTIONS,
// already mapped to a real Kitchen/Beverages sub-department id by the
// caller) -- those split into one row per section instead of one per
// department, since that's the whole point of converting a sheet: each
// section becomes its own dept row on the requisition.
function buildPrefillSeed(prefill) {
  if (!prefill || !prefill.items || prefill.items.length === 0) return null
  var rowId = 1, lineId = 1
  var order = [], byKey = {}
  prefill.items.forEach(function (it) {
    var key = [
      it.departmentId != null ? String(it.departmentId) : '__none__',
      it.subDepartmentId != null ? String(it.subDepartmentId) : '',
      it.section || '',
    ].join('|')
    if (!byKey[key]) { byKey[key] = []; order.push(key) }
    byKey[key].push(it)
  })
  // Stable sort: only moves the no-department rows to the end, otherwise
  // keeps first-appearance order exactly as before.
  order.sort(function (a, b) {
    var aNone = a.indexOf('__none__') === 0 ? 1 : 0
    var bNone = b.indexOf('__none__') === 0 ? 1 : 0
    return aNone - bNone
  })
  var remarks = prefill.orderingSheetNo
    ? 'From Ordering Sheet ' + prefill.orderingSheetNo + (prefill.expenseId ? ' · Expense #' + prefill.expenseId : '') + (prefill.functionLabel ? ' · ' + prefill.functionLabel : '')
    : 'From Store Transfer #' + prefill.transferId + (prefill.transferNo ? ' (Slip ' + prefill.transferNo + ')' : '')
  var deptRows = order.map(function (key) {
    var items = byKey[key]
    var parts = key.split('|')
    return Object.assign({}, emptyDeptRow(rowId++), {
      departmentId: parts[0] === '__none__' ? '' : parts[0],
      subDepartmentId: parts[1] || '',
      section: parts[2] || '',
      remarks: remarks,
      showInventory: true,
      inventoryRows: items.map(function (it) {
        return { id: lineId++, itemSource: it.itemSource, itemId: it.itemId, name: it.name, unit: it.unit, qty: Number(it.qty), ratePaise: it.ratePaise }
      }),
    })
  })
  return {
    venueId: prefill.venueId != null ? String(prefill.venueId) : '',
    // An Ordering Sheet conversion carries the function it was actually for
    // (OrderingSheetDetail.jsx's own sibling-event resolution) -- a Store
    // Transfer's prefill never sets these, so they fall through to the
    // form's own blank defaults exactly as before.
    functionDate: prefill.functionDate || '',
    selectedEventIds: (prefill.eventIds || []).slice(),
    deptRows: deptRows, nextRowId: rowId, nextLineId: lineId, expandedRowId: deptRows[0].id,
  }
}

// Ranks a name match by how early/exact the hit is, so "Water Glass" beats
// "Golgappa Water Dispenser Glass" for a search of "water" instead of
// whichever order the database happened to return rows in.
function matchRank(name, term) {
  var n = name.toLowerCase()
  if (n === term) return 0
  if (n.indexOf(term) === 0) return 1
  var wordStart = n.indexOf(' ' + term)
  if (wordStart !== -1) return 2
  return 3
}

function rupees(paise) { return '₹' + Math.round((paise || 0) / 100).toLocaleString('en-IN') }

// Same 'receipts' bucket ExpenseForm already uploads to — these images are
// just another kind of supporting photo, no reason for a second bucket.
function imagePublicUrl(path) {
  if (!path) return ''
  return supabase.storage.from('receipts').getPublicUrl(path).data?.publicUrl || ''
}

// ── Auto-save draft (new-requisition only) — same pattern as ExpenseForm's:
// debounced localStorage save, a restore banner on mount, a safety save on
// tab close, and a discard that only fires once the user actually submits.
// Nothing here is a File/Blob, so unlike ExpenseForm's draft there's no
// metadata-only stand-in to serialize — the live row shape saves as-is,
// just with the transient search box/results cleared out.
var DRAFT_KEY_PREFIX = 'ambria_storereq_draft_'
var DRAFT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000
var DRAFT_DEBOUNCE_MS = 800

// A picked-but-unuploaded File/blob: URL can't survive localStorage or a
// reload, so a draft only remembers the slip number, not a pending photo —
// same reasoning as ExpenseForm's audio/receipt drafts.
function serializeDraftRow(r) {
  return Object.assign({}, r, { invSearch: '', invResults: [], invSearching: false, invHlIdx: -1, reqImages: serializeDraftImages(r.reqImages) })
}

function isEmptyDraftRow(r) {
  if (!r) return true
  if (r.departmentId || r.subDepartmentId || r.section) return false
  if (r.remarks && r.remarks.trim()) return false
  if (r.reqNo && r.reqNo.trim()) return false
  if ((r.reqImages || []).length > 0) return false
  if ((r.inventoryRows || []).length > 0) return false
  if ((r.casualRows || []).length > 0) return false
  if ((r.addExpenseRows || []).length > 0) return false
  if ((r.expenseRows || []).length > 0) return false
  return true
}

function isEmptyDraftState(s) {
  if (s.entryDate) return false
  if (s.requisitionNo && s.requisitionNo.trim()) return false
  if ((s.selectedEventIds || []).length > 0) return false
  if ((s.casualSlips || []).length > 0) return false
  if (!s.deptRows || s.deptRows.length === 0) return true
  return s.deptRows.every(isEmptyDraftRow)
}

// Only a path (already uploaded) survives into a draft — a picked-but-
// unuploaded file's blob: URL dies with the page, so there'd be nothing to
// restore it from anyway. Shared by casualSlips and every dept row's
// reqImages — same { id, file, path, previewUrl } shape.
function serializeDraftImages(list) {
  return (list || []).filter(function (im) { return im.path }).map(function (im) { return { id: im.id, path: im.path } })
}

function formatDraftAge(ts) {
  if (!ts) return ''
  var s = Math.floor((Date.now() - ts) / 1000)
  if (s < 5) return 'just now'
  if (s < 60) return s + 's ago'
  var m = Math.floor(s / 60)
  if (m < 60) return m + 'm ago'
  var h = Math.floor(m / 60)
  if (h < 24) return h + 'h ago'
  return Math.floor(h / 24) + 'd ago'
}

function StoreRequisitionForm({ profile, onDone, onCancel, editId, prefill }) {
  // venues/expenseTypes/expenseSubTypes/employees are the shared app-wide
  // cache (see lib/referenceData.jsx) -- every other screen that needs the
  // same ExpenseTypeFields renderer already reads them from here rather than
  // re-fetching, and this form is no different.
  var refData = useReferenceData()
  var expenseTypes = refData.expenseTypes
  var expenseSubTypes = refData.expenseSubTypes
  var venues = refData.venues
  var employees = refData.employees
  var [vendors, setVendors] = useState([])
  var [staff, setStaff] = useState([])
  useEffect(function () {
    supabase.from('vendors').select('id, name, category_ids').eq('active', true).order('name')
      .then(function (res) { setVendors(res.data || []) })
    // fn_profile_names, not a direct select -- RLS on profiles only lets a
    // user read their own row, and the "staff" lookup field needs everyone.
    supabase.rpc('fn_profile_names').then(function (res) { setStaff(res.data || []) })
  }, [])

  // A Store Transfer's items, carried over -- editing an existing requisition
  // never seeds from this (it has its own saved rows to hydrate from below).
  var [prefillSeed] = useState(function () { return editId ? null : buildPrefillSeed(prefill) })

  var [entryDate, setEntryDate] = useState('')
  // Which venue's store this requisition draws stock from -- new, feeds the
  // Stock Movement ledger (migration 00305). Required so "In/Out" per venue
  // means something; prefilled from the user's own venue(s) the same way
  // StoreTransferForm.jsx does (profile.venue_ids[0] -- profiles has no
  // default_venue_id column, despite the scope-note in permissions.js), or
  // from a converted Store Transfer's own receiving venue when present.
  var [venueId, setVenueId] = useState(function () {
    if (prefillSeed) return prefillSeed.venueId
    return profile && profile.venue_ids && profile.venue_ids.length ? String(profile.venue_ids[0]) : ''
  })
  // When the function this requisition's consumption was actually for ran —
  // separate from entryDate (when this form is being filled in, which is
  // often a day or more later). Drives the contract list below; not its own
  // column — the functions actually picked are what gets saved (event_ids).
  var [functionDate, setFunctionDate] = useState(function () { return prefillSeed ? prefillSeed.functionDate : '' })
  var [requisitionNo, setRequisitionNo] = useState('')
  var [contracts, setContracts] = useState([])
  var [contractsLoading, setContractsLoading] = useState(false)
  var [selectedEventIds, setSelectedEventIds] = useState(function () { return prefillSeed ? prefillSeed.selectedEventIds : [] })
  // Whether a submit should still link this requisition back to the
  // Ordering Sheet it was converted from -- cleared the moment the user
  // opens an unrelated restored draft instead (restoreDraft() below), so
  // submitting that draft doesn't lock a sheet it has nothing to do with.
  var linkOrderingSheetRef = useRef(!!(prefillSeed && prefill && prefill.orderingSheetId))

  var [departments, setDepartments] = useState([])
  var [subDepartments, setSubDepartments] = useState([])
  var [casualRoster, setCasualRoster] = useState([])
  // Reference totals for "Add Expense" lines pull from the real expenses
  // ledger (expenses table), not from other Store Requisition Add Expense
  // lines — that's the actual company-wide spend history; this feature's
  // own table starts empty and would read ₹0 until it built up its own.
  // Keyed by addExpenseRows line id -> the matching expenses rows (already
  // narrowed server-side by type/sub-type/date window) still needing a
  // client-side extra-field match and exact-date split (month vs a
  // user-picked range), both of which are refetched whenever a line's type,
  // sub-type, extra fields, or date-range inputs change.
  var [expenseRefRows, setExpenseRefRows] = useState({})
  // Per-line request sequence numbers, so a slower/stale fetch (e.g. for a
  // type the user already changed away from) can't clobber a newer one that
  // landed first — see refreshExpenseRef.
  var expenseRefSeqRef = useRef({})

  var [deptRows, setDeptRows] = useState(function () { return prefillSeed ? prefillSeed.deptRows : [emptyDeptRow(1)] })
  // Accordion, not independent toggles — one dept row open at a time, every
  // other one collapsed to a one-line summary bar. A requisition with four
  // or five dept rows used to mean four or five full field sets stacked on
  // screen at once; this keeps the one you're actually editing in view and
  // everything else out of the way until you tap it.
  var [expandedRowId, setExpandedRowId] = useState(function () { return prefillSeed ? prefillSeed.expandedRowId : 1 })
  var [nextRowId, setNextRowId] = useState(function () { return prefillSeed ? prefillSeed.nextRowId : 2 })
  var [nextLineId, setNextLineId] = useState(function () { return prefillSeed ? prefillSeed.nextLineId : 1 })
  var [loadingExisting, setLoadingExisting] = useState(!!editId)

  // Casual labour attendance slips — photos for the whole requisition
  // period, not per department. { id, file: File|null (pending upload),
  // path: string|null (already uploaded), previewUrl }.
  var [casualSlips, setCasualSlips] = useState([])
  var [nextCasualSlipId, setNextCasualSlipId] = useState(1)
  // Shared across every dept row's reqImages, same reasoning as nextLineId
  // being shared across every row's inventory/casual lines — one counter,
  // not one per row.
  var [nextReqImageId, setNextReqImageId] = useState(1)
  // Paths removed during this edit (an existing image taken off a dept row
  // or the casual slips) — deleted from storage only after the save that
  // drops them actually succeeds, so a failed save doesn't orphan nothing.
  var removedPathsRef = useRef([])

  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')

  // Draft (new-requisition only) — restore banner + debounced save + save-indicator
  var [draftRestorable, setDraftRestorable] = useState(null)
  var [draftSavedAt, setDraftSavedAt] = useState(null)
  var [draftTick, setDraftTick] = useState(0)  // forces "Xs ago" refresh
  var draftSaveTimer = useRef(null)
  var draftKey = profile ? DRAFT_KEY_PREFIX + profile.id : null

  // ─── Draft: check localStorage on mount ───
  useEffect(function () {
    if (editId || !draftKey) return
    try {
      var raw = localStorage.getItem(draftKey)
      if (!raw) return
      var parsed = JSON.parse(raw)
      if (!parsed || !parsed.savedAt) return
      if (Date.now() - parsed.savedAt > DRAFT_EXPIRY_MS) { localStorage.removeItem(draftKey); return }
      if (isEmptyDraftState(parsed)) { localStorage.removeItem(draftKey); return }
      setDraftRestorable(parsed)
    } catch (_) {}
  }, [])

  // ─── Draft: debounced auto-save on changes ───
  useEffect(function () {
    if (editId || !draftKey || saving || loadingExisting) return
    if (draftRestorable) return  // don't clobber a pending restore with the blank default
    var state = { entryDate: entryDate, functionDate: functionDate, requisitionNo: requisitionNo, selectedEventIds: selectedEventIds, deptRows: deptRows, nextRowId: nextRowId, nextLineId: nextLineId, casualSlips: casualSlips, nextCasualSlipId: nextCasualSlipId, nextReqImageId: nextReqImageId }
    if (isEmptyDraftState(state)) return
    if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current)
    draftSaveTimer.current = setTimeout(function () {
      try {
        var payload = Object.assign({ savedAt: Date.now() }, state, { deptRows: deptRows.map(serializeDraftRow), casualSlips: serializeDraftImages(casualSlips) })
        localStorage.setItem(draftKey, JSON.stringify(payload))
        setDraftSavedAt(payload.savedAt)
      } catch (_) {}
    }, DRAFT_DEBOUNCE_MS)
    return function () { if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current) }
  }, [entryDate, functionDate, requisitionNo, selectedEventIds, deptRows, nextRowId, nextLineId, casualSlips, nextCasualSlipId, nextReqImageId, editId, saving, draftRestorable, loadingExisting])

  // ─── Draft: safety-save on tab close / navigate away ───
  useEffect(function () {
    if (editId || !draftKey) return
    if (draftRestorable) return  // don't overwrite a pending (not-yet-decided) old draft with the current state
    function handler() {
      try {
        var state = { entryDate: entryDate, functionDate: functionDate, requisitionNo: requisitionNo, selectedEventIds: selectedEventIds, deptRows: deptRows, nextRowId: nextRowId, nextLineId: nextLineId, casualSlips: casualSlips, nextCasualSlipId: nextCasualSlipId, nextReqImageId: nextReqImageId }
        if (isEmptyDraftState(state)) return
        var payload = Object.assign({ savedAt: Date.now() }, state, { deptRows: deptRows.map(serializeDraftRow), casualSlips: serializeDraftImages(casualSlips) })
        localStorage.setItem(draftKey, JSON.stringify(payload))
      } catch (_) {}
    }
    window.addEventListener('beforeunload', handler)
    return function () { window.removeEventListener('beforeunload', handler) }
  }, [entryDate, functionDate, requisitionNo, selectedEventIds, deptRows, nextRowId, nextLineId, casualSlips, nextCasualSlipId, nextReqImageId, editId, draftRestorable])

  // ─── Draft: tick "Xs ago" indicator every 15s ───
  useEffect(function () {
    if (!draftSavedAt) return
    var iv = setInterval(function () { setDraftTick(function (x) { return x + 1 }) }, 15000)
    return function () { clearInterval(iv) }
  }, [draftSavedAt])

  function restoreDraft() {
    if (!draftRestorable) return
    try {
      setEntryDate(draftRestorable.entryDate || '')
      setFunctionDate(draftRestorable.functionDate || '')
      setRequisitionNo(draftRestorable.requisitionNo || '')
      setSelectedEventIds(draftRestorable.selectedEventIds || [])
      var rows = (draftRestorable.deptRows && draftRestorable.deptRows.length > 0) ? draftRestorable.deptRows : [emptyDeptRow(1)]
      // A restored path's preview is just its public URL, recomputed fresh —
      // only the picked-but-unuploaded file (already dropped before saving)
      // couldn't survive the reload.
      setDeptRows(rows.map(function (r) {
        return Object.assign({}, r, {
          reqImages: (r.reqImages || []).map(function (im) { return { id: im.id, file: null, path: im.path, previewUrl: imagePublicUrl(im.path) } }),
        })
      }))
      rows.forEach(function (r) {
        (r.addExpenseRows || []).forEach(function (l) { if (l.expense_type_id) refreshExpenseRef(l.id, l) })
      })
      setNextRowId(draftRestorable.nextRowId || 2)
      setNextLineId(draftRestorable.nextLineId || 1)
      setCasualSlips((draftRestorable.casualSlips || []).map(function (cs) {
        return { id: cs.id, file: null, path: cs.path, previewUrl: imagePublicUrl(cs.path) }
      }))
      setNextCasualSlipId(draftRestorable.nextCasualSlipId || 1)
      setNextReqImageId(draftRestorable.nextReqImageId || 1)
      setExpandedRowId(rows.length > 0 ? rows[0].id : null)
      setDraftSavedAt(draftRestorable.savedAt)
    } catch (_) {}
    // The restored rows replace whatever the prefill seeded -- don't let the
    // reconcile effect below subsequently touch these as if they were still
    // the prefill's own rows.
    prefillReconciled.current = true
    // The restored draft has nothing to do with the prefill's own Ordering
    // Sheet (if any) -- without this, submitting the unrelated draft would
    // still link and lock a sheet it never actually came from.
    linkOrderingSheetRef.current = false
    setDraftRestorable(null)
  }

  function discardDraft() {
    try { if (draftKey) localStorage.removeItem(draftKey) } catch (_) {}
    setDraftRestorable(null)
    setDraftSavedAt(null)
  }

  // The "clear" link sits one tap away from destroying everything entered so
  // far, with no undo. The restore banner's "Start fresh" is already a
  // deliberate choice between two buttons, so only this one asks.
  async function confirmDiscardDraft() {
    if (!(await appConfirm('Clear the saved draft? Anything entered but not submitted will be lost.'))) return
    discardDraft()
  }

  function clearDraftAfterSubmit() {
    // A prefilled (converted-from-transfer) submit that never touched the
    // restore banner leaves an unrelated old draft exactly as it was, rather
    // than silently destroying it on the prefill's own submit.
    if (prefillSeed && draftRestorable) return
    try { if (draftKey) localStorage.removeItem(draftKey) } catch (_) {}
    setDraftSavedAt(null)
  }

  useEffect(function () {
    fetchPickableDepartments()
      .then(function (res) { setDepartments(res.data || []) })
    supabase.from('sub_departments').select('id, name, department_id').eq('active', true).order('name')
      .then(function (res) { setSubDepartments(res.data || []) })
    supabase.from('casual_roster').select('id, department_id, sub_department_id, casual_type, rate_type, rate_paise').eq('is_active', true).order('casual_type')
      .then(function (res) { setCasualRoster(res.data || []) })
  }, [])

  // A dept row's department_id/sub_department_id is a snapshot -- it may since
  // have gone inactive/hidden (not in fetchPickableDepartments()'s list), had
  // its own sub-departments change, or (direct DB edits, an Ordering Sheet
  // prefill resolving subDepartmentId/section server-independent, etc.) ended
  // up with a `section` string that was never actually a member of that
  // combination's own picklist (isKitchenRow/isVenueRow) -- the SmartSelect
  // then has no option to match it against, so it can't be re-selected and
  // the field is stuck showing a value nothing on screen can explain or clear.
  // Reconciles every row (not just a prefill) once the live department/
  // sub-department lists have actually loaded: blanks a department the picker
  // can no longer show, auto-picks a sub-department when the (still-valid)
  // department has exactly one, and drops a section/location value that isn't
  // actually one of its own combination's options. Runs once -- restoreDraft()
  // marks it done too, so restoring an old draft afterward is never
  // subsequently mutated by this effect.
  var prefillReconciled = useRef(false)
  useEffect(function () {
    if (prefillReconciled.current) return
    if (departments.length === 0 || subDepartments.length === 0) return
    prefillReconciled.current = true
    setDeptRows(function (prev) {
      return prev.map(function (row) {
        if (!row.departmentId) return row
        var deptOk = departments.some(function (d) { return String(d.id) === row.departmentId })
        if (!deptOk) return Object.assign({}, row, { departmentId: '', subDepartmentId: '', section: '' })
        if (row.subDepartmentId) {
          var subOk = subDeptsFor(row.departmentId).some(function (sd) { return String(sd.id) === row.subDepartmentId })
          if (!subOk) return Object.assign({}, row, { subDepartmentId: '', section: '' })
          // Only keep the section if this (now-validated) department/
          // sub-department combination actually has a section picklist at all,
          // and the saved value is actually one of its options -- a stray
          // value here would never show as selectable in the field and gets
          // dropped at submit time anyway (sectionOptionsFor's own guard
          // there), so clearing it up front keeps the collapsed-row summary
          // and the field itself from showing a section tag nothing on screen
          // can actually select.
          var secOpts = sectionOptionsFor(row)
          if (row.section && (!secOpts || secOpts.indexOf(row.section) === -1)) return Object.assign({}, row, { section: '' })
          return row
        }
        var subs = subDeptsFor(row.departmentId)
        if (subs.length === 1) return Object.assign({}, row, { subDepartmentId: String(subs[0].id) })
        return row
      })
    })
  }, [departments, subDepartments])

  // Editing loads the saved dept rows/items/casuals back into the exact same
  // shape handleSubmit already knows how to build a payload from, so edit
  // and create share every line of submit logic below.
  useEffect(function () {
    if (!editId) return
    setLoadingExisting(true)
    Promise.all([
      supabase.from('store_requisitions').select('date_from, date_to, event_ids, requisition_no, casual_slip_paths, venue_id').eq('id', editId).single(),
      supabase.from('store_requisition_dept_rows').select('id, department_id, sub_department_id, section, remarks, req_no, req_image_paths, sort_order').eq('store_requisition_id', editId).order('sort_order'),
    ]).then(function (res) {
      var reqRow = res[0].data
      var drRows = res[1].data || []
      if (reqRow) {
        setEntryDate(reqRow.date_from); setRequisitionNo(reqRow.requisition_no || ''); setSelectedEventIds(reqRow.event_ids || [])
        setVenueId(reqRow.venue_id != null ? String(reqRow.venue_id) : '')
        setCasualSlips((reqRow.casual_slip_paths || []).map(function (p, i) {
          return { id: i + 1, file: null, path: p, previewUrl: imagePublicUrl(p) }
        }))
        setNextCasualSlipId((reqRow.casual_slip_paths || []).length + 1)
        // The function picker only ever fetches candidates for `functionDate`
        // (see the effect below) -- leaving it blank on edit meant the saved
        // event_ids were selected in state but had nothing to render against,
        // so the card list came up empty and looked unselected. Seed it from
        // whichever linked function was saved; re-picking a different date
        // still works exactly as before.
        if ((reqRow.event_ids || []).length > 0) {
          // event_ids[0] alone can be a cancelled/merged id that events_safe
          // no longer carries a function_date for (it filters those out),
          // leaving the picker blank again even though a live sibling id has
          // the date right there -- so every linked id is a candidate, not
          // just the first.
          supabase.from('events_safe').select('function_date').in('id', reqRow.event_ids)
            .then(function (evRes) {
              var withDate = (evRes.data || []).find(function (r) { return r.function_date })
              if (!withDate) return
              // Functional update: if the user already picked a date by hand
              // in the moment before this resolved, that choice wins instead
              // of being silently overwritten.
              setFunctionDate(function (cur) { return cur ? cur : withDate.function_date })
            })
        }
      }
      var drIds = drRows.map(function (r) { return r.id })
      if (drIds.length === 0) {
        setDeptRows([emptyDeptRow(1)]); setNextRowId(2); setExpandedRowId(1); setLoadingExisting(false); return
      }
      Promise.all([
        supabase.from('store_requisition_items').select('*').in('dept_row_id', drIds),
        supabase.from('store_requisition_casuals').select('*').in('dept_row_id', drIds),
        supabase.from('store_requisition_expense_adjustments').select('*').in('dept_row_id', drIds),
        supabase.from('store_requisition_expense_lines').select('*').in('dept_row_id', drIds),
      ]).then(function (res2) {
        var items = res2[0].data || []
        var casuals = res2[1].data || []
        var adjustments = res2[2].data || []
        var expLines = res2[3].data || []
        var lineId = 1
        var rowId = 1
        var built = drRows.map(function (dr) {
          var rowItems = items.filter(function (it) { return it.dept_row_id === dr.id }).map(function (it) {
            return { id: lineId++, itemSource: it.item_source, itemId: it.item_id, name: it.item_name, unit: it.unit, qty: Number(it.qty), ratePaise: it.rate_paise }
          })
          var rowCasuals = casuals.filter(function (c) { return c.dept_row_id === dr.id }).map(function (c) {
            return { id: lineId++, casualRosterId: c.casual_roster_id != null ? String(c.casual_roster_id) : '', qty: Number(c.qty) }
          })
          var rowExpenseRows = adjustments.filter(function (a) { return a.dept_row_id === dr.id }).map(function (a) {
            return {
              id: lineId++,
              expense_type_id: a.expense_type_id != null ? String(a.expense_type_id) : '',
              expense_sub_type_id: a.expense_sub_type_id != null ? String(a.expense_sub_type_id) : '',
              meta: a.meta || {},
              amountRupees: a.amount_paise != null ? String(a.amount_paise / 100) : '',
              remarks: a.remarks || '',
            }
          })
          var rowAddExpenseRows = expLines.filter(function (l) { return l.dept_row_id === dr.id }).map(function (l) {
            return {
              id: lineId++,
              expense_type_id: l.expense_type_id != null ? String(l.expense_type_id) : '',
              expense_sub_type_id: l.expense_sub_type_id != null ? String(l.expense_sub_type_id) : '',
              meta: l.meta || {},
              qty: Number(l.qty), ratePaise: l.rate_paise, amountPaise: l.amount_paise,
              remarks: l.remarks || '', rangeFrom: '', rangeTo: '',
            }
          })
          var rowReqImages = (dr.req_image_paths || []).map(function (p) {
            return { id: lineId++, file: null, path: p, previewUrl: imagePublicUrl(p) }
          })
          return {
            id: rowId++,
            departmentId: String(dr.department_id), subDepartmentId: String(dr.sub_department_id), section: dr.section || '', remarks: dr.remarks || '',
            reqNo: dr.req_no || '', reqImages: rowReqImages,
            showInventory: rowItems.length > 0, showCasual: rowCasuals.length > 0, showAddExpense: rowAddExpenseRows.length > 0, showExpense: rowExpenseRows.length > 0,
            invSearch: '', invResults: [], invSearching: false, invHlIdx: -1,
            inventoryRows: rowItems, casualRows: rowCasuals, addExpenseRows: rowAddExpenseRows, expandedExpenseLineId: null, expenseRows: rowExpenseRows,
          }
        })
        setDeptRows(built)
        setNextRowId(rowId)
        setNextLineId(lineId)
        setNextReqImageId(lineId)
        setExpandedRowId(built.length > 0 ? built[0].id : null)
        setLoadingExisting(false)
        built.forEach(function (r) {
          (r.addExpenseRows || []).forEach(function (l) { if (l.expense_type_id) refreshExpenseRef(l.id, l) })
        })
      })
    })
  }, [editId])

  useEffect(function () {
    if (!functionDate) { setContracts([]); return }
    setContractsLoading(true)
    supabase.from('events_safe')
      .select('id, event_name, client_name, venue_name, function_date, department, total_plates, complementary_plates')
      .in('department', ['Venue', 'Catering'])
      .eq('function_date', functionDate)
      .is('merged_into_id', null)
      .order('function_date')
      .then(function (evRes) {
        var events = evRes.data || []
        var eventIds = events.map(function (e) { return e.id })
        if (eventIds.length === 0) { setContracts([]); setContractsLoading(false); return }
        Promise.all([
          supabase.from('extra_plate_issues').select('event_id, plates_count, status').in('event_id', eventIds),
          supabase.from('extra_plate_collections').select('event_id, extras_charged, plates_returned, status').in('event_id', eventIds),
        ]).then(function (res) {
          var issues = res[0].data || []
          var colls = res[1].data || []
          var rows = events.map(function (e) {
            var quota = e.total_plates || 0
            var issued = issues.filter(function (i) { return i.event_id === e.id && i.status === 'active' })
              .reduce(function (s, i) { return s + Number(i.plates_count || 0) }, 0)
            var returned = colls.filter(function (c) { return c.event_id === e.id && (!c.status || c.status === 'active') })
              .reduce(function (s, c) { return s + Number(c.plates_returned || 0) }, 0)
            // Mirrors ExtraPlateCollect.jsx's own Quota/Issued/Returned/Used/
            // Extras math: "extra" is only the part issued beyond the quota
            // (what's actually chargeable), and "actual" is what was issued
            // minus whatever came back unused — not booking+charged, which
            // only ever equalled the quota whenever nothing was chargeable.
            var consumed = Math.max(0, issued - returned)
            return {
              id: e.id,
              event: e.event_name || e.client_name || '—',
              venueDate: (e.venue_name || '—') + ' · ' + e.function_date,
              booking: quota,
              extra: Math.max(0, consumed - quota),
              balance: returned,
              actual: consumed,
            }
          })
          setContracts(rows)
          setContractsLoading(false)
        })
      })
  }, [functionDate])

  function patchRow(rowId, patch) {
    setDeptRows(function (prev) { return prev.map(function (r) { return r.id === rowId ? Object.assign({}, r, patch) : r }) })
  }

  // The "Add Inventory" search results list is position:absolute, so it
  // doesn't push the rest of the row/page down — with no close-on-outside-
  // click (only Escape, a pick, or retyping under 2 chars closed it before),
  // it stayed open and floating over whatever followed (the next collapsed
  // row, the "+ Add Department Row" button) the moment you clicked anywhere
  // else, which read as the page being broken. Only one dept row is ever
  // expanded at a time (see expandedRowId above), so one ref/listener here
  // covers whichever row's wrapper is currently mounted — same
  // click-outside pattern SearchDropdown.jsx already uses. Clears every
  // row's invResults, not just the currently-expanded one: clicking a
  // different row's header collapses the open row and expands that one in
  // the same click (React runs the state update before this listener sees
  // it), so by the time the listener runs it's already looking at the new
  // row and would otherwise leave the old row's stale results to pop back
  // up, floating, next time it's re-expanded.
  var invSearchWrapRef = useRef(null)
  useEffect(function () {
    function handleDocClick(e) {
      if (invSearchWrapRef.current && !invSearchWrapRef.current.contains(e.target)) {
        setDeptRows(function (prev) {
          return prev.map(function (r) {
            return (r.invResults && r.invResults.length > 0) ? Object.assign({}, r, { invResults: [], invHlIdx: -1 }) : r
          })
        })
      }
    }
    document.addEventListener('click', handleDocClick)
    return function () { document.removeEventListener('click', handleDocClick) }
  }, [])

  function addDeptRow() {
    var newId = nextRowId
    setDeptRows(function (prev) { return prev.concat([emptyDeptRow(newId)]) })
    setNextRowId(function (n) { return n + 1 })
    setExpandedRowId(newId)
  }
  function removeDeptRow(rowId) {
    setDeptRows(function (prev) { return prev.filter(function (r) { return r.id !== rowId }) })
    setExpandedRowId(function (cur) {
      if (cur !== rowId) return cur
      var remaining = deptRows.filter(function (r) { return r.id !== rowId })
      return remaining.length > 0 ? remaining[0].id : null
    })
  }
  function toggleRowExpanded(rowId) {
    setExpandedRowId(function (cur) { return cur === rowId ? null : rowId })
  }

  function subDeptsFor(departmentId) {
    return subDepartments.filter(function (sd) { return String(sd.department_id) === String(departmentId) })
  }
  function isKitchenRow(row) {
    var dept = departments.find(function (d) { return String(d.id) === String(row.departmentId) })
    var sub = subDepartments.find(function (sd) { return String(sd.id) === String(row.subDepartmentId) })
    return !!(dept && dept.name === 'Catering' && sub && sub.name === 'Kitchen')
  }
  // Venue's own section field — which place in that venue (Pantry/Kitchen)
  // the row's items are headed to. Any Venue sub-department qualifies, not
  // just one of them (unlike Catering's Kitchen-only gating above), since
  // every Venue outlet has its own pantry and kitchen.
  function isVenueRow(row) {
    var dept = departments.find(function (d) { return String(d.id) === String(row.departmentId) })
    return !!(dept && dept.name === 'Venue' && row.subDepartmentId)
  }
  function sectionOptionsFor(row) {
    if (isKitchenRow(row)) return KITCHEN_SECTIONS
    if (isVenueRow(row)) return VENUE_LOCATIONS
    return null
  }
  // A roster row with no sub_department_id is a department-wide role (e.g.
  // the legacy "Painter" row predates this column entirely) and still
  // applies regardless of which sub-department is picked; one that has it
  // set must match exactly -- that's what was missing before, so every
  // sub-department under a department (Kitchen *and* Bakery under Catering,
  // say) shared one undifferentiated casual list.
  function casualsFor(departmentId, subDepartmentId) {
    return casualRoster.filter(function (c) {
      if (String(c.department_id) !== String(departmentId)) return false
      if (c.sub_department_id == null) return true
      return String(c.sub_department_id) === String(subDepartmentId)
    })
  }

  function onChangeDepartment(rowId, e) {
    var deptId = e.target.value
    var firstSub = subDeptsFor(deptId)[0]
    patchRow(rowId, { departmentId: deptId, subDepartmentId: firstSub ? firstSub.id : '', section: '' })
  }
  function onChangeSubDepartment(rowId, e) {
    patchRow(rowId, { subDepartmentId: e.target.value, section: '' })
  }
  function onChangeSection(rowId, e) {
    patchRow(rowId, { section: e.target.value })
  }
  function onChangeRemarks(rowId, e) {
    patchRow(rowId, { remarks: e.target.value })
  }
  function onChangeReqNo(rowId, e) {
    patchRow(rowId, { reqNo: e.target.value })
  }

  // Uploaded right away (not deferred to submit) so a bad network shows the
  // problem on the row that caused it, not as a generic failure at the very
  // end — and the path it returns is self-contained, so it doesn't matter
  // that the requisition itself may not be saved yet.
  async function uploadImage(file, prefix) {
    var ext = (file.name && file.name.indexOf('.') !== -1) ? file.name.split('.').pop() : 'jpg'
    var path = profile.id + '/' + prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.' + ext
    var { error } = await supabase.storage.from('receipts').upload(path, file, { upsert: true })
    if (error) throw new Error(error.message)
    return path
  }

  function onPickReqImages(row, e) {
    var files = Array.prototype.slice.call(e.target.files || [])
    e.target.value = ''
    if (files.length === 0) return
    var startId = nextReqImageId
    var added = files.map(function (f, i) {
      return { id: startId + i, file: f, path: null, previewUrl: URL.createObjectURL(f) }
    })
    setNextReqImageId(startId + files.length)
    patchRow(row.id, { reqImages: (row.reqImages || []).concat(added) })
  }
  function removeReqImage(row, imageId) {
    var hit = (row.reqImages || []).find(function (im) { return im.id === imageId })
    if (hit && hit.path) removedPathsRef.current.push(hit.path)
    patchRow(row.id, { reqImages: (row.reqImages || []).filter(function (im) { return im.id !== imageId }) })
  }

  function onPickCasualSlips(e) {
    var files = Array.prototype.slice.call(e.target.files || [])
    e.target.value = ''
    if (files.length === 0) return
    var startId = nextCasualSlipId
    var added = files.map(function (f, i) {
      return { id: startId + i, file: f, path: null, previewUrl: URL.createObjectURL(f) }
    })
    setNextCasualSlipId(startId + files.length)
    setCasualSlips(function (prev) { return prev.concat(added) })
  }
  function removeCasualSlip(id) {
    setCasualSlips(function (prev) {
      var hit = prev.find(function (cs) { return cs.id === id })
      if (hit && hit.path) removedPathsRef.current.push(hit.path)
      return prev.filter(function (cs) { return cs.id !== id })
    })
  }

  function toggleEvent(eventId) {
    setSelectedEventIds(function (prev) {
      return prev.indexOf(eventId) !== -1 ? prev.filter(function (id) { return id !== eventId }) : prev.concat([eventId])
    })
  }

  function onInvSearchChange(rowId, e) {
    var term = e.target.value
    patchRow(rowId, { invSearch: term, invHlIdx: -1 })
    if (term.trim().length < 2) { patchRow(rowId, { invResults: [] }); return }
    var termLower = term.trim().toLowerCase()
    patchRow(rowId, { invSearching: true })
    Promise.all([
      scopeItemSearchQuery(supabase.from('inventory_items').select('id, name, unit, rate_paise, qty').ilike('name', '%' + term.trim() + '%').eq('status', 'approved'), profile).limit(20),
      scopeItemSearchQuery(supabase.from('catering_store_items').select('id, name, unit, rate_paise, qty').ilike('name', '%' + term.trim() + '%').eq('status', 'approved'), profile).limit(20),
    ]).then(function (res) {
      var inv = (res[0].data || []).map(function (it) { return { itemSource: 'inventory', itemId: it.id, name: it.name, unit: it.unit, ratePaise: it.rate_paise != null ? it.rate_paise : null, stockQty: Number(it.qty) || 0 } })
      var cs = (res[1].data || []).map(function (it) { return { itemSource: 'catering_store', itemId: it.id, name: it.name, unit: it.unit, ratePaise: it.rate_paise != null ? it.rate_paise : null, stockQty: Number(it.qty) || 0 } })
      // A name-anywhere ilike match returns rows in whatever order the table
      // happens to store them — "Golgappa Water Dispenser Glass" ahead of
      // "Water Glass" for a search of "water". Re-sorted so an exact/
      // starts-with/word-start hit always outranks a mid-word one.
      var combined = inv.concat(cs).sort(function (a, b) {
        var ra = matchRank(a.name, termLower), rb = matchRank(b.name, termLower)
        if (ra !== rb) return ra - rb
        return a.name.length - b.name.length
      }).slice(0, 12)
      patchRow(rowId, { invResults: combined, invSearching: false, invHlIdx: -1 })
      fetchLastRatesFor(rowId, combined)
    })
  }
  // Last purchase rate for the items currently shown in the search dropdown
  // — same precedence fn_item_latest_rate uses for the real post-pick
  // auto-fill (an actual purchase always wins; a stock_batches row — opening/
  // audit stock with a cost-basis rate but never a real purchase — only
  // counts as a fallback for an item with no purchase history at all), so
  // the preview shown here can't disagree with what actually fills in once
  // picked. Computed in one bulk pass over the visible results instead of a
  // round trip per row.
  function fetchLastRatesFor(rowId, results) {
    var invIds = results.filter(function (r) { return r.itemSource === 'inventory' }).map(function (r) { return r.itemId })
    var csIds = results.filter(function (r) { return r.itemSource === 'catering_store' }).map(function (r) { return r.itemId })
    if (invIds.length === 0 && csIds.length === 0) return
    Promise.all([
      invIds.length ? supabase.from('v_item_purchase_history').select('item_id, rate_paise, txn_date, logged_at').eq('item_source', 'inventory').in('item_id', invIds) : Promise.resolve({ data: [] }),
      csIds.length ? supabase.from('v_item_purchase_history').select('item_id, rate_paise, txn_date, logged_at').eq('item_source', 'catering_store').in('item_id', csIds) : Promise.resolve({ data: [] }),
      invIds.length ? supabase.from('stock_batches').select('item_id, rate_paise, created_at').eq('item_source', 'inventory').in('item_id', invIds) : Promise.resolve({ data: [] }),
      csIds.length ? supabase.from('stock_batches').select('item_id, rate_paise, created_at').eq('item_source', 'catering_store').in('item_id', csIds) : Promise.resolve({ data: [] }),
    ]).then(function (res) {
      // txn_date (the real transaction date, can be backdated) decides the
      // winner first -- logged_at (when it was typed into the system) only
      // breaks a tie between two purchases dated the same day. A backdated
      // expense entered late must NOT beat a same-day purchase just because
      // it happened to be logged more recently.
      var history = (res[0].data || []).map(function (r) { return { k: 'inventory|' + r.item_id, rate_paise: r.rate_paise, day: r.txn_date || '', at: r.logged_at || '' } })
        .concat((res[1].data || []).map(function (r) { return { k: 'catering_store|' + r.item_id, rate_paise: r.rate_paise, day: r.txn_date || '', at: r.logged_at || '' } }))
      var batches = (res[2].data || []).map(function (r) { return { k: 'inventory|' + r.item_id, rate_paise: r.rate_paise, day: String(r.created_at || '').slice(0, 10), at: r.created_at || '' } })
        .concat((res[3].data || []).map(function (r) { return { k: 'catering_store|' + r.item_id, rate_paise: r.rate_paise, day: String(r.created_at || '').slice(0, 10), at: r.created_at || '' } }))
      function newestByTime(rows) {
        var newest = {}
        rows.forEach(function (r) {
          if (r.rate_paise == null || !r.day) return
          var cur = newest[r.k]
          if (!cur || r.day > cur.day || (r.day === cur.day && r.at >= cur.at)) newest[r.k] = { rate: Number(r.rate_paise), day: r.day, at: r.at }
        })
        return newest
      }
      var newestHistory = newestByTime(history)
      var newestBatch = newestByTime(batches)
      var map = {}
      Object.keys(newestHistory).forEach(function (k) { map[k] = newestHistory[k].rate })
      Object.keys(newestBatch).forEach(function (k) { if (!(k in map)) map[k] = newestBatch[k].rate })
      // Patched against whatever invResults holds right now (not the
      // `results` snapshot this fetch started from) — if the user kept
      // typing, this only fills in rates for rows still actually showing;
      // a response for a search already replaced is a harmless no-op.
      patchRowFn(rowId, function (r) {
        return Object.assign({}, r, {
          invResults: r.invResults.map(function (it) {
            var k = it.itemSource + '|' + it.itemId
            return (k in map) ? Object.assign({}, it, { lastRatePaise: map[k] }) : (it.lastRatePaise === undefined ? Object.assign({}, it, { lastRatePaise: null }) : it)
          })
        })
      })
    })
  }

  // Mirrors ExpenseForm's focusNewItemQty: the row only exists once React has
  // committed it, so retry across a few frames instead of assuming one is
  // enough.
  function focusInvQty(rowId, lineId) {
    var tries = 0
    function attempt() {
      var el = document.getElementById('inv-qty-' + rowId + '-' + lineId)
      if (el) { el.focus(); try { el.select() } catch (_) {} ; return }
      if (++tries < 10) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
  }

  function patchRowFn(rowId, fn) {
    setDeptRows(function (prev) { return prev.map(function (r) { return r.id === rowId ? fn(r) : r }) })
  }

  function addInventoryItem(row, pick) {
    var lineId = nextLineId
    setNextLineId(function (n) { return n + 1 })
    var fallbackRate = pick.ratePaise == null ? '' : pick.ratePaise
    var newLine = { id: lineId, itemSource: pick.itemSource, itemId: pick.itemId, name: pick.name, unit: pick.unit, qty: '', ratePaise: fallbackRate }
    // Line added and the dropdown cleared synchronously, off `prev` rather
    // than the `row` snapshot captured at keydown time -- the old version
    // awaited fn_item_latest_rate before touching state at all, so the
    // dropdown stayed open and fully interactive for the whole round trip;
    // a second Enter/click fired in that window built its own concat off the
    // same stale pre-add array and whichever patch landed last silently
    // erased the other's line (confirmed: holding Enter could drop one).
    patchRowFn(row.id, function (r) {
      return Object.assign({}, r, { inventoryRows: r.inventoryRows.concat([newLine]), invSearch: '', invResults: [], invHlIdx: -1 })
    })
    // The next thing typed after picking an item is its quantity, not another
    // search term -- put the cursor there instead of leaving it in the
    // (now-cleared) search box.
    focusInvQty(row.id, lineId)

    // The real last-purchase rate is a best-effort refinement on top of the
    // catalog fallback already showing -- never blocks the line from
    // appearing or the cursor from moving, and never clobbers a rate the
    // user already typed over it while this was still in flight.
    supabase.rpc('fn_item_latest_rate', { p_item_id: pick.itemId, p_item_source: pick.itemSource }).then(function (res) {
      if (res.error || res.data == null) return
      patchRowFn(row.id, function (r) {
        return Object.assign({}, r, {
          inventoryRows: r.inventoryRows.map(function (l) {
            return (l.id === lineId && l.ratePaise === fallbackRate) ? Object.assign({}, l, { ratePaise: res.data }) : l
          })
        })
      })
    })
  }
  // Kept as the raw typed string (not coerced to a number) so the field can
  // actually be empty — a store requisition that starts every new line at
  // "1" risked someone submitting a qty they never meant to confirm.
  function changeInvQty(row, lineId, e) {
    var q = e.target.value
    patchRow(row.id, {
      inventoryRows: row.inventoryRows.map(function (l) { return l.id === lineId ? Object.assign({}, l, { qty: q }) : l })
    })
  }
  function removeInventoryRow(row, lineId) {
    patchRow(row.id, { inventoryRows: row.inventoryRows.filter(function (l) { return l.id !== lineId }) })
  }
  // Rate is pre-filled from the most recent purchase, but a store
  // requisition needs to accept whatever's actually happening on the
  // ground — let someone override it by hand when the auto-fetched rate
  // isn't right.
  function changeInvRate(row, lineId, e) {
    var raw = e.target.value
    var paise = raw === '' ? '' : Math.round((Number(raw) || 0) * 100)
    patchRow(row.id, {
      inventoryRows: row.inventoryRows.map(function (l) { return l.id === lineId ? Object.assign({}, l, { ratePaise: paise }) : l })
    })
  }

  function addCasualRow(row) {
    var first = casualsFor(row.departmentId, row.subDepartmentId)[0]
    var lineId = nextLineId
    setNextLineId(function (n) { return n + 1 })
    var newLine = { id: lineId, casualRosterId: first ? String(first.id) : '', qty: 1 }
    patchRow(row.id, { casualRows: row.casualRows.concat([newLine]) })
  }
  function changeCasualType(row, lineId, id) {
    patchRow(row.id, {
      casualRows: row.casualRows.map(function (l) { return l.id === lineId ? Object.assign({}, l, { casualRosterId: id }) : l })
    })
  }
  function changeCasualQty(row, lineId, e) {
    var q = Number(e.target.value) || 0
    patchRow(row.id, {
      casualRows: row.casualRows.map(function (l) { return l.id === lineId ? Object.assign({}, l, { qty: q }) : l })
    })
  }
  function removeCasualRow(row, lineId) {
    patchRow(row.id, { casualRows: row.casualRows.filter(function (l) { return l.id !== lineId }) })
  }

  function casualRateFor(id) {
    var c = casualRoster.find(function (x) { return String(x.id) === String(id) })
    return c ? c.rate_paise : 0
  }
  function rowInvSubtotal(row) { return row.inventoryRows.reduce(function (s, l) { return s + (Number(l.qty) || 0) * l.ratePaise }, 0) }
  function rowCasSubtotal(row) { return row.casualRows.reduce(function (s, l) { return s + l.qty * casualRateFor(l.casualRosterId) }, 0) }
  function addExpenseAdjRow(row) {
    var lineId = nextLineId
    setNextLineId(function (n) { return n + 1 })
    var newLine = { id: lineId, expense_type_id: '', expense_sub_type_id: '', meta: {}, amountRupees: '', remarks: '' }
    patchRow(row.id, { expenseRows: (row.expenseRows || []).concat([newLine]) })
  }
  function changeExpenseAdjField(row, lineId, patch) {
    patchRow(row.id, {
      expenseRows: row.expenseRows.map(function (l) { return l.id === lineId ? Object.assign({}, l, patch) : l })
    })
  }
  function removeExpenseAdjRow(row, lineId) {
    patchRow(row.id, { expenseRows: row.expenseRows.filter(function (l) { return l.id !== lineId }) })
  }
  function rowAdjSubtotal(row) {
    return (row.expenseRows || []).reduce(function (s, l) { return s + Math.round((Number(l.amountRupees) || 0) * 100) }, 0)
  }

  function addAddExpenseRow(row) {
    var lineId = nextLineId
    setNextLineId(function (n) { return n + 1 })
    var newLine = { id: lineId, expense_type_id: '', expense_sub_type_id: '', meta: {}, qty: 1, ratePaise: 0, amountPaise: 0, remarks: '', rangeFrom: '', rangeTo: '' }
    // The new line is the one the user's about to fill in, so it opens; every
    // previously-added line collapses to its pill to save space.
    patchRow(row.id, { addExpenseRows: (row.addExpenseRows || []).concat([newLine]), expandedExpenseLineId: lineId })
  }
  function changeAddExpenseField(row, lineId, patch) {
    var updatedLine = null
    patchRow(row.id, {
      addExpenseRows: row.addExpenseRows.map(function (l) {
        if (l.id !== lineId) return l
        updatedLine = Object.assign({}, l, patch)
        return updatedLine
      })
    })
    // Only refetch the reference total when something that actually changes
    // what it should match on was touched — not on every remarks keystroke.
    var refKeys = ['expense_type_id', 'expense_sub_type_id', 'meta', 'rangeFrom', 'rangeTo']
    if (updatedLine && refKeys.some(function (k) { return k in patch })) refreshExpenseRef(lineId, updatedLine)
  }
  // qty/rate drive amount by default, but amount stays independently
  // editable — changing qty or rate recomputes it, changing amount directly
  // only touches amount (matches the "auto-fill, user can override" ask).
  function changeAddExpenseQtyRate(row, lineId, patch) {
    patchRow(row.id, {
      addExpenseRows: row.addExpenseRows.map(function (l) {
        if (l.id !== lineId) return l
        var next = Object.assign({}, l, patch)
        next.amountPaise = Math.round((Number(next.qty) || 0) * (Number(next.ratePaise) || 0))
        return next
      })
    })
  }
  function changeAddExpenseAmount(row, lineId, amountPaise) {
    patchRow(row.id, {
      addExpenseRows: row.addExpenseRows.map(function (l) { return l.id === lineId ? Object.assign({}, l, { amountPaise: amountPaise }) : l })
    })
  }
  function removeAddExpenseRow(row, lineId) {
    patchRow(row.id, { addExpenseRows: row.addExpenseRows.filter(function (l) { return l.id !== lineId }) })
    setExpenseRefRows(function (m) { var n = Object.assign({}, m); delete n[lineId]; return n })
  }
  function rowAddExpenseSubtotal(row) {
    return (row.addExpenseRows || []).reduce(function (s, l) { return s + (Number(l.amountPaise) || 0) }, 0)
  }
  // Only a categorical extra field (select/lookup — a closed set of
  // choices, like KIT-Purchase's "Purchase Type") narrows the match. A
  // free-text/number/date/textarea field (a bill no., a note, an amount)
  // is different on basically every entry by design, so matching on it
  // would make the reference total read ₹0 almost every time — it isn't
  // "filterable" the way a category is, even though it also lives in meta.
  function categoricalMetaKeys(l) {
    var subId = l.expense_sub_type_id ? Number(l.expense_sub_type_id) : null
    if (!subId) return []
    var subType = expenseSubTypes.find(function (s) { return s.id === subId })
    var fields = (subType && Array.isArray(subType.extra_fields)) ? subType.extra_fields : []
    return fields.filter(function (f) { return f.type === 'select' || f.type === 'lookup' }).map(function (f) { return f.key })
  }
  function expenseMetaMatches(l, histMeta) {
    var cm = l.meta || {}, hm = histMeta || {}
    var keys = categoricalMetaKeys(l)
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i]
      if (!cm[k]) continue
      if (hm[k] !== cm[k]) return false
    }
    return true
  }
  // Plain local-date string math throughout — expense_date is a bare SQL
  // date with no time component, so 'YYYY-MM-DD' strings compare
  // chronologically as-is; `today` has to come from local Y/M/D the same
  // way monthStart does, not toISOString() (UTC), or the two drift apart
  // for IST hours before 05:30 and the query's upper bound ends up before
  // its own lower bound on the 1st of the month.
  function expenseRefWindow(l) {
    var now = new Date()
    var monthStart = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-01'
    var today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
    var from = monthStart, to = today
    if (l.rangeFrom && l.rangeTo) {
      if (l.rangeFrom < from) from = l.rangeFrom
      if (l.rangeTo > to) to = l.rangeTo
    }
    return { from: from, to: to, monthStart: monthStart, today: today }
  }
  // Pulls the matching real expenses (company-wide expenses table, not this
  // feature's own requisition lines) for this line's type/sub-type, narrowed
  // server-side to the date window this line currently needs (this month,
  // extended to cover a user-picked range too once one's set), excluding
  // deleted/rejected entries the same way AllExpenses does — those didn't
  // really happen, so they shouldn't count toward "spent so far". The
  // extra-field match itself still happens client-side in monthTotalFor/
  // rangeTotalFor, since which fields even apply is arbitrary per sub-type.
  // expenseRefSeqRef guards against a slower, now-stale response (e.g. from
  // the type picked a moment ago) overwriting a newer one that already
  // landed — only the latest request issued for a given line id is allowed
  // to write its result.
  function refreshExpenseRef(lineId, l) {
    var mySeq = (expenseRefSeqRef.current[lineId] || 0) + 1
    expenseRefSeqRef.current[lineId] = mySeq
    var et = Number(l.expense_type_id) || 0
    if (!et) {
      setExpenseRefRows(function (m) { var n = Object.assign({}, m); delete n[lineId]; return n })
      return
    }
    var sub = l.expense_sub_type_id ? Number(l.expense_sub_type_id) : null
    var win = expenseRefWindow(l)
    var q = supabase.from('expenses').select('metadata, amount_paise, expense_date')
      .eq('expense_type_id', et).gte('expense_date', win.from).lte('expense_date', win.to)
      .is('deleted_at', null).neq('status', 'deleted').neq('status', 'rejected')
    // No sub-type picked yet -> reference the whole type's spend (every real
    // expense has a sub-type, so filtering to "sub-type is null" here would
    // never match anything) rather than scoping to one specific sub-type.
    if (sub) q = q.eq('expense_sub_type_id', sub)
    q.then(function (res) {
      if (expenseRefSeqRef.current[lineId] !== mySeq) return
      setExpenseRefRows(function (m) { var n = Object.assign({}, m); n[lineId] = res.data || []; return n })
    })
  }
  function monthTotalFor(l) {
    var win = expenseRefWindow(l)
    return (expenseRefRows[l.id] || []).filter(function (h) {
      return h.expense_date >= win.monthStart && expenseMetaMatches(l, h.metadata)
    }).reduce(function (s, h) { return s + (h.amount_paise || 0) }, 0)
  }
  // The user-picked fallback period, once the current month has nothing to
  // show — null until both ends of the range are set.
  function rangeTotalFor(l) {
    if (!l.rangeFrom || !l.rangeTo) return null
    return (expenseRefRows[l.id] || []).filter(function (h) {
      return h.expense_date >= l.rangeFrom && h.expense_date <= l.rangeTo && expenseMetaMatches(l, h.metadata)
    }).reduce(function (s, h) { return s + (h.amount_paise || 0) }, 0)
  }
  function expenseLineLabel(l) {
    var et = expenseTypes.find(function (t) { return String(t.id) === String(l.expense_type_id) })
    if (!et) return 'Untitled expense'
    var sub = l.expense_sub_type_id ? expenseSubTypes.find(function (s) { return String(s.id) === String(l.expense_sub_type_id) }) : null
    return et.name + (sub ? ' · ' + sub.name : '')
  }

  // The double entry: crediting an expense sub-type's own ledger (v_ledger)
  // is the other half of debiting it out of this requisition's own total —
  // the same recovered value can't count as cost here AND sit untouched on
  // the sub-type's books, or it's just been invented twice. addExpenseRows
  // is a plain cost line instead (same direction as items/casuals).
  function rowTotal(row) { return rowInvSubtotal(row) + rowCasSubtotal(row) + rowAddExpenseSubtotal(row) - rowAdjSubtotal(row) }

  var grandTotal = deptRows.reduce(function (s, r) { return s + rowTotal(r) }, 0)

  var canSubmit = entryDate && !!venueId && deptRows.length > 0 &&
    deptRows.every(function (r) {
      return r.departmentId && r.subDepartmentId &&
        (r.inventoryRows.length > 0 || r.casualRows.length > 0 || (r.addExpenseRows || []).length > 0 || (r.expenseRows || []).length > 0) &&
        r.inventoryRows.every(function (l) { return Number(l.qty) > 0 }) &&
        r.casualRows.every(function (l) { return Number(l.qty) > 0 }) &&
        (r.addExpenseRows || []).every(function (l) { return l.expense_type_id && Number(l.qty) > 0 && Number(l.amountPaise) > 0 }) &&
        (r.expenseRows || []).every(function (l) { return l.expense_type_id && Number(l.amountRupees) > 0 })
    })
  // Why Submit is greyed out — the first thing still missing, said plainly
  // under the button instead of leaving a dead button to guess at.
  var submitBlocker = (function () {
    if (!entryDate) return 'Pick the entry date.'
    if (!venueId) return 'Pick the venue this is drawing stock from.'
    if (deptRows.length === 0) return 'Add a dept row.'
    for (var i = 0; i < deptRows.length; i++) {
      var r = deptRows[i]
      var tag = 'Dept Row ' + (i + 1) + ': '
      if (!r.departmentId) return tag + 'pick a department.'
      if (!r.subDepartmentId) return tag + 'pick a sub-department.'
      if (r.inventoryRows.length === 0 && r.casualRows.length === 0 && (r.addExpenseRows || []).length === 0 && (r.expenseRows || []).length === 0) return tag + 'add an item, a casual, an expense or a credit.'
      if (!r.inventoryRows.every(function (l) { return Number(l.qty) > 0 })) return tag + 'every item needs a quantity.'
      if (!r.casualRows.every(function (l) { return Number(l.qty) > 0 })) return tag + 'every casual needs a quantity.'
      if (!(r.addExpenseRows || []).every(function (l) { return l.expense_type_id && Number(l.qty) > 0 && Number(l.amountPaise) > 0 })) return tag + 'each added expense needs a type, a quantity and an amount.'
      if (!(r.expenseRows || []).every(function (l) { return l.expense_type_id && Number(l.amountRupees) > 0 })) return tag + 'each credit needs a type and an amount.'
    }
    return ''
  })()

  async function handleSubmit() {
    if (!canSubmit || saving) return
    setSaving(true); setError('')
    try {
      // Any image picked but not yet uploaded goes up first — fail here,
      // before anything is written, rather than after the requisition's
      // already saved with some of its photos missing.
      var deptRowImagePaths = {}
      for (var i = 0; i < deptRows.length; i++) {
        var r = deptRows[i]
        var rowPaths = []
        for (var k = 0; k < (r.reqImages || []).length; k++) {
          var im = r.reqImages[k]
          if (im.file) rowPaths.push(await uploadImage(im.file, 'storereq_dept'))
          else if (im.path) rowPaths.push(im.path)
        }
        deptRowImagePaths[r.id] = rowPaths
      }
      var finalCasualSlipPaths = []
      for (var j = 0; j < casualSlips.length; j++) {
        var cs = casualSlips[j]
        if (cs.file) finalCasualSlipPaths.push(await uploadImage(cs.file, 'storereq_casual'))
        else if (cs.path) finalCasualSlipPaths.push(cs.path)
      }

      var payload = deptRows.map(function (r) {
        return {
          department_id: Number(r.departmentId),
          sub_department_id: Number(r.subDepartmentId),
          section: sectionOptionsFor(r) ? r.section : null,
          remarks: r.remarks ? r.remarks.trim() : null,
          req_no: r.reqNo ? r.reqNo.trim() : null,
          req_image_paths: deptRowImagePaths[r.id] || [],
          items: r.inventoryRows.map(function (l) {
            return { item_source: l.itemSource, item_id: l.itemId, item_name: l.name, unit: l.unit, qty: Number(l.qty) || 0, rate_paise: Number(l.ratePaise) || 0 }
          }),
          casuals: r.casualRows.map(function (l) {
            var c = casualRoster.find(function (x) { return String(x.id) === String(l.casualRosterId) })
            return { casual_roster_id: l.casualRosterId || null, casual_type: c ? c.casual_type : '', qty: Number(l.qty) || 0, rate_paise: c ? c.rate_paise : 0 }
          }),
          expense_lines: (r.addExpenseRows || []).map(function (l) {
            return {
              expense_type_id: Number(l.expense_type_id),
              expense_sub_type_id: l.expense_sub_type_id ? Number(l.expense_sub_type_id) : null,
              qty: Number(l.qty) || 0,
              rate_paise: Number(l.ratePaise) || 0,
              amount_paise: Math.round(Number(l.amountPaise) || 0),
              meta: l.meta || {},
              remarks: l.remarks ? l.remarks.trim() : null,
            }
          }),
          adjustments: (r.expenseRows || []).map(function (l) {
            return {
              expense_type_id: Number(l.expense_type_id),
              expense_sub_type_id: l.expense_sub_type_id ? Number(l.expense_sub_type_id) : null,
              amount_paise: Math.round((Number(l.amountRupees) || 0) * 100),
              meta: l.meta || {},
              remarks: l.remarks ? l.remarks.trim() : null,
            }
          }),
        }
      })
      var res = editId
        ? await supabase.rpc('rpc_update_store_requisition', { p_id: editId, p_date_from: entryDate, p_date_to: entryDate, p_dept_rows: payload, p_event_ids: selectedEventIds, p_requisition_no: requisitionNo, p_casual_slip_paths: finalCasualSlipPaths, p_venue_id: Number(venueId) })
        : await supabase.rpc('rpc_submit_store_requisition', { p_date_from: entryDate, p_date_to: entryDate, p_dept_rows: payload, p_event_ids: selectedEventIds, p_requisition_no: requisitionNo, p_casual_slip_paths: finalCasualSlipPaths, p_venue_id: Number(venueId) })
      if (res.error) { setSaving(false); setError(res.error.message); return }
      if (removedPathsRef.current.length > 0) {
        try { await supabase.storage.from('receipts').remove(removedPathsRef.current) } catch (_) {}
        removedPathsRef.current = []
      }
      try { await logActivity(editId ? 'STORE_REQUISITION_EDIT' : 'STORE_REQUISITION_SUBMIT', entryDate + ' · ' + rupees(grandTotal)) } catch (_) {}
      // Converting from an Ordering Sheet: tell it it's been converted, so it
      // locks (can't be edited further) and its own detail screen can link
      // through to the requisition this just created. Never blocks the
      // requisition itself from having already saved successfully -- a retry
      // of just this call is always safe (rpc_link_ordering_sheet_requisition
      // is idempotent), so a flaky network here is a non-blocking warning,
      // not a failed submit.
      if (!editId && prefill && prefill.orderingSheetId && linkOrderingSheetRef.current && res.data) {
        try {
          var linkRes = await supabase.rpc('rpc_link_ordering_sheet_requisition', { p_sheet_id: prefill.orderingSheetId, p_store_requisition_id: res.data })
          if (linkRes.error) {
            var retryRes = await supabase.rpc('rpc_link_ordering_sheet_requisition', { p_sheet_id: prefill.orderingSheetId, p_store_requisition_id: res.data })
            if (retryRes.error) console.warn('Could not link the Ordering Sheet to this requisition:', retryRes.error.message)
          }
        } catch (linkErr) {
          console.warn('Could not link the Ordering Sheet to this requisition:', linkErr)
        }
      }
      clearDraftAfterSubmit()
      setSaving(false)
      if (onDone) onDone(res.data)
    } catch (err) {
      setSaving(false)
      setError('Image upload failed: ' + (err && err.message ? err.message : err))
    }
  }

  var CARD = 'bg-white border border-gray-200 rounded-2xl p-3.5 space-y-2.5'
  var CTRL = 'w-full h-10 px-3 border border-slate-300 rounded-xl text-sm bg-white text-slate-800 focus:outline-none focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20 disabled:bg-slate-50 disabled:text-slate-400'
  var LABEL = 'block text-[12px] font-semibold text-slate-700 mb-1'
  var REQ = <span className="text-red-500"> *</span>
  // Item / casual line tables: tight columns on a phone, roomier ones once
  // the rows column is wide.
  // Phone: the name takes a full line of its own (LINE_NAME), and Qty /
  // Rate / Total / delete share the line below, so long names never cut off.
  var LINE_GRID = 'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_32px] @3xl:grid-cols-[minmax(0,1fr)_110px_130px_120px_40px]'
  var LINE_NAME = 'min-w-0 col-span-full @3xl:col-span-1'
  var DESK_ONLY = 'hidden @3xl:block'
  // The open sections of a dept row read as one slip: a single box, each
  // section marked by a thin colour bar (violet stock, sky casuals, green
  // credits), every amount in one Total column so the eye runs straight down.
  var TH = 'text-[12px] font-medium text-slate-500'
  var NUM_IN = 'w-full h-9 px-2 text-right border border-slate-200 rounded-lg bg-slate-50/70 text-slate-900 tabular-nums hover:border-slate-300 focus:outline-none focus:bg-white focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20'
  var DEL_BTN = 'justify-self-end w-8 h-8 rounded-lg text-red-500 flex items-center justify-center hover:bg-red-50 hover:text-red-600 transition-colors'
  var ADD_LINE = 'w-full h-10 inline-flex items-center gap-2 px-3 rounded-lg border border-dashed text-[13px] font-semibold transition-colors '
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many) }
  // Each section its own box with a colour of its own — a thick left edge
  // and a tinted heading band — so stock, casuals and credits never blur
  // into one another.
  var TONES = {
    violet: { box: 'rounded-xl border border-slate-200 border-l-4 border-l-violet-500 bg-white', head: 'bg-violet-50 border-violet-100', icon: 'text-violet-600', name: 'box' },
    sky: { box: 'rounded-xl border border-slate-200 border-l-4 border-l-sky-500 bg-white', head: 'bg-sky-50 border-sky-100', icon: 'text-sky-600', name: 'users' },
    amber: { box: 'rounded-xl border border-slate-200 border-l-4 border-l-amber-500 bg-white', head: 'bg-amber-50 border-amber-100', icon: 'text-amber-600', name: 'receipt' },
    emerald: { box: 'rounded-xl border border-slate-200 border-l-4 border-l-emerald-500 bg-white', head: 'bg-emerald-50 border-emerald-100', icon: 'text-emerald-600', name: 'filter' },
  }
  // "Add Expense" lines are always scoped to Catering + Venue's own
  // expense-type catalog, regardless of this dept row's own Department (same
  // convention the contract-events query above already uses:
  // .in('department', ['Venue', 'Catering'])).
  var addExpenseDeptIds = departments.filter(function (d) { return d.name === 'Catering' || d.name === 'Venue' }).map(function (d) { return d.id })
  // department_id isn't the only way an expense type resolves to a
  // department — v_ledger (00166) falls back through sub_department_id the
  // same way, so a type set up that way needs the same fallback here or it
  // silently drops out of the Catering/Venue list.
  var addExpenseTypes = expenseTypes.filter(function (t) {
    if (addExpenseDeptIds.indexOf(t.department_id) !== -1) return true
    if (!t.sub_department_id) return false
    var sd = subDepartments.find(function (s) { return s.id === t.sub_department_id })
    return !!sd && addExpenseDeptIds.indexOf(sd.department_id) !== -1
  })
  // Closes a section and drops its lines, so nothing hidden still counts in
  // the row total. Asks first only when there are lines to lose.
  function closeSection(row, showKey, linesKey, what) {
    var n = (row[linesKey] || []).length
    if (n > 0 && !window.confirm('Remove ' + plural(n, what[0], what[1]) + ' from this row?')) return
    var patch = {}
    patch[showKey] = false
    patch[linesKey] = []
    patchRow(row.id, patch)
  }
  function sectionHead(tone, title, countText, note, onClose) {
    var t = TONES[tone]
    return (
      <div className={'px-4 py-2.5 border-b rounded-tr-[11px] ' + t.head}>
        <p className="flex items-center gap-2">
          <Icon name={t.name} size={16} className={'shrink-0 ' + t.icon} />
          <span className="text-[14px] font-bold text-slate-900">{title}</span>
          {countText && <span className="text-[12px] font-medium text-slate-500">{countText}</span>}
          {onClose && (
            <button type="button" onClick={onClose} aria-label={'Close ' + title} title="Remove section"
              className="ml-auto -mr-1.5 w-7 h-7 shrink-0 rounded-lg inline-flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-white/70 transition-colors">
              <Icon name="close" size={14} />
            </button>
          )}
        </p>
        {note && <p className="mt-0.5 pl-6 text-[12px] text-slate-500">{note}</p>}
      </div>
    )
  }
  function subtotalLine(label, value, tone) {
    return (
      <div className={LINE_GRID + ' gap-2.5 items-baseline px-4 py-2.5 border-t border-dashed border-slate-200'}>
        <span className="col-span-2 @3xl:col-span-1 text-[12.5px] font-medium text-slate-500">{label}</span>
        <span className={DESK_ONLY} /><span className={DESK_ONLY} />
        <span className={'text-right text-[14.5px] font-bold tabular-nums ' + (tone || 'text-slate-900')}>{value}</span>
        <span />
      </div>
    )
  }

  return (
    // Full width. Wide screen: the dept rows in a card on the left; entry
    // details, the summary and the submit buttons in a column on the right.
    <div className="@container space-y-4 w-full">
      {/* The title, and in edit mode the only other way out besides the
          Cancel button at the very bottom of what can be a long form.
          Deliberately NOT container-query-gated to a "wide screen" variant
          anymore -- two earlier attempts at a width-conditional version
          (one hidden on narrow screens, one only on wide) both turned out
          to depend on a breakpoint that doesn't reliably clear real-world
          widths once OS display scaling or browser zoom is in play, so
          neither reliably showed at all. One row, always rendered, always
          sticky under the shell's own top bar (--app-header-h), works the
          same regardless of screen size or scaling. */}
      <div className="flex items-center gap-2.5 sticky z-10 bg-white pb-2 -mt-1 border-b border-slate-100"
        style={{ top: 'var(--app-header-h, 0px)' }}>
        {editId && (
          <button type="button" onClick={onCancel} aria-label="Back to Store Requisitions"
            className="shrink-0 w-9 h-9 rounded-xl border border-slate-200 bg-white flex items-center justify-center text-slate-600 hover:bg-slate-50 hover:text-slate-900">
            <Icon name="arrowLeft" size={15} />
          </button>
        )}
        <h2 className="text-[19px] font-bold text-slate-900">{editId ? 'Edit Store Requisition' : 'New Store Requisition'}</h2>
      </div>

      {!editId && draftRestorable && (
        <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <p className="text-[13px] font-bold text-indigo-900 leading-snug">
              {prefillSeed ? 'You also have an unsaved draft' : 'Restore your previous data?'}
            </p>
            <p className="text-[11px] font-medium text-indigo-500/90 tabular-nums">
              {prefillSeed
                ? 'Restoring it replaces the items brought in from the ' + (prefill.orderingSheetId ? 'Ordering Sheet' : 'transfer')
                : <>Last saved {formatDraftAge(draftRestorable.savedAt)} · {(draftRestorable.deptRows || []).length} row{(draftRestorable.deptRows || []).length === 1 ? '' : 's'}</>}
            </p>
          </div>
          <div className="flex gap-2 shrink-0">
            <button type="button" onClick={restoreDraft}
              className="inline-flex items-center gap-1.5 h-9 px-4 rounded-lg text-[13px] font-bold text-white bg-indigo-600 hover:bg-indigo-700 transition-colors">
              <Icon name="undo" size={14} /> {prefillSeed ? 'Open draft instead' : 'Restore'}
            </button>
            <button type="button" onClick={discardDraft}
              className="inline-flex items-center justify-center h-9 px-4 rounded-lg text-[13px] font-bold text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 transition-colors">
              {prefillSeed ? 'Discard draft' : 'Start fresh'}
            </button>
          </div>
        </div>
      )}

      {!editId && !draftRestorable && draftSavedAt && (
        <div className="flex justify-end">
          <div className="inline-flex items-center h-9 rounded-full overflow-hidden text-[13px] bg-gray-100 border border-gray-200">
            <span className="inline-flex items-center gap-2 pl-3.5 pr-3 font-semibold text-gray-700 whitespace-nowrap">
              <span className="relative flex w-2 h-2">
                <span key={draftSavedAt} style={{ animationIterationCount: 2 }}
                  className="absolute inset-0 rounded-full bg-emerald-500 opacity-60 animate-ping motion-reduce:hidden" />
                <span className="relative w-2 h-2 rounded-full bg-emerald-500" />
              </span>
              Draft saved
              <span className="font-medium text-gray-400">{formatDraftAge(draftSavedAt + draftTick * 0)}</span>
            </span>
            <span aria-hidden="true" className="w-px h-4 bg-gray-300" />
            <button type="button" onClick={confirmDiscardDraft} aria-label="Discard saved draft"
              className="inline-flex items-center gap-1.5 h-full pl-3 pr-3.5 font-semibold text-gray-500 hover:bg-red-50 hover:text-red-600 transition-colors">
              <Icon name="trash" size={14} /> Clear
            </button>
          </div>
        </div>
      )}

      {error && <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>}

      {loadingExisting && <p className="text-gray-400 text-sm text-center py-8">Loading…</p>}

      {!loadingExisting && <>

      <div className="grid gap-4 items-start @5xl:grid-cols-[minmax(0,1fr)_minmax(320px,360px)]">

      {/* The dept rows: a card of their own, the wide left column */}
      <div className="min-w-0 space-y-4 order-2 @5xl:col-start-1 @5xl:row-start-1">
      <div className="@container rounded-2xl border border-slate-200 bg-white p-4 @lg:p-5 shadow-[0_1px_3px_rgba(15,23,42,0.06)] space-y-4">

      {deptRows.map(function (row, idx) {
        var isKitchen = isKitchenRow(row)
        var sectionOptions = sectionOptionsFor(row)
        var sectionLabel = isKitchen ? 'Section' : 'Location'
        var deptName = (departments.find(function (d) { return String(d.id) === String(row.departmentId) }) || {}).name || ''
        var subDeptName = (subDepartments.find(function (sd) { return String(sd.id) === String(row.subDepartmentId) }) || {}).name || ''
        var isOpen = expandedRowId === row.id
        var itemCount = row.inventoryRows.length
        var casualCount = row.casualRows.length
        var addExpenseCount = (row.addExpenseRows || []).length
        var adjCount = (row.expenseRows || []).length

        // Collapsed: a one-line summary bar — department, what's on it, its
        // total — not the full field set. Every row but the one being
        // actively edited renders this instead.
        if (!isOpen) {
          return (
            <div key={row.id} onClick={function () { toggleRowExpanded(row.id) }}
              className="bg-white border border-gray-200 rounded-2xl px-4 py-3 flex items-center justify-between gap-3 cursor-pointer hover:border-indigo-300 transition-colors">
              <div className="min-w-0">
                <p className="text-sm font-bold text-gray-900 wrap-break-word">
                  {deptName ? (deptName + (subDeptName ? ' · ' + subDeptName : '') + (row.section ? ' · ' + row.section : '')) : ('Dept Row ' + (idx + 1))}
                </p>
                <div className="flex flex-wrap gap-1.5 mt-1">
                  {row.reqNo && row.reqNo.trim() && <span className="text-[10px] font-bold text-violet-700 bg-violet-50 rounded-full px-2 py-0.5">Req #{row.reqNo.trim()}</span>}
                  {itemCount > 0 && <span className="text-[10px] font-bold text-gray-500 bg-gray-100 rounded-full px-2 py-0.5">{itemCount} item{itemCount === 1 ? '' : 's'}</span>}
                  {casualCount > 0 && <span className="text-[10px] font-bold text-gray-500 bg-gray-100 rounded-full px-2 py-0.5">{casualCount} casual{casualCount === 1 ? '' : 's'}</span>}
                  {addExpenseCount > 0 && <span className="text-[10px] font-bold text-amber-700 bg-amber-50 rounded-full px-2 py-0.5">{addExpenseCount} expense{addExpenseCount === 1 ? '' : 's'}</span>}
                  {adjCount > 0 && <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 rounded-full px-2 py-0.5">{adjCount} adjustment{adjCount === 1 ? '' : 's'}</span>}
                  {itemCount === 0 && casualCount === 0 && addExpenseCount === 0 && adjCount === 0 && <span className="text-[10px] text-gray-400">Empty — tap to fill in</span>}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <p className="text-sm font-bold text-indigo-600 whitespace-nowrap">{rupees(rowTotal(row))}</p>
                <button onClick={function (e) { e.stopPropagation(); removeDeptRow(row.id) }} aria-label="Remove row"
                  className="w-7 h-7 rounded-lg bg-red-50 text-red-600 flex items-center justify-center hover:bg-red-100">
                  <Icon name="close" size={13} />
                </button>
                <Icon name="chevronDown" size={14} className="text-gray-400" />
              </div>
            </div>
          )
        }

        return (
          <div key={row.id} className="rounded-2xl border border-violet-100 bg-white">
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-t-2xl bg-violet-50 border-b border-violet-100 cursor-pointer" onClick={function () { toggleRowExpanded(row.id) }}>
              <p className="min-w-0 flex items-center gap-2.5 text-[15px] font-bold text-slate-900">
                <span className="shrink-0 w-8 h-8 rounded-lg bg-white border border-violet-100 text-violet-600 inline-flex items-center justify-center"><Icon name="list" size={16} /></span>
                <span className="min-w-0 wrap-break-word">Dept Row {idx + 1}{deptName ? <span className="font-semibold text-slate-500">{' · ' + deptName + (subDeptName ? ' · ' + subDeptName : '') + (row.section ? ' · ' + row.section : '')}</span> : null}</span>
              </p>
              <div className="shrink-0 flex items-center gap-1.5">
                <button onClick={function (e) { e.stopPropagation(); removeDeptRow(row.id) }} aria-label="Remove row"
                  className="w-8 h-8 rounded-lg bg-white border border-red-100 text-red-500 flex items-center justify-center hover:bg-red-50">
                  <Icon name="trash" size={14} />
                </button>
                <span className="w-8 h-8 inline-flex items-center justify-center text-slate-500"><Icon name="chevronUp" size={16} /></span>
              </div>
            </div>

            <div className="p-3.5 @lg:p-4 space-y-4">
              <div className={'grid grid-cols-1 sm:grid-cols-2 gap-3 ' + (sectionOptions ? '@3xl:grid-cols-4' : '@3xl:grid-cols-3')}>
                <div>
                  <label className={LABEL}>Department{REQ}</label>
                  <SmartSelect value={row.departmentId} onChange={function (e) { onChangeDepartment(row.id, e) }} className={CTRL}>
                    <option value="">Select Department</option>
                    {departments.map(function (d) { return <option key={d.id} value={d.id}>{d.name}</option> })}
                  </SmartSelect>
                </div>
                <div>
                  <label className={LABEL}>Sub-Department{REQ}</label>
                  <SmartSelect value={row.subDepartmentId} onChange={function (e) { onChangeSubDepartment(row.id, e) }} disabled={!row.departmentId} className={CTRL}>
                    <option value="">Select Sub-Department</option>
                    {subDeptsFor(row.departmentId).map(function (sd) { return <option key={sd.id} value={sd.id}>{sd.name}</option> })}
                  </SmartSelect>
                </div>
                {sectionOptions && (
                  <div>
                    <label className={LABEL}>{sectionLabel}</label>
                    <SmartSelect value={row.section} onChange={function (e) { onChangeSection(row.id, e) }} className={CTRL + ' bg-amber-50 border-amber-300'}>
                      <option value="">Select…</option>
                      {sectionOptions.map(function (s) { return <option key={s} value={s}>{s}</option> })}
                    </SmartSelect>
                  </div>
                )}
                <div>
                  <label className={LABEL}>Req No. (Optional)</label>
                  <input type="text" value={row.reqNo} onChange={function (e) { onChangeReqNo(row.id, e) }}
                    placeholder="Slip number" className={CTRL} style={{ fontSize: '16px' }} />
                </div>
              </div>

              <div className="grid grid-cols-1 @3xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-3">
                <div className="flex flex-col">
                  <label className={LABEL}>Remarks</label>
                  <textarea value={row.remarks} onChange={function (e) { onChangeRemarks(row.id, e) }} rows={3}
                    placeholder="Optional note for this row…"
                    className="flex-1 w-full min-h-[88px] px-3 py-2.5 border border-slate-300 rounded-xl text-sm bg-white text-slate-800 resize-y focus:outline-none focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20"
                    style={{ fontSize: '16px' }} />
                </div>
                <div className="flex flex-col">
                  <label className={LABEL}>Req Images (Optional)</label>
                  {(row.reqImages || []).length === 0 ? (
                    <label className="flex-1 min-h-[88px] rounded-xl border-2 border-dashed border-violet-200 bg-violet-50/30 flex flex-col items-center justify-center gap-0.5 text-center cursor-pointer hover:bg-violet-50 transition-colors">
                      <Icon name="camera" size={20} className="text-violet-500" />
                      <span className="mt-1 text-[13px] font-semibold text-slate-700">Upload Image</span>
                      <span className="text-[11px] text-slate-400">Photo or JPG / PNG</span>
                      <input type="file" accept="image/*" capture="environment" multiple className="hidden" onChange={function (e) { onPickReqImages(row, e) }} />
                    </label>
                  ) : (
                    <div className="flex-1 min-h-[88px] rounded-xl border border-slate-200 bg-slate-50/60 p-2 flex flex-wrap content-start gap-2">
                      {(row.reqImages || []).map(function (im) {
                        return (
                          <div key={im.id} className="relative w-14 h-14 shrink-0">
                            <a href={im.previewUrl} target="_blank" rel="noreferrer">
                              <img src={im.previewUrl} alt="Requisition slip" className="w-14 h-14 object-cover rounded-lg border border-slate-300" />
                            </a>
                            <button type="button" onClick={function () { removeReqImage(row, im.id) }} aria-label="Remove image"
                              className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-red-600 text-white flex items-center justify-center shadow">
                              <Icon name="close" size={8} />
                            </button>
                          </div>
                        )
                      })}
                      <label className="w-14 h-14 shrink-0 rounded-lg border-2 border-dashed border-violet-200 flex items-center justify-center text-violet-500 cursor-pointer hover:bg-violet-50" title="Add image">
                        <Icon name="plus" size={16} />
                        <input type="file" accept="image/*" capture="environment" multiple className="hidden" onChange={function (e) { onPickReqImages(row, e) }} />
                      </label>
                    </div>
                  )}
                </div>
              </div>

              {/* what to add to this row, and its total; a picked one opens just below */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100">
                <div className="w-full sm:w-auto sm:flex-1 grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <button onClick={function () { patchRow(row.id, { showInventory: !row.showInventory }) }}
                    className={'inline-flex items-center justify-center gap-2 h-10 px-3 sm:px-4 rounded-xl border text-[13px] font-semibold whitespace-nowrap transition-colors ' + (row.showInventory ? 'bg-violet-50 border-violet-300 text-violet-700' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50')}>
                    <Icon name="box" size={15} /> Add Inventory
                  </button>
                  <button onClick={function () { patchRow(row.id, { showCasual: !row.showCasual }) }}
                    className={'inline-flex items-center justify-center gap-2 h-10 px-3 sm:px-4 rounded-xl border text-[13px] font-semibold whitespace-nowrap transition-colors ' + (row.showCasual ? 'bg-violet-50 border-violet-300 text-violet-700' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50')}>
                    <Icon name="users" size={15} /> Add Casual
                  </button>
                  <button onClick={function () { patchRow(row.id, { showAddExpense: !row.showAddExpense }) }}
                    className={'inline-flex items-center justify-center gap-2 h-10 px-3 sm:px-4 rounded-xl border text-[13px] font-semibold whitespace-nowrap transition-colors ' + (row.showAddExpense ? 'bg-amber-50 border-amber-300 text-amber-700' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50')}>
                    <Icon name="receipt" size={15} /> Add Expense
                  </button>
                  <button onClick={function () { patchRow(row.id, { showExpense: !row.showExpense }) }}
                    className={'inline-flex items-center justify-center gap-2 h-10 px-3 sm:px-4 rounded-xl border text-[13px] font-semibold whitespace-nowrap transition-colors ' + (row.showExpense ? 'bg-emerald-50 border-emerald-300 text-emerald-700' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50')}>
                    <Icon name="filter" size={15} /> Adjust Expense
                  </button>
                </div>
                <p className="ml-auto text-[14px] font-semibold text-slate-700">Row Total: <span className="text-[18px] font-bold text-violet-600 tabular-nums">{rupees(rowTotal(row))}</span></p>
              </div>

            {(row.showInventory || row.showCasual || row.showAddExpense || row.showExpense) && (
            <div className="space-y-3">

            {row.showInventory && (
              <div className={TONES.violet.box}>
                {sectionHead('violet', 'Inventory used', row.inventoryRows.length ? plural(row.inventoryRows.length, 'item', 'items') : '', null,
                  function () { closeSection(row, 'showInventory', 'inventoryRows', ['item', 'items']) })}
                {row.inventoryRows.length > 0 && (
                  <>
                    <div className={LINE_GRID + ' gap-2.5 px-4 pt-2.5 pb-1.5 border-b border-slate-100'}>
                      <span className={TH + ' ' + DESK_ONLY}>Item</span>
                      <span className={TH + ' text-right'}>Qty</span>
                      <span className={TH + ' text-right'}>Rate</span>
                      <span className={TH + ' text-right'}>Total</span>
                      <span></span>
                    </div>
                    {row.inventoryRows.map(function (l, i) {
                      return (
                        <div key={l.id} className={LINE_GRID + ' gap-2.5 items-center px-4 py-2 hover:bg-violet-50/30 ' + (i > 0 ? 'border-t border-slate-100' : '')}>
                          <div className={LINE_NAME}>
                            <p className="font-semibold text-[13.5px] text-slate-900 wrap-break-word" title={l.name}>{l.name}</p>
                            <p className="text-[12px] text-slate-500">{l.unit}</p>
                          </div>
                          <input id={'inv-qty-' + row.id + '-' + l.id} type="number" value={l.qty} onChange={function (e) { changeInvQty(row, l.id, e) }} placeholder="0" aria-label="Quantity"
                            className={NUM_IN} style={{ fontSize: '15px' }} />
                          <span className="relative">
                            <span aria-hidden="true" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[13px] text-slate-400 pointer-events-none">₹</span>
                            <input type="number" value={l.ratePaise === '' ? '' : l.ratePaise / 100} onChange={function (e) { changeInvRate(row, l.id, e) }} placeholder="0" aria-label="Rate"
                              className={NUM_IN + ' pl-6'} style={{ fontSize: '15px' }} />
                          </span>
                          <p className="text-right text-[14px] font-bold text-slate-900 tabular-nums truncate">{rupees((Number(l.qty) || 0) * l.ratePaise)}</p>
                          <button onClick={function () { removeInventoryRow(row, l.id) }} aria-label={'Remove ' + l.name} title="Remove" className={DEL_BTN}>
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      )
                    })}
                  </>
                )}
                {/* the next line of the slip: type to find an item */}
                <div ref={invSearchWrapRef} className={'relative px-4 py-2.5 ' + (row.inventoryRows.length ? 'border-t border-slate-100' : '')}>
                  <span aria-hidden="true" className="absolute left-7 top-1/2 -translate-y-1/2 text-violet-500 pointer-events-none"><Icon name="search" size={15} /></span>
                  <input type="text" value={row.invSearch} onChange={function (e) { onInvSearchChange(row.id, e) }}
                    onKeyDown={function (e) {
                      if (row.invResults.length === 0) return
                      if (e.key === 'ArrowDown') {
                        e.preventDefault()
                        patchRow(row.id, { invHlIdx: Math.min((row.invHlIdx == null ? -1 : row.invHlIdx) + 1, row.invResults.length - 1) })
                      } else if (e.key === 'ArrowUp') {
                        e.preventDefault()
                        patchRow(row.id, { invHlIdx: Math.max((row.invHlIdx == null ? -1 : row.invHlIdx) - 1, 0) })
                      } else if (e.key === 'Enter') {
                        if (row.invHlIdx >= 0 && row.invHlIdx < row.invResults.length) {
                          e.preventDefault()
                          addInventoryItem(row, row.invResults[row.invHlIdx])
                        }
                      } else if (e.key === 'Escape') {
                        patchRow(row.id, { invResults: [], invHlIdx: -1 })
                      }
                    }}
                    placeholder={row.inventoryRows.length ? 'Add another item…' : 'Search for an item to add…'}
                    className="w-full h-10 pl-9 pr-3 rounded-lg border border-dashed border-violet-300 bg-violet-50/30 text-sm text-slate-800 placeholder:text-violet-700/60 focus:outline-none focus:border-solid focus:border-violet-500 focus:bg-white focus:ring-2 focus:ring-violet-500/20"
                    style={{ fontSize: '16px' }} />
                  {row.invResults.length > 0 && (
                    <div className="absolute z-20 left-4 right-4 top-full -mt-1 bg-white border border-slate-200 rounded-xl shadow-[0_12px_28px_-8px_rgba(15,23,42,0.25)] max-h-72 overflow-y-auto">
                      {row.invResults.map(function (r, rIdx) {
                        return (
                          <button key={r.itemSource + ':' + r.itemId} type="button"
                            ref={function (el) { if (el && rIdx === row.invHlIdx) el.scrollIntoView({ block: 'nearest' }) }}
                            onMouseEnter={function () { patchRow(row.id, { invHlIdx: rIdx }) }}
                            onClick={function () { addInventoryItem(row, r) }}
                            className={'flex w-full flex-col gap-1 px-3.5 py-2.5 text-left text-[13.5px] border-b border-slate-100 last:border-0 ' +
                              (rIdx === row.invHlIdx ? 'bg-violet-50' : 'hover:bg-violet-50')}>
                            <div className="flex items-start justify-between gap-3">
                              <span className="min-w-0 wrap-break-word font-semibold text-slate-800">{r.name}</span>
                              <span className="shrink-0 text-[12px] text-slate-500">{r.unit}</span>
                            </div>
                            <div className="flex items-center justify-between gap-3 text-[11px]">
                              <span className={r.stockQty > 0 ? 'text-slate-500' : 'font-semibold text-amber-600'}>
                                {r.stockQty > 0 ? ('Stock: ' + r.stockQty + ' ' + r.unit) : 'Out of stock'}
                              </span>
                              {r.lastRatePaise !== undefined && (
                                <span className="shrink-0 font-semibold text-slate-600">
                                  {r.lastRatePaise != null ? ('Last: ' + rupees(r.lastRatePaise)) : 'No purchase yet'}
                                </span>
                              )}
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
                {row.inventoryRows.length > 0 && subtotalLine('Inventory subtotal', rupees(rowInvSubtotal(row)))}
              </div>
            )}

            {row.showCasual && (
              <div className={TONES.sky.box}>
                {sectionHead('sky', 'Casuals used', row.casualRows.length ? plural(row.casualRows.length, 'role', 'roles') : '', null,
                  function () { closeSection(row, 'showCasual', 'casualRows', ['casual', 'casuals']) })}
                {row.casualRows.length > 0 && (
                  <>
                    <div className={LINE_GRID + ' gap-2.5 px-4 pt-2.5 pb-1.5 border-b border-slate-100'}>
                      <span className={TH + ' ' + DESK_ONLY}>Role</span>
                      <span className={TH + ' text-right'}>Qty</span>
                      <span className={TH + ' text-right'}>Rate</span>
                      <span className={TH + ' text-right'}>Total</span>
                      <span></span>
                    </div>
                    {row.casualRows.map(function (l, i) {
                      var rate = casualRateFor(l.casualRosterId)
                      return (
                        <div key={l.id} className={LINE_GRID + ' gap-2.5 items-center px-4 py-2 hover:bg-sky-50/30 ' + (i > 0 ? 'border-t border-slate-100' : '')}>
                          <div className={LINE_NAME}>
                            <SearchDropdown noVoice
                              items={casualsFor(row.departmentId, row.subDepartmentId).map(function (c) { return { value: String(c.id), label: c.casual_type } })}
                              value={l.casualRosterId}
                              onChange={function (v) { changeCasualType(row, l.id, v) }}
                              placeholder="Search role..." />
                          </div>
                          <input type="number" value={l.qty} onChange={function (e) { changeCasualQty(row, l.id, e) }} aria-label="Quantity"
                            className={NUM_IN} style={{ fontSize: '15px' }} />
                          <p className="text-right text-[13px] font-medium text-slate-500 tabular-nums truncate">{rupees(rate)}</p>
                          <p className="text-right text-[14px] font-bold text-slate-900 tabular-nums truncate">{rupees(l.qty * rate)}</p>
                          <button onClick={function () { removeCasualRow(row, l.id) }} aria-label="Remove casual" title="Remove" className={DEL_BTN}>
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      )
                    })}
                  </>
                )}
                <div className={'px-4 py-2.5 ' + (row.casualRows.length ? 'border-t border-slate-100' : '')}>
                  <button onClick={function () { addCasualRow(row) }} disabled={!row.departmentId}
                    className={ADD_LINE + 'border-sky-300 bg-sky-50/30 text-sky-700 hover:bg-sky-50 hover:border-sky-400 disabled:border-slate-200 disabled:bg-slate-50 disabled:text-slate-400 disabled:cursor-not-allowed'}>
                    <Icon name="plus" size={15} />
                    {!row.departmentId ? 'Pick a department to add casuals' : row.casualRows.length ? 'Add another casual' : 'Add a casual'}
                  </button>
                </div>
                {row.casualRows.length > 0 && subtotalLine('Casual subtotal', rupees(rowCasSubtotal(row)))}
              </div>
            )}

            {row.showAddExpense && (
              <div className={TONES.amber.box}>
                {sectionHead('amber', 'Expenses added', (row.addExpenseRows || []).length ? plural(row.addExpenseRows.length, 'expense', 'expenses') : '',
                  '',
                  function () { closeSection(row, 'showAddExpense', 'addExpenseRows', ['expense', 'expenses']) })}
                {(row.addExpenseRows || []).map(function (l) {
                  var isLineOpen = row.expandedExpenseLineId === l.id
                  // Every line but the one being actively edited collapses to
                  // a one-line pill — the user asked for this to save space
                  // once a row has more than one expense on it.
                  if (!isLineOpen) {
                    return (
                      <div key={l.id} onClick={function () { patchRow(row.id, { expandedExpenseLineId: l.id }) }}
                        className="mx-4 my-2 px-3 py-2 rounded-lg border border-amber-200 bg-amber-50/60 flex items-center justify-between gap-3 cursor-pointer hover:border-amber-300 transition-colors">
                        <span className="min-w-0 text-[13px] font-semibold text-slate-800 truncate">{expenseLineLabel(l)}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[13px] font-bold text-slate-900">{rupees(l.amountPaise)}</span>
                          <button onClick={function (e) { e.stopPropagation(); removeAddExpenseRow(row, l.id) }} aria-label="Remove expense" title="Remove" className={DEL_BTN}>
                            <Icon name="trash" size={13} />
                          </button>
                          <Icon name="chevronDown" size={13} className="text-slate-400" />
                        </div>
                      </div>
                    )
                  }
                  var monthSoFar = l.expense_type_id ? monthTotalFor(l) : 0
                  var rangeTotal = l.expense_type_id ? rangeTotalFor(l) : null
                  return (
                    <div key={l.id} className="px-4 py-2.5 border-b border-slate-100 space-y-2">
                      <ExpenseTypeFields value={l} noVoice pair
                        onChange={function (patch) { changeAddExpenseField(row, l.id, patch) }}
                        expTypes={addExpenseTypes} expSubTypes={expenseSubTypes}
                        vendors={vendors} venues={venues} employees={employees} staff={staff} />
                      {l.expense_type_id && (monthSoFar > 0 ? (
                        <p className="text-[12px] text-slate-500">This month so far: <span className="font-semibold text-slate-700">{rupees(monthSoFar)}</span></p>
                      ) : (l.showRange || l.rangeFrom || l.rangeTo) ? (
                        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5">
                          <input type="date" value={l.rangeFrom || ''} aria-label="Check from date"
                            onChange={function (e) { changeAddExpenseField(row, l.id, { rangeFrom: e.target.value }) }}
                            className="w-full min-w-0 h-8 px-1.5 bg-white border border-slate-200 rounded-md text-[12px] text-slate-700 focus:outline-none focus:border-violet-500" />
                          <span className="text-[11px] text-slate-400">to</span>
                          <input type="date" value={l.rangeTo || ''} aria-label="Check to date"
                            onChange={function (e) { changeAddExpenseField(row, l.id, { rangeTo: e.target.value }) }}
                            className="w-full min-w-0 h-8 px-1.5 bg-white border border-slate-200 rounded-md text-[12px] text-slate-700 focus:outline-none focus:border-violet-500" />
                          {rangeTotal !== null && (
                            <p className="col-span-3 text-[12px] text-slate-500">Period total <span className="font-bold text-slate-800">{rupees(rangeTotal)}</span></p>
                          )}
                        </div>
                      ) : (
                        <p className="text-[12px] text-slate-500">
                          No expense this month ·{' '}
                          <button type="button" onClick={function () { changeAddExpenseField(row, l.id, { showRange: true }) }}
                            className="font-semibold text-violet-600 hover:text-violet-700">Check another period</button>
                        </p>
                      ))}
                      <div className="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1fr)_minmax(0,1.2fr)] gap-2">
                        <span className="relative">
                          <span aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-[11px] font-medium text-slate-400 pointer-events-none">Qty</span>
                          <input type="number" value={l.qty} onChange={function (e) { changeAddExpenseQtyRate(row, l.id, { qty: Number(e.target.value) || 0 }) }} placeholder="0" aria-label="Quantity"
                            className={NUM_IN + ' pl-8'} style={{ fontSize: '15px' }} />
                        </span>
                        <span className="relative">
                          <span aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-[11px] font-medium text-slate-400 pointer-events-none">Rate</span>
                          <input type="number" value={l.ratePaise === '' ? '' : l.ratePaise / 100} onChange={function (e) { changeAddExpenseQtyRate(row, l.id, { ratePaise: Math.round((Number(e.target.value) || 0) * 100) }) }} placeholder="0" aria-label="Rate"
                            className={NUM_IN + ' pl-9'} style={{ fontSize: '15px' }} />
                        </span>
                        <span className="relative">
                          <span aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-[11px] font-medium text-slate-400 pointer-events-none">Amt</span>
                          <input type="number" value={l.amountPaise === '' ? '' : l.amountPaise / 100} onChange={function (e) { changeAddExpenseAmount(row, l.id, Math.round((Number(e.target.value) || 0) * 100)) }} placeholder="0" aria-label="Amount"
                            className={NUM_IN + ' pl-9 font-bold text-slate-900'} style={{ fontSize: '15px' }} />
                        </span>
                      </div>
                      <div className="flex items-center gap-1">
                        <div className="flex-1 min-w-0">
                          <VoiceInput value={l.remarks} onChange={function (e) { changeAddExpenseField(row, l.id, { remarks: e.target.value }) }}
                            placeholder="Remarks (optional)" aria-label="Remarks"
                            className={CTRL.replace('h-10', 'h-9')} style={{ fontSize: '15px' }} />
                        </div>
                        {(row.addExpenseRows || []).length > 1 && (
                          <button onClick={function () { patchRow(row.id, { expandedExpenseLineId: null }) }} aria-label="Collapse expense" title="Collapse"
                            className={DEL_BTN + ' shrink-0 text-slate-400 hover:text-slate-600 hover:bg-slate-50'}>
                            <Icon name="chevronUp" size={14} />
                          </button>
                        )}
                        <button onClick={function () { removeAddExpenseRow(row, l.id) }} aria-label="Remove expense" title="Remove" className={DEL_BTN + ' shrink-0'}>
                          <Icon name="trash" size={14} />
                        </button>
                      </div>
                    </div>
                  )
                })}
                <div className="px-4 py-2.5">
                  <button onClick={function () { addAddExpenseRow(row) }}
                    className={ADD_LINE + 'border-amber-300 bg-amber-50/30 text-amber-700 hover:bg-amber-50 hover:border-amber-400'}>
                    <Icon name="plus" size={15} />
                    {(row.addExpenseRows || []).length ? 'Add another expense' : 'Add an expense'}
                  </button>
                </div>
                {(row.addExpenseRows || []).length > 0 && subtotalLine('Expense subtotal', rupees(rowAddExpenseSubtotal(row)))}
              </div>
            )}

            {row.showExpense && (
              <div className={TONES.emerald.box}>
                {sectionHead('emerald', 'Expense credits', row.expenseRows.length ? plural(row.expenseRows.length, 'credit', 'credits') : '',
                  "Credits the chosen expense sub-type's ledger, and takes the same amount off this requisition.",
                  function () { closeSection(row, 'showExpense', 'expenseRows', ['credit', 'credits']) })}
                {row.expenseRows.map(function (l) {
                  return (
                    <div key={l.id} className="px-4 py-3 border-b border-slate-100 space-y-2.5">
                      <div className="flex items-start gap-2">
                        {/* Not `stacked` -- Type and Sub-Type sit side by
                            side (ExpenseTypeFields' own 2-col grid) instead
                            of each taking its own full-width row. Any
                            extra_fields the sub-type adds still render
                            below, full width, since they're arbitrary. */}
                        <div className="flex-1 min-w-0">
                          <ExpenseTypeFields value={l}
                            onChange={function (patch) { changeExpenseAdjField(row, l.id, patch) }}
                            expTypes={expenseTypes} expSubTypes={expenseSubTypes}
                            vendors={vendors} venues={venues} employees={employees} staff={staff} />
                        </div>
                        <button onClick={function () { removeExpenseAdjRow(row, l.id) }} aria-label="Remove expense credit" title="Remove" className={DEL_BTN + ' mt-1'}>
                          <Icon name="trash" size={14} />
                        </button>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-[180px_minmax(0,1fr)] gap-2.5 sm:pr-10">
                        <div>
                          <label className={LABEL}>Credit amount</label>
                          <span className="relative block">
                            <span aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-[13px] text-slate-400 pointer-events-none">₹</span>
                            <input type="number" value={l.amountRupees} onChange={function (e) { changeExpenseAdjField(row, l.id, { amountRupees: e.target.value }) }} placeholder="0"
                              className={NUM_IN + ' h-10 pl-7'} style={{ fontSize: '15px' }} />
                          </span>
                        </div>
                        <div>
                          <label className={LABEL}>Remarks (optional)</label>
                          <input type="text" value={l.remarks} onChange={function (e) { changeExpenseAdjField(row, l.id, { remarks: e.target.value }) }}
                            className={CTRL} style={{ fontSize: '15px' }} />
                        </div>
                      </div>
                    </div>
                  )
                })}
                <div className="px-4 py-2.5">
                  <button onClick={function () { addExpenseAdjRow(row) }}
                    className={ADD_LINE + 'border-emerald-300 bg-emerald-50/30 text-emerald-700 hover:bg-emerald-50 hover:border-emerald-400'}>
                    <Icon name="plus" size={15} />
                    {row.expenseRows.length ? 'Add another credit' : 'Add a credit'}
                  </button>
                </div>
                {row.expenseRows.length > 0 && subtotalLine('Total credit', '−' + rupees(rowAdjSubtotal(row)), 'text-emerald-600')}
              </div>
            )}

            </div>
            )}
            </div>
          </div>
        )
      })}
      </div>

      <button onClick={addDeptRow}
        className="w-full inline-flex items-center justify-center gap-2 h-14 text-[14px] font-bold text-violet-700 border-2 border-dashed border-violet-300 rounded-2xl bg-white/50 hover:bg-violet-50 transition-colors">
        <Icon name="plus" size={18} /> Add Dept Row
      </button>
      </div>

      {/* The right column — entry details, function, summary, buttons — held
          in place while the rows scroll on a wide screen. On a phone the
          wrapper dissolves (contents) and its parts fall into the page order:
          entry details first, the rows, then the summary. Scrolls inside
          itself only if it is ever taller than the screen.
          top/max-h both account for --app-header-h (the shell's own top-bar
          height, ExpenseForm's sticky sidebar uses the same pair) -- a plain
          top-4 used to stick this column 1rem from the very top of the
          viewport, which under AdminShell's own 3.5rem header meant the top
          of this column sat partly behind it. */}
      <div className="contents @5xl:block @5xl:col-start-2 @5xl:row-start-1 @5xl:sticky @5xl:space-y-4 @5xl:max-h-[calc(100vh-5.5rem)] @5xl:overflow-y-auto ambria-thin-scroll"
        style={{ top: 'calc(var(--app-header-h, 0px) + 1rem)' }}>
      {/* Entry details (+ function): first on a phone, top of the right column on a wide screen */}
      <div className="space-y-4 min-w-0 order-1">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-[0_1px_3px_rgba(15,23,42,0.06)] space-y-3">
          <p className="flex items-center gap-2 text-[15px] font-bold text-slate-900">
            <Icon name="calendar" size={18} className="text-violet-600" />Entry Details
          </p>
          <div>
            <label className={LABEL}>Entry Date{REQ}</label>
            {(function () {
              var toYMD = function (d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }
              var todayStr = toYMD(new Date())
              var minStr = toYMD(new Date(Date.now() - 20 * 86400000))
              return (
                <EventDatePicker value={entryDate} placeholder="Select date" collapsible plain includePast
                  minDate={minStr} maxDate={todayStr}
                  onChange={function (v) { setEntryDate(v) }} />
              )
            })()}
          </div>
          <div>
            <label className={LABEL}>Venue{REQ}</label>
            <SmartSelect value={venueId} onChange={function (e) { setVenueId(e.target.value) }} className={CTRL}>
              <option value="">Select venue</option>
              {/* The RPC rejects an inactive venue, so only active ones are offered --
                  except whichever one this record already has, so an edit doesn't
                  silently blank out a venue that was deactivated after the fact. */}
              {venues.filter(function (v) { return v.active !== false || String(v.id) === String(venueId) })
                .map(function (v) { return <option key={v.id} value={v.id}>{v.code || v.name}</option> })}
            </SmartSelect>
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 items-start">
            <div className="min-w-0">
              <label className={LABEL}>Requisition No. (Optional)</label>
              <input type="text" value={requisitionNo} onChange={function (e) { setRequisitionNo(e.target.value) }}
                placeholder="e.g. the slip number"
                className={CTRL} />
            </div>
            <div>
              <label className={LABEL}>Casual Slip (Optional)</label>
              <div className="flex flex-wrap gap-2">
              {casualSlips.map(function (cs) {
                return (
                  <div key={cs.id} className="relative w-10 h-10 shrink-0">
                    <a href={cs.previewUrl} target="_blank" rel="noreferrer">
                      <img src={cs.previewUrl} alt="Casual slip" className="w-10 h-10 object-cover rounded-lg border border-gray-300" />
                    </a>
                    <button type="button" onClick={function () { removeCasualSlip(cs.id) }} aria-label="Remove image"
                      className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-red-600 text-white flex items-center justify-center shadow">
                      <Icon name="close" size={8} />
                    </button>
                  </div>
                )
              })}
              <label className="w-10 h-10 shrink-0 rounded-lg border-2 border-dashed border-gray-300 flex items-center justify-center text-gray-400 cursor-pointer hover:bg-gray-50">
                <Icon name="camera" size={14} />
                <input type="file" accept="image/*" capture="environment" multiple className="hidden" onChange={onPickCasualSlips} />
              </label>
              </div>
            </div>
          </div>
        </div>

      {entryDate && (
        <div className={CARD}>
          <div className="flex items-center justify-between">
            <p className="text-xs font-bold text-gray-400 uppercase tracking-wide">Link to a Function</p>
            {selectedEventIds.length > 0 && (
              <p className="text-xs font-semibold text-indigo-600">{selectedEventIds.length} selected</p>
            )}
          </div>
          <div>
            <label className={LABEL}>Function date (optional)</label>
            <EventDatePicker value={functionDate} placeholder="Select a function's date" collapsible includePast
              onChange={function (v) { setFunctionDate(v) }} />
          </div>
          {!functionDate ? null : contractsLoading ? (
            <p className="text-sm text-gray-400 py-4 text-center">Loading contracts…</p>
          ) : contracts.length === 0 ? (
            <p className="text-sm text-gray-400 py-4 text-center">No venue/catering contracts on this date.</p>
          ) : (
            <div className="space-y-1.5">
              {contracts.map(function (c) {
                var isSel = selectedEventIds.indexOf(c.id) !== -1
                return (
                  <button key={c.id} type="button" onClick={function () { toggleEvent(c.id) }}
                    className={'w-full text-left rounded-lg border px-3 py-2 transition-colors ' + (isSel ? 'bg-indigo-50 border-indigo-300' : 'bg-white border-gray-200 active:bg-gray-50')}>
                    <div className="flex items-center gap-2.5">
                      <span className={'shrink-0 w-[18px] h-[18px] rounded-full border-2 flex items-center justify-center ' + (isSel ? 'bg-indigo-600 border-indigo-600' : 'border-gray-300')}>
                        {isSel && <Icon name="check" size={11} className="text-white" />}
                      </span>
                      <p className="min-w-0 flex-1 font-bold text-gray-900 text-sm wrap-break-word">{c.event}</p>
                      <p className="shrink-0 text-sm font-bold text-indigo-600 tabular-nums" title="Plates actually used so far (issued minus returned)">{c.actual}</p>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5 pl-[26px]">
                      <p className="min-w-0 text-[11px] text-gray-500 wrap-break-word">{c.venueDate}</p>
                      <p className="shrink-0 text-[11px] text-gray-400 tabular-nums" title={'Quota ' + c.booking + ' · Chargeable extras ' + c.extra + ' · Returned ' + c.balance}>{c.booking} · {c.extra} · {c.balance}</p>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      </div>

      {/* Summary + actions: the foot on a phone; under entry details on a wide screen, held in view while the rows scroll */}
      <div className="min-w-0 space-y-3 order-3">
        <div className="rounded-2xl bg-gradient-to-br from-[#2A2550] to-[#3A3170] px-5 py-4 text-white shadow-[0_12px_30px_-12px_rgba(42,37,80,0.6)]">
          <p className="flex items-center gap-2 text-[15px] font-bold">
            <Icon name="chart" size={17} className="text-violet-300" />Requisition Summary
          </p>
          {(function () {
            var inv = 0, cas = 0, adj = 0
            deptRows.forEach(function (r) { inv += rowInvSubtotal(r); cas += rowCasSubtotal(r); adj += rowAdjSubtotal(r) })
            return (
              <div className="mt-3 space-y-1.5 text-[13px]">
                <p className="flex justify-between gap-3 text-white/70"><span>Dept Rows</span><span className="font-semibold text-white tabular-nums">{deptRows.length}</span></p>
                <p className="flex justify-between gap-3 text-white/70"><span>Inventory</span><span className="font-semibold text-white tabular-nums">{rupees(inv)}</span></p>
                <p className="flex justify-between gap-3 text-white/70"><span>Casuals</span><span className="font-semibold text-white tabular-nums">{rupees(cas)}</span></p>
                {adj > 0 && <p className="flex justify-between gap-3 text-white/70"><span>Adjustments</span><span className="font-semibold text-emerald-300 tabular-nums">−{rupees(adj)}</span></p>}
              </div>
            )
          })()}
          <div className="mt-3 pt-3 border-t border-white/15 flex items-baseline justify-between gap-3">
            <p className="text-[16px] font-bold">Grand Total</p>
            <p className="text-[24px] font-bold tabular-nums">{rupees(grandTotal)}</p>
          </div>
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3">
          <button type="button" onClick={onCancel}
            className="h-12 rounded-xl border border-slate-300 bg-white text-[14px] font-semibold text-slate-700 hover:bg-slate-50 transition-colors">
            Cancel
          </button>
          <button type="button" onClick={handleSubmit} disabled={!canSubmit || saving}
            className="h-12 inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 text-[14px] font-bold text-white shadow-[0_8px_20px_-8px_rgba(109,40,217,0.7)] hover:from-violet-700 hover:to-indigo-700 disabled:opacity-45 disabled:shadow-none transition-colors">
            {!saving && <Icon name="send" size={15} />}
            {saving ? 'Saving…' : (editId ? 'Save Changes' : 'Submit Requisition')}
          </button>
        </div>
        {!canSubmit && !saving && submitBlocker && (
          <p className="flex items-start gap-1.5 text-[12.5px] text-slate-600">
            <Icon name="info" size={14} className="shrink-0 mt-px text-violet-500" />
            <span>To submit: {submitBlocker}</span>
          </p>
        )}
      </div>

      </div>

      </div>

      </>}
    </div>
  )
}

export default StoreRequisitionForm
