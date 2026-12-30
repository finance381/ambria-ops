import { useState, useEffect, useRef, Fragment } from 'react'
import { supabase } from '../../lib/supabase'
import { useReferenceData } from '../../lib/referenceData.jsx'
import { hasPerm } from '../../lib/permissions'
import { ORDERING_SECTIONS, isUnresolvedOrderingLine, roundQty } from '../../lib/kitchenSections'
import { formatDate } from '../../lib/format'
import EventDatePicker from '../../components/ui/EventDatePicker'
import FunctionPickerGrid from '../../components/ui/FunctionPickerGrid'
import { buildContractBuckets, loadFunctionPickerPool } from '../../lib/functionPicker'
import { appConfirm } from '../../components/ui/AppDialog'
import Icon from '../../components/ui/Icon'

// One row's allocated-so-far across every section -- used for the
// Left/Over indicator (soft warning only, per the feature plan -- never
// blocks saving or converting). Rounded to 3dp: fractional quantities are
// allowed, so raw float sums (0.1 + 0.2, ...) render noise like
// 5.551115123125783e-17 instead of 0.
function lineAllocated(line) {
  return roundQty(ORDERING_SECTIONS.reduce(function (s, sec) { return s + (Number(line.qtys[sec.key]) || 0) }, 0))
}

// Same (item_source, item_id, item_name) identity the save RPC matches
// lines on server-side -- used here purely to diff a fresh derive against
// what's already on screen, for the "Refresh from expense" confirmation,
// and to key a local draft's remembered quantities back onto the right row.
function lineKey(l) { return (l.item_source || '') + '|' + (l.item_id != null ? l.item_id : '') + '|' + l.item_name }

function emptyQtys() {
  var q = {}
  ORDERING_SECTIONS.forEach(function (s) { q[s.key] = '' })
  return q
}

var SECTION_CHIPS = [{ key: 'all', label: 'All' }].concat(
  ORDERING_SECTIONS.map(function (s) { return { key: s.key, label: s.label } })
)

// Left N (green, still some unallocated), Done (slate, fully allocated),
// Over N (amber, allocated more than was bought) -- a row-level and an
// under-state were both missing before; only the amber over-state existed.
function leftOverChip(l) {
  var allocated = lineAllocated(l)
  var purchased = roundQty(l.purchased_qty)
  var left = roundQty(purchased - allocated)
  if (left < 0) return { text: 'Over ' + Math.abs(left), cls: 'bg-amber-50 text-amber-700' }
  if (left === 0) return { text: 'Done', cls: 'bg-slate-100 text-slate-500' }
  return { text: 'Left ' + left, cls: 'bg-emerald-50 text-emerald-700' }
}

// localStorage autosave -- debounced, cleared on a successful save. Keyed
// per user+expense (not per sheet id -- a brand-new sheet has no id yet,
// and that's exactly the case most worth protecting: quantities typed in
// before the very first save).
var DRAFT_DEBOUNCE_MS = 800
function draftKey(profileId, expenseId) { return 'ambria_ordersheet_draft_' + profileId + '_' + expenseId }

// expenseId: always present -- an Ordering Sheet only ever exists for a
// real expense. sheetId: present once one's already been saved (editing);
// absent on first open, where rows are only a live preview until Save.
function OrderingSheetForm({ profile, expenseId, sheetId, onCancel, onSaved }) {
  var refData = useReferenceData()
  var venues = refData.venues
  var canConvert = hasPerm(profile?.permsNew, 'procurement.requisitions')

  var [loading, setLoading] = useState(true)
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')
  var [exp, setExp] = useState(null)
  var [existingSheetId, setExistingSheetId] = useState(sheetId || null)
  var [locked, setLocked] = useState(false)

  var [venueId, setVenueId] = useState('')
  var [sheetDate, setSheetDate] = useState(function () {
    var d = new Date()
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
  })
  var [slipNo, setSlipNo] = useState('')
  var [remarks, setRemarks] = useState('')
  var [functionDate, setFunctionDate] = useState('')
  var [eventId, setEventId] = useState('')
  var [functionLabel, setFunctionLabel] = useState('')
  var [allEventRows, setAllEventRows] = useState([])
  var [eventsLoading, setEventsLoading] = useState(false)

  // { item_source, item_id, item_name, unit, category_name, purchased_qty,
  //   rate_paise, qtys: { <section>: '' | number } }
  var [lines, setLines] = useState([])
  var [search, setSearch] = useState('')
  var [sectionFilter, setSectionFilter] = useState('all')
  var [expandedItemKey, setExpandedItemKey] = useState(null)
  var loadSeq = useRef(0)
  var inputRefs = useRef({})
  var draftTimerRef = useRef(null)
  var skipNextDraftSaveRef = useRef(true)

  async function loadEventsByDate(dateStr) {
    if (!dateStr) { setAllEventRows([]); return }
    setEventsLoading(true)
    var pool = await loadFunctionPickerPool(dateStr)
    setAllEventRows(pool.allRows)
    setEventsLoading(false)
  }

  function qtysFromRows(qtyRows, lineId) {
    var q = emptyQtys()
    qtyRows.filter(function (r) { return r.line_id === lineId }).forEach(function (r) { q[r.section] = r.qty })
    return q
  }

  // Loads: the source expense (for header defaults + eligibility), the
  // existing sheet/lines/qtys when one's already saved, or a live preview
  // (rpc_derive_ordering_sheet_lines) when it isn't yet -- then (regardless
  // of which) overlays a local draft's remembered header/quantities, if one
  // exists and actually matches the sheet (or "no sheet yet") being loaded.
  async function load() {
    var mySeq = ++loadSeq.current
    setLoading(true); setError('')
    skipNextDraftSaveRef.current = true

    var expRes = await supabase.from('expenses')
      .select('id, vendor_name, expense_date, event_id, deleted_at, metadata, expense_sub_type_id, expense_allocations(venue_id, event_id)')
      .eq('id', expenseId).maybeSingle()
    if (mySeq !== loadSeq.current) return
    if (expRes.error || !expRes.data) { setError('Expense not found'); setLoading(false); return }
    var e = expRes.data
    setExp(e)

    var sheetRes = await supabase.from('ordering_sheets')
      .select('id, venue_id, sheet_date, event_id, function_date, function_label, slip_no, remarks')
      .eq('expense_id', expenseId).maybeSingle()
    if (mySeq !== loadSeq.current) return
    var s = sheetRes.data || null
    var currentSheetId = s ? s.id : null

    // (ordering_sheet_id, store_requisition_id) is a composite PK -- a sheet
    // converted more than once has more than one row here, and .maybeSingle()
    // errors on >1 row (read back as "not locked", letting this form stay
    // editable on an already-converted sheet).
    var linkRes = s
      ? await supabase.from('ordering_sheet_requisitions').select('store_requisition_id').eq('ordering_sheet_id', s.id).limit(1)
      : { data: [] }
    setLocked((linkRes.data || []).length > 0)

    // A draft only ever applies to the exact sheet (or the exact "no sheet
    // yet") it was saved against -- the localStorage key is only
    // profile+expense, so without this check a draft left over from a sheet
    // that was since deleted and a new one created for the same expense
    // would silently merge its stale quantities/header into the new one.
    // A mismatched draft is cleared outright rather than left to keep being
    // re-checked (and failing) on every future load.
    var draft = null
    try {
      var raw = profile && profile.id ? window.localStorage.getItem(draftKey(profile.id, expenseId)) : null
      var parsed = raw ? JSON.parse(raw) : null
      if (parsed && parsed.sheetId === currentSheetId) draft = parsed
      else if (parsed) clearDraft()
    } catch { draft = null }

    if (s) {
      setExistingSheetId(s.id)
      setVenueId(draft && draft.venueId ? draft.venueId : (s.venue_id != null ? String(s.venue_id) : ''))
      setSheetDate(draft && draft.sheetDate ? draft.sheetDate : (s.sheet_date || sheetDate))
      setSlipNo(draft && draft.slipNo ? draft.slipNo : (s.slip_no || ''))
      setRemarks(draft && draft.remarks ? draft.remarks : (s.remarks || ''))
      var dEventId = draft && draft.eventId ? draft.eventId : (s.event_id != null ? String(s.event_id) : '')
      var dFunctionDate = draft && draft.eventId ? (draft.functionDate || '') : (s.function_date || '')
      var dFunctionLabel = draft && draft.eventId ? (draft.functionLabel || '') : (s.function_label || '')
      setEventId(dEventId)
      setFunctionDate(dFunctionDate)
      setFunctionLabel(dFunctionLabel)
      if (dFunctionDate) loadEventsByDate(dFunctionDate)

      var linesRes = await supabase.from('ordering_sheet_lines')
        .select('id, item_source, item_id, item_name, unit, category_name, purchased_qty, rate_paise, sort_order')
        .eq('ordering_sheet_id', s.id).order('sort_order')
      if (mySeq !== loadSeq.current) return
      var lineRows = linesRes.data || []
      var qtyRes = lineRows.length
        ? await supabase.from('ordering_sheet_line_qtys').select('line_id, section, qty').in('line_id', lineRows.map(function (l) { return l.id }))
        : { data: [] }
      if (mySeq !== loadSeq.current) return
      var qtyRows = qtyRes.data || []
      var draftQtysExisting = (draft && draft.qtys) || {}
      setLines(lineRows.map(function (l) {
        var k = (l.item_source || '') + '|' + (l.item_id != null ? l.item_id : '') + '|' + l.item_name
        var draftLineQtys = draftQtysExisting[k]
        return {
          item_source: l.item_source, item_id: l.item_id, item_name: l.item_name, unit: l.unit,
          category_name: l.category_name, purchased_qty: Number(l.purchased_qty), rate_paise: Number(l.rate_paise),
          qtys: draftLineQtys ? Object.assign(emptyQtys(), draftLineQtys) : qtysFromRows(qtyRows, l.id),
        }
      }))
    } else {
      // No sheet yet -- default the header off the expense itself (first
      // receipt line's venue, else the one distinct allocation venue; the
      // expense's own event, else its one distinct allocation's event), and
      // preview the rows a save would create.
      var receipts = (e.metadata && Array.isArray(e.metadata.item_receipts)) ? e.metadata.item_receipts : []
      var firstVenue = receipts.length && receipts[0].venue_id != null ? receipts[0].venue_id : null
      if (firstVenue == null) {
        var allocVenues = Array.from(new Set((e.expense_allocations || []).map(function (a) { return a.venue_id }).filter(function (v) { return v != null })))
        if (allocVenues.length === 1) firstVenue = allocVenues[0]
      }
      setVenueId(draft && draft.venueId ? draft.venueId : (firstVenue != null ? String(firstVenue) : ''))
      if (draft && draft.sheetDate) setSheetDate(draft.sheetDate)
      if (draft && draft.slipNo) setSlipNo(draft.slipNo)
      if (draft && draft.remarks) setRemarks(draft.remarks)

      var defaultEventId = e.event_id
      if (defaultEventId == null) {
        var allocEvents = Array.from(new Set((e.expense_allocations || []).map(function (a) { return a.event_id }).filter(function (v) { return v != null })))
        if (allocEvents.length === 1) defaultEventId = allocEvents[0]
      }
      if (draft && draft.eventId) {
        setEventId(draft.eventId)
        setFunctionDate(draft.functionDate || '')
        setFunctionLabel(draft.functionLabel || '')
        if (draft.functionDate) loadEventsByDate(draft.functionDate)
      } else if (defaultEventId != null) {
        var evRes = await supabase.from('events_safe').select('id, event_name, function_date').eq('id', defaultEventId).maybeSingle()
        if (mySeq !== loadSeq.current) return
        if (evRes.data) {
          setEventId(String(evRes.data.id))
          setFunctionDate(evRes.data.function_date || '')
          setFunctionLabel(evRes.data.event_name || '')
          if (evRes.data.function_date) loadEventsByDate(evRes.data.function_date)
        }
      }

      var previewRes = await supabase.rpc('rpc_derive_ordering_sheet_lines', { p_expense_id: expenseId })
      if (mySeq !== loadSeq.current) return
      if (previewRes.error) { setError(previewRes.error.message); setLoading(false); return }
      var draftQtys = (draft && draft.qtys) || {}
      setLines((previewRes.data || []).map(function (d) {
        var k = (d.item_source || '') + '|' + (d.item_id != null ? d.item_id : '') + '|' + d.item_name
        var savedQtys = draftQtys[k]
        return {
          item_source: d.item_source, item_id: d.item_id, item_name: d.item_name, unit: d.unit,
          category_name: d.category_name, purchased_qty: Number(d.purchased_qty), rate_paise: Number(d.rate_paise),
          qtys: savedQtys ? Object.assign(emptyQtys(), savedQtys) : emptyQtys(),
        }
      }))
    }
    setLoading(false)
    // The very next render's draft-autosave effect shouldn't immediately
    // re-save the state load() itself just set.
    setTimeout(function () { skipNextDraftSaveRef.current = false }, 0)
  }

  useEffect(function () { load() }, [expenseId])

  function clearDraft() {
    try { if (profile && profile.id) window.localStorage.removeItem(draftKey(profile.id, expenseId)) } catch { /* ignore */ }
  }

  // Debounced autosave -- never while loading, locked, or mid-submit; an
  // empty sheet (no header touched, no quantities at all) isn't worth
  // persisting either.
  useEffect(function () {
    if (loading || locked || saving) return
    if (skipNextDraftSaveRef.current) { skipNextDraftSaveRef.current = false; return }
    if (!profile || !profile.id) return
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current)
    draftTimerRef.current = setTimeout(function () {
      var qtys = {}
      var any = false
      lines.forEach(function (l) {
        var hasAny = ORDERING_SECTIONS.some(function (s) { return Number(l.qtys[s.key]) > 0 })
        if (hasAny) { qtys[lineKey(l)] = l.qtys; any = true }
      })
      if (!any && !slipNo && !remarks && !eventId) { clearDraft(); return }
      try {
        window.localStorage.setItem(draftKey(profile.id, expenseId), JSON.stringify({
          // sheetId: ties this draft to the exact sheet (or exact "no sheet
          // yet", null) it was saved against -- load()'s own validation
          // refuses to apply it to any other sheet, e.g. one created fresh
          // after this one was deleted.
          sheetId: existingSheetId || null,
          venueId: venueId, sheetDate: sheetDate, slipNo: slipNo, remarks: remarks,
          eventId: eventId, functionDate: functionDate, functionLabel: functionLabel,
          qtys: qtys, savedAt: Date.now(),
        }))
      } catch { /* storage full/unavailable -- autosave is a convenience, not a guarantee */ }
    }, DRAFT_DEBOUNCE_MS)
    return function () { if (draftTimerRef.current) clearTimeout(draftTimerRef.current) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [venueId, sheetDate, slipNo, remarks, eventId, functionDate, functionLabel, lines, loading, locked, saving, existingSheetId])

  function changeQty(idx, section, value) {
    // A negative ordered qty makes no sense here (it would show as a bogus
    // "Over" instead of the genuine over-allocation the chip is meant to
    // flag) -- reject it outright rather than letting it land in state and
    // silently skew Left/Over and the row/column totals.
    if (value.indexOf('-') !== -1) return
    setLines(function (prev) {
      return prev.map(function (l, i) {
        if (i !== idx) return l
        var q = Object.assign({}, l.qtys)
        q[section] = value
        return Object.assign({}, l, { qtys: q })
      })
    })
  }

  function onPickEvent(id) {
    setEventId(id)
    var row = allEventRows.find(function (r) { return String(r.id) === id })
    setFunctionLabel(row ? (row.event_name || row.client_name || '') : '')
  }

  function buildHeader() {
    return {
      venue_id: venueId || null,
      sheet_date: sheetDate || null,
      event_id: eventId || null,
      function_date: functionDate || null,
      function_label: functionLabel || null,
      slip_no: slipNo || null,
      remarks: remarks || null,
    }
  }

  function buildQtysPayload() {
    return lines.map(function (l) {
      var q = {}
      ORDERING_SECTIONS.forEach(function (s) {
        var v = Number(l.qtys[s.key])
        if (v > 0) q[s.key] = v
      })
      return { item_source: l.item_source, item_id: l.item_id, item_name: l.item_name, qtys: q }
    })
  }

  // thenConvert: "Save & Convert to Store Requisition" -- saves first, then
  // hands off to OrderingSheetDetail.jsx (which owns the department/section
  // resolution and the Store Requisition hand-off) via onSaved's second
  // argument, since converting isn't something this form can do on its own.
  async function save(refresh, thenConvert) {
    if (saving || locked) return
    if (!venueId) { setError('Pick a venue'); return }
    if (!sheetDate) { setError('Pick a sheet date'); return }
    setSaving(true); setError('')
    var res = await supabase.rpc('rpc_save_ordering_sheet', {
      p_expense_id: expenseId, p_header: buildHeader(), p_qtys: buildQtysPayload(), p_refresh: !!refresh,
    })
    setSaving(false)
    if (res.error) { setError(res.error.message); return }
    setExistingSheetId(res.data)
    clearDraft()
    if (onSaved) onSaved(res.data, thenConvert ? { convert: true } : undefined)
    else await load()
  }

  async function refreshFromExpense() {
    var previewRes = await supabase.rpc('rpc_derive_ordering_sheet_lines', { p_expense_id: expenseId })
    if (previewRes.error) { setError(previewRes.error.message); return }
    var fresh = (previewRes.data || []).map(function (d) {
      return { item_source: d.item_source, item_id: d.item_id, item_name: d.item_name }
    })
    var freshKeys = {}
    fresh.forEach(function (d) { freshKeys[lineKey(d)] = true })
    var removed = lines.filter(function (l) { return !freshKeys[lineKey(l)] })
    var added = fresh.filter(function (d) { return !lines.some(function (l) { return lineKey(l) === lineKey(d) }) })

    if (removed.length > 0 || added.length > 0) {
      var msg = 'Re-reading this expense\'s items will:\n'
      if (added.length > 0) msg += '\nAdd: ' + added.map(function (d) { return d.item_name }).join(', ')
      if (removed.length > 0) msg += '\n\nRemove (not on the expense anymore): ' + removed.map(function (l) { return l.item_name }).join(', ') + '\n\nAny quantities already entered against a removed item will be lost.'
      if (!(await appConfirm(msg))) return
    }
    // Refreshing mid-edit is not the same action as finishing and saving --
    // persist the re-derived lines server-side, then reload in place so the
    // user stays in the form instead of being bounced out via onSaved.
    if (saving || locked) return
    setSaving(true); setError('')
    var res = await supabase.rpc('rpc_save_ordering_sheet', {
      p_expense_id: expenseId, p_header: buildHeader(), p_qtys: buildQtysPayload(), p_refresh: true,
    })
    setSaving(false)
    if (res.error) { setError(res.error.message); return }
    setExistingSheetId(res.data)
    clearDraft()
    await load()
  }

  if (loading) return <p className="text-sm text-gray-400 text-center py-8">Loading…</p>

  var filteredLines = search.trim()
    ? lines.filter(function (l) { return l.item_name.toLowerCase().indexOf(search.trim().toLowerCase()) !== -1 })
    : lines

  var distinctCategories = Array.from(new Set(filteredLines.map(function (l) { return l.category_name || '' })))
  var showCategoryHeaders = distinctCategories.length > 1

  var totalAllocated = roundQty(lines.reduce(function (s, l) { return s + lineAllocated(l) }, 0))
  var unresolvedCount = lines.filter(isUnresolvedOrderingLine).length

  function focusCell(rowIdx, colIdx) {
    var el = inputRefs.current[rowIdx + '_' + colIdx]
    if (el) el.focus()
  }
  function onCellKeyDown(e, rowIdx, colIdx) {
    if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); focusCell(rowIdx + 1, colIdx) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); focusCell(rowIdx - 1, colIdx) }
    else if (e.key === 'ArrowRight') { e.preventDefault(); focusCell(rowIdx, colIdx + 1) }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); focusCell(rowIdx, colIdx - 1) }
  }

  // "All to this section" / "Clear" -- desktop-grid quick fill per column,
  // scoped to whatever's currently visible under the search box.
  function fillColumn(sectionKey) {
    var term = search.trim().toLowerCase()
    setLines(function (prev) {
      return prev.map(function (l) {
        if (term && l.item_name.toLowerCase().indexOf(term) === -1) return l
        var others = ORDERING_SECTIONS.reduce(function (s, sec) {
          return sec.key === sectionKey ? s : s + (Number(l.qtys[sec.key]) || 0)
        }, 0)
        var remaining = roundQty(l.purchased_qty - others)
        var q = Object.assign({}, l.qtys)
        q[sectionKey] = remaining > 0 ? remaining : ''
        return Object.assign({}, l, { qtys: q })
      })
    })
  }
  function clearColumn(sectionKey) {
    var term = search.trim().toLowerCase()
    setLines(function (prev) {
      return prev.map(function (l) {
        if (term && l.item_name.toLowerCase().indexOf(term) === -1) return l
        var q = Object.assign({}, l.qtys)
        q[sectionKey] = ''
        return Object.assign({}, l, { qtys: q })
      })
    })
  }

  var CTRL = 'w-full h-10 px-3 border border-slate-300 rounded-xl text-sm bg-white text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20'
  var LABEL = 'block text-[12px] font-semibold text-slate-700 mb-1'
  var NUM_IN = 'w-full h-9 px-1.5 text-right border border-slate-200 rounded-lg bg-slate-50/70 text-slate-900 tabular-nums hover:border-slate-300 focus:outline-none focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20'
  var lockedCls = locked ? ' pointer-events-none opacity-60' : ''

  return (
    <div className="@container space-y-4 w-full">
      <h2 className="text-[19px] font-bold text-slate-900">{existingSheetId ? 'Edit Ordering Sheet' : 'New Ordering Sheet'}</h2>
      {exp && (
        <p className="text-[12px] text-slate-500">
          Expense #{exp.id}{exp.vendor_name ? ' · ' + exp.vendor_name : ''}{exp.expense_date ? ' · ' + formatDate(exp.expense_date) : ''}
        </p>
      )}
      {locked && (
        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[13px] text-amber-800">
          This Ordering Sheet has already been converted to a Store Requisition and is locked. Delete that requisition to unlock it.
        </div>
      )}
      {error && <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>}

      <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
        <div className="grid grid-cols-1 @lg:grid-cols-3 gap-3">
          <div>
            <label className={LABEL}>Sheet Date</label>
            <div className={lockedCls}>
              <EventDatePicker value={sheetDate} placeholder="Select date" collapsible plain includePast onChange={setSheetDate} />
            </div>
          </div>
          <div>
            <label className={LABEL}>Venue</label>
            <select value={venueId} onChange={function (e) { setVenueId(e.target.value) }} className={CTRL} disabled={locked} style={{ fontSize: '16px' }}>
              <option value="">Select venue</option>
              {venues.filter(function (v) { return v.active !== false || String(v.id) === venueId }).map(function (v) { return <option key={v.id} value={v.id}>{v.code || v.name}</option> })}
            </select>
          </div>
          <div>
            <label className={LABEL}>Slip No. (Optional)</label>
            <input type="text" value={slipNo} onChange={function (e) { setSlipNo(e.target.value) }} className={CTRL} disabled={locked} style={{ fontSize: '16px' }} />
          </div>
        </div>

        <div>
          <label className={LABEL}>Function (optional)</label>
          <div className={lockedCls}>
            <EventDatePicker value={functionDate} placeholder="Select a function's date" collapsible includePast
              onChange={function (v) { setFunctionDate(v); setEventId(''); setFunctionLabel(''); loadEventsByDate(v) }} />
          </div>
          {functionDate && (eventsLoading ? (
            <p className="text-sm text-gray-400 py-2">Loading…</p>
          ) : allEventRows.length === 0 ? (
            <p className="text-sm text-gray-400 py-2">No functions on this date.</p>
          ) : (
            <div className={"mt-2" + lockedCls}>
              <FunctionPickerGrid buckets={buildContractBuckets(allEventRows)} eventId={eventId} onPick={onPickEvent} venues={venues} />
            </div>
          ))}
        </div>

        <div>
          <label className={LABEL}>Remarks (optional)</label>
          <textarea value={remarks} onChange={function (e) { setRemarks(e.target.value) }} rows={2} className="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm" disabled={locked} style={{ fontSize: '16px' }} />
        </div>
      </div>

      {/* overflow-clip, not overflow-hidden -- hidden establishes a scroll
          container of its own (even though this card itself never actually
          scrolls), which makes IT the sticky section-chip row's containing
          block instead of the page, so the chips never actually stick.
          clip still clips the rounded corners with no scroll container. */}
      <div className="rounded-2xl border border-slate-200 bg-white overflow-clip">
        <div className="px-4 py-2.5 bg-indigo-50 border-b border-indigo-100 flex items-center justify-between gap-3">
          <p className="text-[13px] font-bold text-indigo-700">Items ({lines.length})</p>
          <button type="button" onClick={refreshFromExpense} disabled={locked}
            className="text-[12px] font-semibold text-indigo-600 hover:text-indigo-800 disabled:opacity-40">
            <Icon name="refresh" size={13} className="inline -mt-0.5 mr-1" />Refresh from expense
          </button>
        </div>
        {lines.length > 15 && (
          <div className="px-4 py-2 border-b border-slate-100">
            <input type="text" value={search} onChange={function (e) { setSearch(e.target.value) }} placeholder="Search items…" className={CTRL} style={{ fontSize: '16px' }} />
          </div>
        )}

        {/* ── Phone: one section's quantity at a time, with an "All" accordion ── */}
        <div className="@3xl:hidden">
          <div className="sticky top-0 z-10 bg-white px-3 py-2 border-b border-slate-100 flex gap-1.5 overflow-x-auto">
            {SECTION_CHIPS.map(function (c) {
              var on = sectionFilter === c.key
              return (
                <button key={c.key} type="button" onClick={function () { setSectionFilter(c.key) }}
                  className={"shrink-0 px-3 h-8 rounded-full text-[12px] font-bold border transition-colors whitespace-nowrap " +
                    (on ? "bg-indigo-600 border-indigo-600 text-white" : "bg-white border-slate-200 text-slate-600")}>
                  {c.label}
                </button>
              )
            })}
          </div>
          <div className="divide-y divide-slate-50">
            {filteredLines.map(function (l) {
              var idx = lines.indexOf(l)
              var chip = leftOverChip(l)
              if (sectionFilter === 'all') {
                var expanded = expandedItemKey === lineKey(l)
                return (
                  <div key={lineKey(l)}>
                    <button type="button" onClick={function () { setExpandedItemKey(expanded ? null : lineKey(l)) }}
                      className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left">
                      <div className="min-w-0">
                        <p className="font-semibold text-slate-900 text-[13px] truncate">{l.item_name}</p>
                        <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
                          {l.unit} · Bought {l.purchased_qty}
                          {isUnresolvedOrderingLine(l) && <span className="text-[10px] font-bold text-amber-700 bg-amber-50 rounded-full px-1.5 py-0.5">Not received yet</span>}
                        </p>
                      </div>
                      <span className="shrink-0 flex items-center gap-2">
                        <span className={"text-[11px] font-bold rounded-full px-2 py-0.5 " + chip.cls}>{chip.text}</span>
                        <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={14} className="text-slate-300" />
                      </span>
                    </button>
                    {expanded && (
                      <div className="grid grid-cols-2 gap-2 px-3 pb-3">
                        {ORDERING_SECTIONS.map(function (s) {
                          return (
                            <label key={s.key} className="flex items-center justify-between gap-2 bg-slate-50 rounded-lg px-2 py-1.5">
                              <span className="text-[11.5px] font-semibold text-slate-600">{s.label}</span>
                              <input type="number" inputMode="decimal" min="0" value={l.qtys[s.key]} disabled={locked}
                                onChange={function (e) { changeQty(idx, s.key, e.target.value) }}
                                className={NUM_IN} style={{ fontSize: '16px', width: '72px' }} />
                            </label>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              }
              return (
                <div key={lineKey(l)} className="flex items-center justify-between gap-2 px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="font-semibold text-slate-900 text-[13px] truncate">{l.item_name}</p>
                    <p className="text-[11px] text-slate-400">{l.unit} · Bought {l.purchased_qty}</p>
                  </div>
                  <div className="shrink-0 flex items-center gap-2">
                    <input type="number" inputMode="decimal" min="0" value={l.qtys[sectionFilter]} disabled={locked}
                      onChange={function (e) { changeQty(idx, sectionFilter, e.target.value) }}
                      className={NUM_IN} style={{ fontSize: '16px', width: '76px' }} />
                    <span className={"text-[11px] font-bold rounded-full px-2 py-0.5 whitespace-nowrap " + chip.cls}>{chip.text}</span>
                  </div>
                </div>
              )
            })}
            {filteredLines.length === 0 && <p className="px-3 py-6 text-center text-slate-400 text-sm">No items match.</p>}
          </div>
        </div>

        {/* ── Desktop: the Excel-style grid -- sticky header row + Item column, so both stay put scrolling a long sheet either way ── */}
        <div className="hidden @3xl:block overflow-auto max-h-[65vh]">
          <table className="w-full text-[12.5px]">
            <thead className="sticky top-0 z-20">
              <tr className="border-b border-slate-100 text-left bg-white">
                <th className="px-2 py-2 font-semibold text-slate-400 sticky left-0 bg-white w-10">#</th>
                <th className="px-3 py-2 font-semibold text-slate-500 sticky left-10 bg-white">Item</th>
                <th className="px-2 py-2 font-semibold text-slate-500 text-center whitespace-nowrap">UM</th>
                <th className="px-2 py-2 font-semibold text-slate-500 text-right whitespace-nowrap">Bought</th>
                {ORDERING_SECTIONS.map(function (s) {
                  return (
                    <th key={s.key} className="px-1.5 py-1.5 font-semibold text-slate-500 text-center whitespace-nowrap">
                      <div className="flex flex-col items-center gap-0.5">
                        <span>{s.label}</span>
                        {!locked && (
                          <span className="flex items-center gap-1">
                            <button type="button" title={'Fill remaining into ' + s.label} onClick={function () { fillColumn(s.key) }}
                              className="text-[9.5px] font-bold text-indigo-500 hover:text-indigo-700">Fill</button>
                            <span className="text-slate-300">·</span>
                            <button type="button" title={'Clear ' + s.label} onClick={function () { clearColumn(s.key) }}
                              className="text-[9.5px] font-bold text-slate-400 hover:text-red-600">Clear</button>
                          </span>
                        )}
                      </div>
                    </th>
                  )
                })}
                <th className="px-2 py-2 font-semibold text-slate-500 text-right whitespace-nowrap">Total</th>
                <th className="px-2 py-2 font-semibold text-slate-500 text-right whitespace-nowrap">Left</th>
              </tr>
            </thead>
            <tbody>
              {(function () {
                var lastCat = null
                return filteredLines.map(function (l, rowIdx) {
                  var idx = lines.indexOf(l)
                  var allocated = lineAllocated(l)
                  var chip = leftOverChip(l)
                  var cat = l.category_name || 'Other'
                  var catChanged = showCategoryHeaders && cat !== lastCat
                  lastCat = cat
                  return (
                    <Fragment key={lineKey(l)}>
                      {catChanged && (
                        <tr>
                          <td colSpan={ORDERING_SECTIONS.length + 6} className="px-3 py-1 bg-slate-50 text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                            {cat}
                          </td>
                        </tr>
                      )}
                      <tr className="border-b border-slate-50 hover:bg-indigo-50/30">
                        <td className="px-2 py-1.5 text-slate-400 sticky left-0 bg-white tabular-nums">{rowIdx + 1}</td>
                        <td className="px-3 py-1.5 sticky left-10 bg-white">
                          <p className="font-semibold text-slate-900 whitespace-nowrap">{l.item_name}</p>
                          {isUnresolvedOrderingLine(l) && <span className="text-[10px] font-bold text-amber-700 bg-amber-50 rounded-full px-1.5 py-0.5">Not received yet</span>}
                        </td>
                        <td className="px-2 py-1.5 text-center whitespace-nowrap text-slate-500">{l.unit}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap">{l.purchased_qty}</td>
                        {ORDERING_SECTIONS.map(function (s, colIdx) {
                          return (
                            <td key={s.key} className="px-1 py-1.5">
                              <input type="number" inputMode="decimal" min="0" value={l.qtys[s.key]} disabled={locked}
                                ref={function (el) { inputRefs.current[rowIdx + '_' + colIdx] = el }}
                                onKeyDown={function (e) { onCellKeyDown(e, rowIdx, colIdx) }}
                                onChange={function (e) { changeQty(idx, s.key, e.target.value) }}
                                className={NUM_IN} style={{ fontSize: '16px', width: '68px' }} />
                            </td>
                          )
                        })}
                        <td className="px-2 py-1.5 text-right tabular-nums whitespace-nowrap font-semibold text-slate-700">{allocated}</td>
                        <td className="px-2 py-1.5 text-right whitespace-nowrap">
                          <span className={"text-[11px] font-bold rounded-full px-2 py-0.5 " + chip.cls}>{chip.text}</span>
                        </td>
                      </tr>
                    </Fragment>
                  )
                })
              })()}
              {filteredLines.length === 0 && (
                <tr><td colSpan={ORDERING_SECTIONS.length + 6} className="px-3 py-6 text-center text-slate-400">No items match.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="sticky bottom-0 z-10 bg-white/95 backdrop-blur border-t border-slate-200 shadow-[0_-4px_16px_rgba(15,23,42,0.06)] -mx-1 px-1">
        <div className="px-3 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[12px] font-semibold text-slate-700">{lines.length} item{lines.length === 1 ? '' : 's'} · {totalAllocated} allocated</p>
            {unresolvedCount > 0 && (
              <p className="text-[11px] text-amber-600">{unresolvedCount} item{unresolvedCount === 1 ? '' : 's'} not received into stock yet</p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={function () { clearDraft(); onCancel() }} className="h-10 px-4 rounded-xl border border-slate-300 bg-white text-[13.5px] font-semibold text-slate-700 hover:bg-slate-50">
              Cancel
            </button>
            <button type="button" onClick={function () { save(false) }} disabled={saving || locked}
              className="h-10 px-5 rounded-xl bg-indigo-600 text-[13.5px] font-bold text-white hover:bg-indigo-700 disabled:opacity-50">
              {saving ? 'Saving…' : 'Save'}
            </button>
            {canConvert && (
              <button type="button" onClick={function () { save(false, true) }} disabled={saving || locked}
                className="h-10 px-5 rounded-xl bg-emerald-600 text-[13.5px] font-bold text-white hover:bg-emerald-700 disabled:opacity-50">
                Save &amp; Convert to Store Requisition
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export default OrderingSheetForm
