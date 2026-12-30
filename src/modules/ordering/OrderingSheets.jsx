import { useState, useEffect, useRef } from 'react'
import { supabase, fetchAll } from '../../lib/supabase'
import { formatDate, formatPoints } from '../../lib/format'
import { useRealtime } from '../../lib/useRealtime'
import { useReferenceData } from '../../lib/referenceData.jsx'
import OrderingSheetForm from './OrderingSheetForm'
import OrderingSheetDetail from './OrderingSheetDetail'
import Icon from '../../components/ui/Icon'

var PAGE_SIZE = 20

function sheetNo(id) { return 'OS-' + String(id).padStart(5, '0') }

// Every filter (search, venue, converted/not, date range) runs here,
// server-side, so paging and the count both reflect the whole table rather
// than whatever page happened to already be loaded -- same shape as
// StoreRequisitions.jsx's fetchRequisitionsPage.
async function fetchOrderingSheetsPage(filters, range) {
  // Vendor name lives on the linked expense, not this table -- resolved to
  // an expense_id list first (same two-step convention as Store
  // Requisitions' own dept-row slip-number search), so one search box finds
  // a sheet by its own slip no./function label OR by who it was bought from.
  var safeSearch = filters.search ? filters.search.replace(/[%_,()]/g, '') : ''
  var vendorExpenseIds = null
  if (safeSearch) {
    var venRes = await supabase.from('expenses').select('id').ilike('vendor_name', '%' + safeSearch + '%')
    if (venRes.error) return { error: venRes.error }
    vendorExpenseIds = (venRes.data || []).map(function (r) { return r.id })
  }

  // Converted/Not converted reads off a separate link table -- a sheet has
  // no "converted" column of its own -- resolved to the set of already-
  // converted sheet ids up front, same two-step shape.
  var convertedIds = null
  if (filters.status) {
    var osrRes = await supabase.from('ordering_sheet_requisitions').select('ordering_sheet_id')
    if (osrRes.error) return { error: osrRes.error }
    convertedIds = []
    ;(osrRes.data || []).forEach(function (r) { if (convertedIds.indexOf(r.ordering_sheet_id) === -1) convertedIds.push(r.ordering_sheet_id) })
  }
  // Nothing has been converted yet -- "Converted" has no possible match at
  // all, so short-circuit rather than ever send `.in('id', [])`, which
  // PostgREST reads as "no filter" (matching everything) instead of nothing.
  if (filters.status === 'converted' && convertedIds.length === 0) return { data: [], count: 0 }

  var query = supabase.from('ordering_sheets')
    .select('id, expense_id, venue_id, sheet_date, function_label, slip_no, remarks, created_at, venues(code, name), expenses(vendor_name), ordering_sheet_requisitions(store_requisition_id)', { count: 'exact' })
    .order('sheet_date', { ascending: false })
    .order('id', { ascending: false })
  if (range) query = query.range(range.from, range.to)
  if (filters.venueId) query = query.eq('venue_id', filters.venueId)
  if (filters.dateFrom) query = query.gte('sheet_date', filters.dateFrom)
  if (filters.dateTo) query = query.lte('sheet_date', filters.dateTo)
  if (filters.status === 'converted') query = query.in('id', convertedIds)
  else if (filters.status === 'unconverted' && convertedIds.length > 0) query = query.not('id', 'in', '(' + convertedIds.join(',') + ')')
  if (safeSearch) {
    var orParts = ['slip_no.ilike.%' + safeSearch + '%', 'function_label.ilike.%' + safeSearch + '%']
    if (vendorExpenseIds && vendorExpenseIds.length > 0) orParts.push('expense_id.in.(' + vendorExpenseIds.join(',') + ')')
    query = query.or(orParts.join(','))
  }
  return query
}

// Item count / purchase value / not-yet-received count for whatever page of
// sheets is currently shown -- one batched query keyed by ordering_sheet_id,
// not one query per row. isUnresolvedOrderingLine (kitchenSections.js) reads
// off item_id specifically (item_source can be null for a merge-derived row
// too) -- matched here rather than re-imported, since this is the only field
// that definition actually needs.
async function fetchLineStatsForSheets(sheetIds) {
  if (sheetIds.length === 0) return {}
  var byId = {}
  try {
    var data = await fetchAll(supabase.from('ordering_sheet_lines')
      .select('ordering_sheet_id, purchased_qty, rate_paise, item_id')
      .in('ordering_sheet_id', sheetIds))
    data.forEach(function (l) {
      var s = byId[l.ordering_sheet_id] || (byId[l.ordering_sheet_id] = { itemCount: 0, valuePaise: 0, unresolvedCount: 0 })
      s.itemCount += 1
      s.valuePaise += Number(l.purchased_qty || 0) * Number(l.rate_paise || 0)
      if (!l.item_id) s.unresolvedCount += 1
    })
  } catch {
    // Supplementary stats only -- a failure here shouldn't break the list;
    // cards just keep showing "…" for whichever sheets didn't resolve.
  }
  return byId
}

// No "+ New" here -- an Ordering Sheet only ever starts from its source
// expense's own "Create Ordering Sheet" button (ExpenseDetail.jsx), per the
// feature plan. deepLinkExpense -- the same generic { id } shape every other
// cross-section deep link already uses (Shell.jsx's navigateToOrderingSheet,
// AdminShell.jsx's TabbedSection onNavigateToOrderingSheet) -- opens straight
// into the sheet for that expense, creating a fresh one if it doesn't exist
// yet. Unambiguous here: this screen has no other use for deepLinkExpense,
// unlike Expenses.jsx's own (unrelated) use of the same shape.
function OrderingSheets({ profile, onConvertToRequisition, deepLinkExpense, onDeepLinkHandled }) {
  var refData = useReferenceData()
  var venues = (refData.venues || []).filter(function (v) { return v.active !== false })

  var [view, setView] = useState('list')
  var [detailId, setDetailId] = useState(null)
  var [detailExpenseId, setDetailExpenseId] = useState(null)
  var [formExpenseId, setFormExpenseId] = useState(null)

  var [autoConvert, setAutoConvert] = useState(false)

  var [rows, setRows] = useState([])
  // Keyed by ordering_sheet_id -- { itemCount, valuePaise, unresolvedCount }
  // for whatever page of rows is currently shown (see fetchLineStatsForSheets).
  var [lineStats, setLineStats] = useState({})
  var [totalCount, setTotalCount] = useState(0)
  var [page, setPage] = useState(0)
  var [loading, setLoading] = useState(true)
  var [loadError, setLoadError] = useState(null)

  // status: '' | 'converted' | 'unconverted'. Filters open/closed, same
  // pattern as StoreRequisitions.jsx's own search+filters bar.
  var [venueId, setVenueId] = useState('')
  var [status, setStatus] = useState('')
  var [dateFrom, setDateFrom] = useState('')
  var [dateTo, setDateTo] = useState('')
  var [filtersOpen, setFiltersOpen] = useState(false)
  var [search, setSearch] = useState('')
  var [searchDebounced, setSearchDebounced] = useState('')
  useEffect(function () {
    var t = setTimeout(function () { setSearchDebounced(search.trim()) }, 350)
    return function () { clearTimeout(t) }
  }, [search])

  var loadSeq = useRef(0)

  async function load() {
    var mySeq = ++loadSeq.current
    setLoading(true)
    var offset = page * PAGE_SIZE
    var res = await fetchOrderingSheetsPage(
      { search: searchDebounced, venueId: venueId, status: status, dateFrom: dateFrom, dateTo: dateTo },
      { from: offset, to: offset + PAGE_SIZE - 1 }
    )
    if (mySeq !== loadSeq.current) return
    if (res.error) { setLoadError(res.error.message || 'Failed to load'); setLoading(false); return }
    setLoadError(null)
    // A row that was the last one on the last page (converted/deleted here,
    // or by someone else via realtime) leaves `page` pointing past the new
    // end -- step back to the new last page instead of showing "no sheets".
    if ((res.data || []).length === 0 && res.count > 0 && page > 0) {
      setPage(Math.max(0, Math.ceil(res.count / PAGE_SIZE) - 1))
      return
    }
    setRows(res.data || [])
    setTotalCount(res.count || 0)
    setLoading(false)
    var stats = await fetchLineStatsForSheets((res.data || []).map(function (r) { return r.id }))
    if (mySeq !== loadSeq.current) return
    setLineStats(stats)
  }

  var loadRef = useRef(load)
  loadRef.current = load
  useEffect(function () { loadRef.current() }, [page, venueId, status, dateFrom, dateTo, searchDebounced])
  // A filter/search change can leave `page` pointing past the end of the
  // now-smaller result set -- reset to page one whenever what's being
  // filtered on changes.
  useEffect(function () { setPage(0) }, [venueId, status, dateFrom, dateTo, searchDebounced])
  // ordering_sheet_requisitions changes whenever a sheet is converted
  // elsewhere -- the Converted badge and the Converted/Not-converted filter
  // both read off it, so it needs the same realtime refresh as the sheets
  // themselves.
  useRealtime(['ordering_sheets', 'ordering_sheet_requisitions'], function () { loadRef.current() })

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

  var filterCount = (venueId ? 1 : 0) + (status ? 1 : 0) + (dateFrom ? 1 : 0) + (dateTo ? 1 : 0)
  function resetFilters() { setVenueId(''); setStatus(''); setDateFrom(''); setDateTo('') }

  return (
    <div className="space-y-4">
      <div className="min-w-0">
        <h2 className="text-lg font-bold text-slate-900 truncate">Ordering Sheets</h2>
        <p className="text-xs text-slate-400">{totalCount} sheet{totalCount === 1 ? '' : 's'}</p>
      </div>

      <div className="flex gap-2">
        <div className="relative flex-1 min-w-0">
          <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          <input type="text" value={search} onChange={function (e) { setSearch(e.target.value) }}
            placeholder="Search by slip no. / function / vendor…"
            className="w-full h-10 pl-9 pr-8 border border-slate-300 rounded-lg bg-white text-sm placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
            style={{ fontSize: '16px' }} />
          {search && (
            <button onClick={function () { setSearch('') }} aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
        <button type="button" onClick={function () { setFiltersOpen(!filtersOpen) }} aria-expanded={filtersOpen}
          className={'shrink-0 inline-flex items-center gap-2 h-10 px-3.5 rounded-lg border text-[13px] font-semibold transition-colors ' + (filtersOpen || filterCount > 0 ? 'bg-indigo-50 border-indigo-300 text-indigo-700' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50')}>
          <Icon name="filter" size={15} />
          Filters
          {filterCount > 0 && <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-indigo-600 text-white text-[10.5px] font-bold tabular-nums">{filterCount}</span>}
          <Icon name="chevronDown" size={14} className={'transition-transform ' + (filtersOpen ? 'rotate-180' : '')} />
        </button>
      </div>

      <div className="space-y-2">
        {filterCount > 0 && !filtersOpen && (
          <button onClick={resetFilters} className="text-[11px] font-bold text-red-600 hover:text-red-700">
            Reset filters
          </button>
        )}
        {filtersOpen && (
          <div className="bg-white border border-slate-200 rounded-xl p-3 sm:p-3.5 space-y-3">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_auto] items-end">
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-[12px] font-medium text-slate-500 mb-1.5">Status</label>
                <div className="grid grid-cols-3 sm:inline-grid h-10 p-1 rounded-lg bg-slate-100 border border-slate-200">
                  {['', 'converted', 'unconverted'].map(function (f) {
                    var label = f === '' ? 'All' : f === 'converted' ? 'Converted' : 'Not converted'
                    var on = status === f
                    return (
                      <button key={f || 'all'} type="button" aria-pressed={on} onClick={function () { setStatus(f === status ? '' : f) }}
                        className={'px-3.5 rounded-md text-[13px] font-semibold whitespace-nowrap transition-colors ' +
                          (on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800')}>
                        {label}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className="min-w-0">
                <label className="block text-[12px] font-medium text-slate-500 mb-1.5">From</label>
                <input type="date" value={dateFrom} max={dateTo || undefined}
                  onChange={function (e) { setDateFrom(e.target.value) }}
                  className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" style={{ fontSize: '15px' }} />
              </div>
              <div className="min-w-0">
                <label className="block text-[12px] font-medium text-slate-500 mb-1.5">To</label>
                <input type="date" value={dateTo} min={dateFrom || undefined}
                  onChange={function (e) { setDateTo(e.target.value) }}
                  className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" style={{ fontSize: '15px' }} />
              </div>
              <button type="button" onClick={resetFilters} disabled={filterCount === 0}
                className="col-span-2 sm:col-span-1 h-10 px-3.5 inline-flex items-center justify-center gap-1.5 rounded-lg text-[13px] font-semibold text-red-600 hover:bg-red-50 disabled:text-slate-400 disabled:hover:bg-transparent disabled:cursor-default transition-colors">
                <Icon name="refresh" size={14} />Reset
              </button>
            </div>
            <div>
              <label className="block text-[12px] font-medium text-slate-500 mb-1.5">Venue</label>
              <div className="flex flex-wrap gap-1 p-1 rounded-lg bg-slate-100 border border-slate-200 w-fit">
                {[{ id: '', code: 'All' }].concat(venues).map(function (v) {
                  var on = venueId === String(v.id || '')
                  return (
                    <button key={v.id || 'all'} type="button" aria-pressed={on} onClick={function () { setVenueId(v.id ? (venueId === String(v.id) ? '' : String(v.id)) : '') }}
                      className={'h-8 px-3 rounded-md text-[13px] font-semibold whitespace-nowrap transition-colors ' +
                        (on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800')}>
                      {v.code || v.name}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {loadError && <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{loadError}</div>}
      {loading ? (
        <p className="text-sm text-gray-400 text-center py-8">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-400 text-center py-8">{totalCount === 0 ? 'No Ordering Sheets yet. Create one from an eligible expense.' : 'No Ordering Sheets match these filters.'}</p>
      ) : (
        <div className="space-y-2.5">
          {rows.map(function (r) {
            var converted = (r.ordering_sheet_requisitions || []).length > 0
            var stats = lineStats[r.id]
            return (
              <button key={r.id} type="button" onClick={function () { openDetail(r) }}
                className="w-full text-left bg-white border border-slate-200 rounded-2xl px-4 py-4 flex gap-4 items-stretch hover:border-indigo-300 transition-colors">
                <div className="min-w-0 flex-1 flex flex-col">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[15px] font-extrabold text-slate-900 truncate">
                        {sheetNo(r.id)}{r.function_label ? <span className="font-semibold text-slate-600"> · {r.function_label}</span> : null}
                      </p>
                      <p className="mt-0.5 text-[12.5px] text-slate-500 truncate">
                        {formatDate(r.sheet_date)}{r.venues ? ' · ' + (r.venues.code || r.venues.name) : ''}{r.expenses && r.expenses.vendor_name ? ' · ' + r.expenses.vendor_name : ''}
                      </p>
                    </div>
                    <Icon name="chevronRight" size={15} className="shrink-0 text-slate-300 mt-0.5" />
                  </div>
                  <div className="mt-auto pt-2.5 flex items-center gap-2.5 flex-wrap">
                    <span className={'shrink-0 text-[10.5px] font-extrabold uppercase rounded-full px-2.5 py-0.5 ' + (converted ? 'text-emerald-700 bg-emerald-50' : 'text-slate-500 bg-slate-100')}>
                      {converted ? 'Converted' : 'Not converted'}
                    </span>
                    {stats && <span className="text-[12px] text-slate-500">{stats.itemCount} item{stats.itemCount === 1 ? '' : 's'}</span>}
                    {stats && stats.unresolvedCount > 0 && (
                      <span className="text-[12px] font-bold text-amber-700">{stats.unresolvedCount} not received</span>
                    )}
                    {r.remarks && (
                      <span className="text-[12px] text-slate-400 italic truncate" title={r.remarks}>&ldquo;{r.remarks}&rdquo;</span>
                    )}
                  </div>
                </div>
                <div className="shrink-0 w-[132px] rounded-xl px-3.5 py-3 text-white bg-gradient-to-br from-indigo-500 to-indigo-600 shadow-[0_6px_16px_-6px_rgba(79,70,229,0.45)] flex flex-col justify-center">
                  <p className="text-[10px] font-bold uppercase tracking-wide text-indigo-100">Purchased</p>
                  <p className="mt-0.5 text-lg font-extrabold tabular-nums">{stats ? formatPoints(stats.valuePaise) : '…'}</p>
                </div>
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
