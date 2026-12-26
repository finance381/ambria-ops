import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import { hasPerm } from '../../lib/permissions'
import { formatDate } from '../../lib/format'
import { ORDERING_SECTIONS, isUnresolvedOrderingLine, roundQty } from '../../lib/kitchenSections'
import { appConfirm } from '../../components/ui/AppDialog'
import Icon from '../../components/ui/Icon'
import OrderingSheetForm from './OrderingSheetForm'
import { buildOrderingSheetXlsx, deliverOrderingSheetFile } from '../../lib/orderingSheetExport'
import { loadFunctionPickerPool, funcKeyOf } from '../../lib/functionPicker'

function sheetNo(id) { return 'OS-' + String(id).padStart(5, '0') }
var round3 = roundQty
var isUnresolved = isUnresolvedOrderingLine

// expenseId: the sheet's source expense -- always known from the list row,
// so Detail never has to separately resolve it before rendering.
function OrderingSheetDetail({ profile, id, expenseId, onBack, onDeleted, onConvertToRequisition, autoConvert, onAutoConvertHandled }) {
  var canManage = hasPerm(profile?.permsNew, 'procurement.ordering_sheets.manage')
  var canExport = hasPerm(profile?.permsNew, 'exports.ordering_sheet')
  var [view, setView] = useState('detail')
  var [loading, setLoading] = useState(true)
  var [sheet, setSheet] = useState(null)
  var [lines, setLines] = useState([])
  var [linkedRequisitionId, setLinkedRequisitionId] = useState(null)
  var [busy, setBusy] = useState(false)
  var [error, setError] = useState('')
  // "Save & Convert to Store Requisition" (OrderingSheetForm.jsx's own
  // bottom bar) saves first, then hands off here to actually run the
  // conversion -- autoConvert is the caller's own signal that a save just
  // asked for that (OrderingSheets.jsx, for a brand-new sheet); the embedded
  // Form's own onSaved below sets the same pending flag directly when
  // editing an existing sheet, since there's no round trip through a parent
  // for that case.
  var [autoConvertPending, setAutoConvertPending] = useState(false)
  useEffect(function () {
    if (autoConvert) {
      setAutoConvertPending(true)
      if (onAutoConvertHandled) onAutoConvertHandled()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoConvert])
  useEffect(function () {
    if (autoConvertPending && view === 'detail' && !loading && sheet) {
      setAutoConvertPending(false)
      handleConvert()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoConvertPending, view, loading, sheet])

  async function load() {
    setLoading(true)
    var sRes = await supabase.from('ordering_sheets')
      .select('id, expense_id, venue_id, sheet_date, event_id, function_date, function_label, slip_no, remarks, created_by, created_at, venues(code, name), expenses(id, vendor_name, expense_date)')
      .eq('id', id).maybeSingle()
    if (!sRes.data) { setError('Ordering Sheet not found'); setLoading(false); return }
    setSheet(sRes.data)

    // (ordering_sheet_id, store_requisition_id) is a composite PK -- a sheet
    // converted more than once ("Convert Again") has more than one row here,
    // so .maybeSingle() would error (PostgREST refuses >1 row) and silently
    // read back as "not converted" -- showing Delete again and letting a
    // third stock deduction through with no warning at all. Most recent link
    // wins for display purposes.
    var linkRes = await supabase.from('ordering_sheet_requisitions')
      .select('store_requisition_id, created_at').eq('ordering_sheet_id', id)
      .order('created_at', { ascending: false }).limit(1)
    var linkRows = linkRes.data || []
    setLinkedRequisitionId(linkRows.length ? linkRows[0].store_requisition_id : null)

    var linesRes = await supabase.from('ordering_sheet_lines')
      .select('id, item_source, item_id, item_name, unit, category_name, purchased_qty, rate_paise, sort_order')
      .eq('ordering_sheet_id', id).order('sort_order')
    var lineRows = linesRes.data || []
    var qtyRes = lineRows.length
      ? await supabase.from('ordering_sheet_line_qtys').select('line_id, section, qty').in('line_id', lineRows.map(function (l) { return l.id }))
      : { data: [] }
    var qtyRows = qtyRes.data || []
    setLines(lineRows.map(function (l) {
      var qtys = {}
      qtyRows.filter(function (q) { return q.line_id === l.id }).forEach(function (q) { qtys[q.section] = Number(q.qty) })
      return Object.assign({}, l, { qtys: qtys })
    }))
    setLoading(false)
  }

  useEffect(function () { load() }, [id])

  async function handleExport() {
    setBusy(true)
    try {
      var blob = await buildOrderingSheetXlsx(
        { id: sheet.id, sheet_date: sheet.sheet_date, function_label: sheet.function_label, slip_no: sheet.slip_no, venue_label: sheet.venues ? (sheet.venues.code || sheet.venues.name) : '' },
        lines
      )
      await deliverOrderingSheetFile(blob, sheetNo(sheet.id) + '.xlsx')
    } catch (err) {
      setError('Export failed: ' + (err && err.message ? err.message : err))
    }
    setBusy(false)
  }

  async function handleDelete() {
    if (!(await appConfirm('Delete this Ordering Sheet? This cannot be undone.'))) return
    setBusy(true)
    var res = await supabase.rpc('rpc_delete_ordering_sheet', { p_id: id })
    setBusy(false)
    if (res.error) { setError(res.error.message); return }
    if (onDeleted) onDeleted()
  }

  async function handleConvert() {
    if (linkedRequisitionId) {
      if (!(await appConfirm('This Ordering Sheet has already been converted to Store Requisition #' + linkedRequisitionId + '. Converting again deducts this sheet\'s stock a second time. Create another one from it anyway?'))) return
    }
    setBusy(true)
    var deptRes = await supabase.from('departments').select('id, name').eq('name', 'Catering').maybeSingle()
    if (!deptRes.data) { setBusy(false); setError('Catering department not found -- cannot convert'); return }
    var subRes = await supabase.from('sub_departments').select('id, name').eq('department_id', deptRes.data.id).in('name', ['Kitchen', 'Beverages'])
    var subByName = {}
    ;(subRes.data || []).forEach(function (s) { subByName[s.name] = s.id })

    // Sibling-event resolution -- one evening at a venue can be booked as up
    // to four department contracts sharing the same function (funcKeyOf,
    // lib/functionPicker.js); the Store Requisition's own contract picker
    // (StoreRequisitionForm.jsx) expects the whole function group's event
    // ids, same as every other screen that hands off "the function" to it.
    // Prefer the group's Catering row(s) (this is a kitchen sheet); fall back
    // to Venue if there's no Catering contract for some reason.
    //
    // Restricted to pool.dateRows (rows actually ON sheet.function_date),
    // not pool.allRows -- allRows also carries every OTHER date's sibling in
    // the same contract (by design, for EventLedger's own contract-pooling
    // use case), and funcKeyOf has no date component at all. Grouping off
    // the unrestricted pool let a multi-date contract (e.g. Mehndi on the
    // 19th, Wedding on the 20th) silently resolve to the WRONG date's ids
    // whenever the sheet's own stored event_id happened to be an earlier
    // date's row (FunctionPickerGrid's tile handler always returns the
    // earliest function's id) -- the requisition's own function picker,
    // scoped to functionDate, would then show no tile selected and save
    // against the wrong function if submitted as-is.
    var eventIds = []
    if (sheet.function_date) {
      var pool = await loadFunctionPickerPool(sheet.function_date)
      var sameDateRows = pool.dateRows || []
      var anchor = sameDateRows.find(function (r) { return r.id === sheet.event_id })
      if (!anchor && sheet.event_id) {
        // The stored event_id's own row isn't on this date (the exact case
        // above) -- use its own identifying fields, still available as a
        // cross-date sibling in the wider pool, to find THIS date's matching
        // function instead.
        var storedRow = pool.allRows.find(function (r) { return r.id === sheet.event_id })
        if (storedRow) anchor = sameDateRows.find(function (r) { return funcKeyOf(r) === funcKeyOf(storedRow) })
      }
      if (anchor) {
        var group = sameDateRows.filter(function (r) { return r.merged_into_id == null && funcKeyOf(r) === funcKeyOf(anchor) })
        var catering = group.filter(function (r) { return r.department === 'Catering' })
        var venue = group.filter(function (r) { return r.department === 'Venue' })
        eventIds = (catering.length ? catering : venue).map(function (r) { return r.id })
      }
    }
    if (eventIds.length === 0 && sheet.event_id) eventIds = [sheet.event_id]

    var items = []
    var skippedUnresolved = []
    var overAllocated = []
    var sectionWarnings = {}
    lines.forEach(function (l) {
      var allocated = round3(ORDERING_SECTIONS.reduce(function (s, sec) { return s + (Number(l.qtys[sec.key]) || 0) }, 0))
      var purchased = round3(l.purchased_qty)
      if (allocated > purchased) overAllocated.push(l.item_name + ' (' + allocated + ' of ' + purchased + ' bought)')
      if (isUnresolved(l) && allocated > 0) skippedUnresolved.push(l.item_name)
      if (isUnresolved(l)) return
      ORDERING_SECTIONS.forEach(function (sec) {
        var qty = Number(l.qtys[sec.key])
        if (!(qty > 0)) return
        var subId = subByName[sec.subDepartment]
        if (!subId) { sectionWarnings[sec.label] = true; return }
        items.push({
          itemSource: l.item_source, itemId: l.item_id, name: l.item_name, unit: l.unit,
          qty: qty, ratePaise: l.rate_paise,
          departmentId: deptRes.data.id, subDepartmentId: subId, section: sec.kitchenSection,
        })
      })
    })
    setBusy(false)
    var sectionWarningNames = Object.keys(sectionWarnings)
    if (sectionWarningNames.length > 0) {
      if (!(await appConfirm('Could not find the ' + sectionWarningNames.join(', ') + ' sub-department -- quantities allocated to it were NOT included. Continue converting the rest?'))) return
    }
    if (items.length === 0) { setError('Nothing to convert -- no quantities allocated to a received item.'); return }
    if (skippedUnresolved.length > 0 || overAllocated.length > 0) {
      var msg = ''
      if (skippedUnresolved.length > 0) msg += 'Not included -- not yet received: ' + skippedUnresolved.join(', ') + '.\n\n'
      if (overAllocated.length > 0) msg += 'Allocated more than was bought: ' + overAllocated.join(', ') + '.\n\n'
      if (!(await appConfirm(msg + 'Continue converting the rest?'))) return
    }
    onConvertToRequisition({
      nonce: Date.now(),
      orderingSheetId: sheet.id,
      orderingSheetNo: sheetNo(sheet.id),
      expenseId: sheet.expense_id,
      functionLabel: sheet.function_label || null,
      functionDate: sheet.function_date || null,
      eventIds: eventIds,
      venueId: sheet.venue_id,
      items: items,
    })
  }

  if (view === 'form') {
    return (
      <OrderingSheetForm profile={profile} expenseId={expenseId || (sheet && sheet.expense_id)} sheetId={id}
        onCancel={function () { setView('detail'); load() }}
        onSaved={function (savedId, opts) { setView('detail'); load(); if (opts && opts.convert) setAutoConvertPending(true) }} />
    )
  }

  if (loading) return <p className="text-sm text-gray-400 text-center py-8">Loading…</p>
  if (!sheet) return <p className="text-sm text-red-500 text-center py-8">{error || 'Not found'}</p>

  // Edit and Delete share the same creator-or-manage test (the RPCs behind
  // both allow a plain creator to act on their own sheet, not just a
  // .manage holder) -- and neither makes sense once converted.
  var canEditOrDelete = !linkedRequisitionId && (sheet.created_by === profile?.id || canManage)
  // Gated on procurement.requisitions (what rpc_submit_store_requisition
  // itself checks), same as StoreTransferDetail.jsx's own canConvert --
  // otherwise a user who holds Ordering Sheets but not Requisitions gets a
  // button that lands on a form the submit RPC will just reject.
  var canConvert = !!onConvertToRequisition && hasPerm(profile?.permsNew, 'procurement.requisitions')

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-slate-500 hover:text-slate-700">
          <Icon name="arrowLeft" size={14} />Back
        </button>
        <div className="flex items-center gap-2">
          {canExport && (
            <button type="button" onClick={handleExport} disabled={busy}
              className="h-9 px-4 rounded-lg border border-slate-300 bg-white text-[13px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              Export
            </button>
          )}
          {canEditOrDelete && (
            <button type="button" onClick={function () { setView('form') }}
              className="h-9 px-4 rounded-lg border border-slate-300 bg-white text-[13px] font-semibold text-slate-700 hover:bg-slate-50">
              Edit
            </button>
          )}
          {canEditOrDelete && (
            <button type="button" onClick={handleDelete} disabled={busy}
              className="h-9 px-4 rounded-lg border border-red-200 bg-white text-[13px] font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50">
              Delete
            </button>
          )}
          {canConvert && (
            <button type="button" onClick={handleConvert} disabled={busy}
              className="h-9 px-4 rounded-lg bg-indigo-600 text-[13px] font-bold text-white hover:bg-indigo-700 disabled:opacity-50">
              {linkedRequisitionId ? 'Convert Again' : 'Convert to Store Requisition'}
            </button>
          )}
        </div>
      </div>

      {error && <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>}
      {linkedRequisitionId && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-[13px] text-emerald-800">
          Converted to Store Requisition #{linkedRequisitionId}.
        </div>
      )}

      <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2">
        <h2 className="text-[18px] font-bold text-slate-900">{sheetNo(sheet.id)}</h2>
        <p className="text-[12.5px] text-slate-500">
          {sheet.expenses ? ('Expense #' + sheet.expenses.id + (sheet.expenses.vendor_name ? ' · ' + sheet.expenses.vendor_name : '')) : null}
        </p>
        <div className="grid grid-cols-2 @lg:grid-cols-4 gap-3 pt-2 text-[12.5px]">
          <div><p className="text-slate-400">Sheet Date</p><p className="font-semibold text-slate-800">{formatDate(sheet.sheet_date)}</p></div>
          <div><p className="text-slate-400">Venue</p><p className="font-semibold text-slate-800">{sheet.venues ? (sheet.venues.code || sheet.venues.name) : '—'}</p></div>
          <div><p className="text-slate-400">Function</p><p className="font-semibold text-slate-800">{sheet.function_label || '—'}</p></div>
          <div><p className="text-slate-400">Slip No.</p><p className="font-semibold text-slate-800">{sheet.slip_no || '—'}</p></div>
        </div>
        {sheet.remarks && <p className="text-[12.5px] text-slate-500 pt-1">{sheet.remarks}</p>}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="border-b border-slate-100 text-left bg-slate-50">
                <th className="px-3 py-2 font-semibold text-slate-500">Item</th>
                <th className="px-2 py-2 font-semibold text-slate-500 text-right">Bought</th>
                {ORDERING_SECTIONS.map(function (s) { return <th key={s.key} className="px-1.5 py-2 font-semibold text-slate-500 text-center whitespace-nowrap">{s.label}</th> })}
                <th className="px-2 py-2 font-semibold text-slate-500 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map(function (l) {
                var allocated = round3(ORDERING_SECTIONS.reduce(function (s, sec) { return s + (Number(l.qtys[sec.key]) || 0) }, 0))
                var purchased = round3(l.purchased_qty)
                return (
                  <tr key={l.id} className="border-b border-slate-50">
                    <td className="px-3 py-1.5">
                      <p className="font-semibold text-slate-900 whitespace-nowrap">{l.item_name}</p>
                      {isUnresolved(l) && <p className="text-[10px] font-bold text-amber-700">Not received yet</p>}
                    </td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{l.purchased_qty}</td>
                    {ORDERING_SECTIONS.map(function (s) {
                      return <td key={s.key} className="px-1.5 py-1.5 text-center tabular-nums">{l.qtys[s.key] || '—'}</td>
                    })}
                    <td className={'px-2 py-1.5 text-right tabular-nums font-semibold ' + (allocated > purchased ? 'text-amber-600' : 'text-slate-700')}>{allocated}</td>
                  </tr>
                )
              })}
              {lines.length === 0 && <tr><td colSpan={ORDERING_SECTIONS.length + 3} className="px-3 py-6 text-center text-slate-400">No items.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

export default OrderingSheetDetail
