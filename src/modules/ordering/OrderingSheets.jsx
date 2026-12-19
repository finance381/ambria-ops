import { useState, useEffect, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import { formatDate } from '../../lib/format'
import { useRealtime } from '../../lib/useRealtime'
import OrderingSheetForm from './OrderingSheetForm'
import OrderingSheetDetail from './OrderingSheetDetail'
import Icon from '../../components/ui/Icon'

var PAGE_SIZE = 20

function sheetNo(id) { return 'OS-' + String(id).padStart(5, '0') }

// No "+ New" here -- an Ordering Sheet only ever starts from its source
// expense's own "Create Ordering Sheet" button (ExpenseDetail.jsx), per the
// feature plan. deepLinkExpense -- the same generic { id } shape every other
// cross-section deep link already uses (Shell.jsx's navigateToOrderingSheet,
// AdminShell.jsx's TabbedSection onNavigateToOrderingSheet) -- opens straight
// into the sheet for that expense, creating a fresh one if it doesn't exist
// yet. Unambiguous here: this screen has no other use for deepLinkExpense,
// unlike Expenses.jsx's own (unrelated) use of the same shape.
function OrderingSheets({ profile, onConvertToRequisition, deepLinkExpense, onDeepLinkHandled }) {
  var [view, setView] = useState('list')
  var [detailId, setDetailId] = useState(null)
  var [detailExpenseId, setDetailExpenseId] = useState(null)
  var [formExpenseId, setFormExpenseId] = useState(null)

  var [autoConvert, setAutoConvert] = useState(false)

  var [rows, setRows] = useState([])
  var [totalCount, setTotalCount] = useState(0)
  var [page, setPage] = useState(0)
  var [loading, setLoading] = useState(true)
  var [loadError, setLoadError] = useState(null)

  var loadSeq = useRef(0)

  async function load() {
    var mySeq = ++loadSeq.current
    setLoading(true)
    var offset = page * PAGE_SIZE
    var res = await supabase.from('ordering_sheets')
      .select('id, expense_id, sheet_date, function_label, slip_no, created_at, venues(code, name), expenses(vendor_name), ordering_sheet_requisitions(store_requisition_id)', { count: 'exact' })
      .order('sheet_date', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1)
    if (mySeq !== loadSeq.current) return
    if (res.error) { setLoadError(res.error.message || 'Failed to load'); setLoading(false); return }
    setLoadError(null)
    setRows(res.data || [])
    setTotalCount(res.count || 0)
    setLoading(false)
  }

  var loadRef = useRef(load)
  loadRef.current = load
  useEffect(function () { loadRef.current() }, [page])
  useRealtime(['ordering_sheets'], function () { loadRef.current() })

  // Resolves a deep link from the expense screen to either an existing
  // sheet's detail, or straight into a fresh one when the expense has none.
  useEffect(function () {
    if (!deepLinkExpense || !deepLinkExpense.id) return
    var cancelled = false
    var expenseId = deepLinkExpense.id
    supabase.from('ordering_sheets').select('id').eq('expense_id', expenseId).maybeSingle()
      .then(function (res) {
        if (cancelled) return
        if (onDeepLinkHandled) onDeepLinkHandled()
        if (res.data) { setDetailId(res.data.id); setDetailExpenseId(expenseId); setView('detail') }
        else { setFormExpenseId(expenseId); setView('form') }
      })
    return function () { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLinkExpense])

  function openDetail(row) { setDetailId(row.id); setDetailExpenseId(row.expense_id); setView('detail') }

  var totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE))
  var pageNow = Math.min(page, totalPages - 1)

  if (view === 'form') {
    return (
      <OrderingSheetForm profile={profile} expenseId={formExpenseId}
        onCancel={function () { setView('list'); loadRef.current() }}
        onSaved={function (id, opts) { setDetailId(id); setDetailExpenseId(formExpenseId); setAutoConvert(!!(opts && opts.convert)); setView('detail'); loadRef.current() }} />
    )
  }
  if (view === 'detail') {
    return (
      <OrderingSheetDetail profile={profile} id={detailId} expenseId={detailExpenseId}
        onBack={function () { setView('list'); loadRef.current() }}
        onDeleted={function () { setView('list'); loadRef.current() }}
        onConvertToRequisition={onConvertToRequisition}
        autoConvert={autoConvert} onAutoConvertHandled={function () { setAutoConvert(false) }} />
    )
  }

  return (
    <div className="space-y-4">
      <div className="min-w-0">
        <h2 className="text-lg font-bold text-slate-900 truncate">Ordering Sheets</h2>
        <p className="text-xs text-slate-400">{totalCount} sheet{totalCount === 1 ? '' : 's'}</p>
      </div>

      {loadError && <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{loadError}</div>}
      {loading ? (
        <p className="text-sm text-gray-400 text-center py-8">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-400 text-center py-8">No Ordering Sheets yet. Create one from an eligible expense.</p>
      ) : (
        <div className="space-y-2">
          {rows.map(function (r) {
            var converted = (r.ordering_sheet_requisitions || []).length > 0
            return (
              <button key={r.id} type="button" onClick={function () { openDetail(r) }}
                className="w-full text-left bg-white border border-slate-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3 hover:border-indigo-300 transition-colors">
                <div className="min-w-0">
                  <p className="text-sm font-bold text-slate-900">{sheetNo(r.id)}{r.function_label ? ' · ' + r.function_label : ''}</p>
                  <p className="text-[11.5px] text-slate-500">
                    {formatDate(r.sheet_date)}{r.venues ? ' · ' + (r.venues.code || r.venues.name) : ''}{r.expenses && r.expenses.vendor_name ? ' · ' + r.expenses.vendor_name : ''}
                  </p>
                </div>
                {converted && (
                  <span className="shrink-0 text-[10px] font-bold text-emerald-700 bg-emerald-50 rounded-full px-2 py-0.5">Converted</span>
                )}
                <Icon name="chevronRight" size={14} className="shrink-0 text-slate-300" />
              </button>
            )
          })}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-3 pt-2">
          <button type="button" onClick={function () { setPage(Math.max(0, pageNow - 1)) }} disabled={pageNow === 0}
            className="h-9 px-3 rounded-lg border border-slate-200 text-[12px] font-semibold text-slate-600 disabled:opacity-40">Prev</button>
          <span className="text-[12px] text-slate-400">{pageNow + 1} / {totalPages}</span>
          <button type="button" onClick={function () { setPage(Math.min(totalPages - 1, pageNow + 1)) }} disabled={pageNow >= totalPages - 1}
            className="h-9 px-3 rounded-lg border border-slate-200 text-[12px] font-semibold text-slate-600 disabled:opacity-40">Next</button>
        </div>
      )}
    </div>
  )
}

export default OrderingSheets
