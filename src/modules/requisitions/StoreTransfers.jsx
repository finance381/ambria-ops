import { useState, useEffect, useRef, useMemo } from 'react'
import { supabase, fetchAll } from '../../lib/supabase'
import { formatDate, formatPoints } from '../../lib/format'
import { hasPerm } from '../../lib/permissions'
import { useRealtime } from '../../lib/useRealtime'
import { useReferenceData } from '../../lib/referenceData.jsx'
import StoreTransferForm from './StoreTransferForm'
import StoreTransferDetail from './StoreTransferDetail'
import Icon from '../../components/ui/Icon'

var PAGE_SIZE = 20
var STATUS_BADGE = {
  requested: { label: 'Requested', cls: 'bg-amber-50 text-amber-700', dot: 'bg-amber-500' },
  fulfilled: { label: 'Fulfilled', cls: 'bg-emerald-50 text-emerald-700', dot: 'bg-emerald-500' },
  rejected: { label: 'Rejected', cls: 'bg-slate-100 text-slate-600', dot: 'bg-slate-400' },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600', dot: 'bg-slate-400' },
  reversed: { label: 'Reversed', cls: 'bg-rose-50 text-rose-700', dot: 'bg-rose-500' },
}

function StoreTransfers({ profile, onConvertToRequisition }) {
  var canFulfil = hasPerm(profile?.permsNew, 'procurement.store_transfers.fulfil')
  var [view, setView] = useState('list')
  var [detailId, setDetailId] = useState(null)
  var [tab, setTab] = useState(canFulfil ? 'tofulfil' : 'mine')

  var [rows, setRows] = useState([])
  var [totalCount, setTotalCount] = useState(0)
  var [page, setPage] = useState(0)
  var [loading, setLoading] = useState(true)
  var [loadError, setLoadError] = useState(null)

  var refData = useReferenceData()
  // Unfiltered (not just .active) -- a transfer filter needs to reach a
  // venue's history even after it's deactivated, unlike StoreTransferForm's
  // own venue pickers, which only ever offer active ones for a NEW transfer.
  var venues = refData.venues || []
  var venueMap = useMemo(function () {
    var m = {}
    ;(refData.venues || []).forEach(function (v) { m[v.id] = v })
    return m
  }, [refData.venues])

  // From/To venue + date-range filters -- apply across every tab (additive
  // to whichever status/ownership condition the active tab already applies),
  // so "value moved from X to Y" can be answered without losing the
  // To Fulfil / My Requests grouping.
  var [filtersOpen, setFiltersOpen] = useState(false)
  var [fromVenueFilter, setFromVenueFilter] = useState('')
  var [toVenueFilter, setToVenueFilter] = useState('')
  var [dateFrom, setDateFrom] = useState('')
  var [dateTo, setDateTo] = useState('')
  var [categoryFilter, setCategoryFilter] = useState('')
  var filterCount = (fromVenueFilter ? 1 : 0) + (toVenueFilter ? 1 : 0) + (dateFrom ? 1 : 0) + (dateTo ? 1 : 0) + (categoryFilter ? 1 : 0)
  function resetFilters() { setFromVenueFilter(''); setToVenueFilter(''); setDateFrom(''); setDateTo(''); setCategoryFilter('') }

  // Categories under the "Catering Store" sub-department only -- same scope
  // AdminItems.jsx uses to tell a catering-store item apart from a regular
  // inventory one. Loaded once; this list doesn't change often enough to
  // need realtime.
  var [csCategories, setCsCategories] = useState([])
  useEffect(function () {
    var cancelled = false
    Promise.all([
      supabase.from('sub_departments').select('id, name'),
      supabase.from('categories').select('id, name, sub_department_id').order('name'),
    ]).then(function (res) {
      if (cancelled) return
      var csSubDept = (res[0].data || []).find(function (sd) { return sd.name === 'Catering Store' })
      setCsCategories(csSubDept ? (res[1].data || []).filter(function (c) { return c.sub_department_id === csSubDept.id }) : [])
    })
    return function () { cancelled = true }
  }, [])

  // The id set of catering_store_items in the selected category -- null
  // means "no category filter", [] means "category picked but it has no
  // items yet" (so every downstream query should return nothing, not
  // everything).
  var [categoryItemIds, setCategoryItemIds] = useState(null)
  useEffect(function () {
    if (!categoryFilter) { setCategoryItemIds(null); return }
    var cancelled = false
    supabase.from('catering_store_items').select('id').eq('category_id', categoryFilter).then(function (res) {
      if (cancelled) return
      setCategoryItemIds((res.data || []).map(function (r) { return r.id }))
    })
    return function () { cancelled = true }
  }, [categoryFilter])

  var loadSeq = useRef(0)

  async function load() {
    var mySeq = ++loadSeq.current
    setLoading(true)
    // Category filter narrows to transfers carrying at least one line in
    // that category -- store_transfers itself has no category, only its
    // items do, so this resolves the matching transfer ids first via
    // store_transfer_items, same two-hop shape the summary query below
    // takes directly on that table.
    var transferIdFilter = null
    if (categoryFilter) {
      if (!categoryItemIds || categoryItemIds.length === 0) {
        if (mySeq !== loadSeq.current) return
        setRows([]); setTotalCount(0); setLoading(false); return
      }
      var tiRows = await fetchAll(supabase.from('store_transfer_items').select('store_transfer_id')
        .eq('item_source', 'catering_store').in('item_id', categoryItemIds))
      if (mySeq !== loadSeq.current) return
      transferIdFilter = [...new Set(tiRows.map(function (r) { return r.store_transfer_id }))]
      if (transferIdFilter.length === 0) { setRows([]); setTotalCount(0); setLoading(false); return }
    }
    var offset = page * PAGE_SIZE
    var q = supabase.from('store_transfers')
      .select('id, transfer_no, from_venue_id, to_venue_id, transfer_date, status, total_paise, requested_by, requested_at, store_transfer_items(count)', { count: 'exact' })
      .order('transfer_date', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1)
    if (tab === 'tofulfil') {
      q = q.eq('status', 'requested')
      // Non-admins can't self-fulfil (server-enforced); admins can, so their
      // own requests still show up here.
      if (profile?.role !== 'admin') q = q.neq('requested_by', profile.id)
    }
    else if (tab === 'mine') q = q.eq('requested_by', profile.id)
    if (fromVenueFilter) q = q.eq('from_venue_id', fromVenueFilter)
    if (toVenueFilter) q = q.eq('to_venue_id', toVenueFilter)
    if (dateFrom) q = q.gte('transfer_date', dateFrom)
    if (dateTo) q = q.lte('transfer_date', dateTo)
    if (transferIdFilter) q = q.in('id', transferIdFilter)
    var res = await q
    if (mySeq !== loadSeq.current) return
    if (res.error) { setLoadError(res.error.message || 'Failed to load'); setLoading(false); return }
    setLoadError(null)
    if ((res.data || []).length === 0 && (res.count || 0) > 0 && page > 0) {
      setPage(Math.max(0, Math.ceil((res.count || 0) / PAGE_SIZE) - 1))
      return
    }
    setRows(res.data || [])
    setTotalCount(res.count || 0)
    setLoading(false)
  }

  var loadRef = useRef(load)
  loadRef.current = load
  useEffect(function () { loadRef.current() }, [page, tab, fromVenueFilter, toVenueFilter, dateFrom, dateTo, categoryFilter, categoryItemIds])
  useEffect(function () { setPage(0) }, [tab, fromVenueFilter, toVenueFilter, dateFrom, dateTo, categoryFilter])
  // A leftover search term from a previous filter combination would
  // otherwise make the new one's breakdown table look empty (or miss
  // matches) while the header totals above it are already correct.
  useEffect(function () { setItemSearch('') }, [fromVenueFilter, toVenueFilter, dateFrom, dateTo, categoryFilter])
  var [summaryRefreshKey, setSummaryRefreshKey] = useState(0)
  useRealtime(['store_transfers'], function () { loadRef.current(); setSummaryRefreshKey(function (k) { return k + 1 }) })

  // "Value moved" summary -- separate from the paginated card list above,
  // since that only ever sums the 20 rows on the current page. Shown once a
  // From and/or To venue is picked (the literal ask: how much moved between
  // 2 locations, or into/out of just 1). Scoped to FULFILLED transfers only
  // (status filter only applies to physically-completed moves) -- a still-
  // 'requested' transfer hasn't touched any allocation yet, so counting it
  // here would overstate what's actually moved; a 'reversed' one moved and
  // then came back, so it's left out of this total too.
  var showSummary = !!(fromVenueFilter || toVenueFilter)
  var [summaryLoading, setSummaryLoading] = useState(false)
  var [summaryError, setSummaryError] = useState(null)
  var [summaryItems, setSummaryItems] = useState([])
  var [summaryTotals, setSummaryTotals] = useState({ value: 0, transfers: 0, lines: 0 })
  var [itemSearch, setItemSearch] = useState('')

  useEffect(function () {
    if (!showSummary) {
      setSummaryItems([]); setSummaryTotals({ value: 0, transfers: 0, lines: 0 }); setSummaryError(null)
      return
    }
    if (categoryFilter && (!categoryItemIds || categoryItemIds.length === 0)) {
      setSummaryItems([]); setSummaryTotals({ value: 0, transfers: 0, lines: 0 }); setSummaryError(null); setSummaryLoading(false)
      return
    }
    var cancelled = false
    setSummaryLoading(true); setSummaryError(null)
    var q = supabase.from('store_transfer_items')
      .select('item_source, item_id, item_name, unit, qty, amount_paise, store_transfer_id, store_transfers!inner(from_venue_id, to_venue_id, status, transfer_date)')
      .eq('store_transfers.status', 'fulfilled')
      .order('id')  // fetchAll pages via .range() -- needs a stable order, or a page boundary can duplicate/skip rows
    if (fromVenueFilter) q = q.eq('store_transfers.from_venue_id', fromVenueFilter)
    if (toVenueFilter) q = q.eq('store_transfers.to_venue_id', toVenueFilter)
    if (dateFrom) q = q.gte('store_transfers.transfer_date', dateFrom)
    if (dateTo) q = q.lte('store_transfers.transfer_date', dateTo)
    if (categoryFilter) q = q.eq('item_source', 'catering_store').in('item_id', categoryItemIds)
    fetchAll(q).then(function (itemRows) {
      if (cancelled) return
      var byItem = {}
      var totalValue = 0
      var transferIds = {}
      itemRows.forEach(function (r) {
        totalValue += Number(r.amount_paise || 0)
        transferIds[r.store_transfer_id] = true
        var k = r.item_source + '|' + r.item_id
        if (!byItem[k]) byItem[k] = { key: k, name: r.item_name, unit: r.unit, qty: 0, value: 0 }
        byItem[k].qty += Number(r.qty || 0)
        byItem[k].value += Number(r.amount_paise || 0)
      })
      var list = Object.keys(byItem).map(function (k) { return byItem[k] })
        .sort(function (a, b) { return b.value - a.value })
      setSummaryItems(list)
      setSummaryTotals({ value: totalValue, transfers: Object.keys(transferIds).length, lines: itemRows.length })
      setSummaryError(null)
      setSummaryLoading(false)
    }).catch(function (e) {
      if (cancelled) return
      setSummaryError(e.message || 'Failed to load summary')
      setSummaryLoading(false)
    })
    return function () { cancelled = true }
  }, [showSummary, fromVenueFilter, toVenueFilter, dateFrom, dateTo, categoryFilter, categoryItemIds, summaryRefreshKey])

  var totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE))
  var pageNow = Math.min(page, totalPages - 1)

  function venueCode(id) { return (venueMap[id] && venueMap[id].code) || ('#' + id) }
  function venueName(id) { return (venueMap[id] && venueMap[id].name) || '' }

  function openForm() { setView('form') }
  function openDetail(id) { setDetailId(id); setView('detail') }

  if (view === 'form') {
    return (
      <StoreTransferForm profile={profile}
        onCancel={function () { setView('list') }}
        onDone={function () { setView('list'); loadRef.current() }} />
    )
  }
  if (view === 'detail') {
    return (
      <StoreTransferDetail id={detailId} profile={profile}
        onBack={function () { setView('list'); loadRef.current() }}
        onConvertToRequisition={onConvertToRequisition} />
    )
  }

  var tabs = [].concat(
    canFulfil ? [{ key: 'tofulfil', label: 'To Fulfil' }] : [],
    [{ key: 'mine', label: 'My Requests' }, { key: 'all', label: 'All' }]
  )

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-nowrap">
        <div className="min-w-0">
          <h2 className="text-lg font-bold text-slate-900 truncate">Store Transfer</h2>
          <p className="text-xs text-slate-400">{totalCount} transfer{totalCount === 1 ? '' : 's'}</p>
        </div>
        <button onClick={openForm}
          className="shrink-0 inline-flex items-center gap-1.5 h-10 px-4 text-sm font-bold text-white bg-indigo-600 rounded-lg shadow-sm hover:bg-indigo-700 active:bg-indigo-800 transition-colors whitespace-nowrap">
          <Icon name="plus" size={16} />New Transfer
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex sm:inline-flex h-10 p-1 rounded-lg bg-white border border-slate-200">
          {tabs.map(function (t) {
            var on = tab === t.key
            return (
              <button key={t.key} type="button" aria-pressed={on} onClick={function () { setTab(t.key) }}
                className={'flex-1 sm:flex-none px-3.5 rounded-md text-[13px] font-semibold whitespace-nowrap transition-colors ' +
                  (on ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-500 hover:text-slate-800')}>
                {t.label}
              </button>
            )
          })}
        </div>
        <button type="button" onClick={function () { setFiltersOpen(!filtersOpen) }} aria-expanded={filtersOpen}
          className={'shrink-0 inline-flex items-center gap-2 h-10 px-3.5 rounded-lg border text-[13px] font-semibold transition-colors ' +
            (filtersOpen || filterCount > 0 ? 'bg-indigo-50 border-indigo-300 text-indigo-700' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50')}>
          <Icon name="filter" size={15} />Filters
          {filterCount > 0 && (
            <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-indigo-600 text-white text-[10.5px] font-bold tabular-nums">{filterCount}</span>
          )}
        </button>
        {filterCount > 0 && !filtersOpen && (
          <button type="button" onClick={resetFilters} className="text-[11px] font-bold text-red-600 hover:text-red-700">
            Reset filters
          </button>
        )}
      </div>

      {filtersOpen && (
        <div className="bg-white border border-slate-200 rounded-xl p-3 sm:p-3.5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] items-end">
            <div className="min-w-0">
              <label className="block text-[12px] font-medium text-slate-500 mb-1.5">Category</label>
              <select value={categoryFilter} onChange={function (e) { setCategoryFilter(e.target.value) }}
                className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" style={{ fontSize: '15px' }}>
                <option value="">Any</option>
                {csCategories.map(function (c) { return <option key={c.id} value={c.id}>{c.name}</option> })}
              </select>
            </div>
            <div className="min-w-0">
              <label className="block text-[12px] font-medium text-slate-500 mb-1.5">From venue</label>
              <select value={fromVenueFilter} onChange={function (e) { setFromVenueFilter(e.target.value) }}
                className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" style={{ fontSize: '15px' }}>
                <option value="">Any</option>
                {venues.map(function (v) { return <option key={v.id} value={v.id}>{v.code} — {v.name}</option> })}
              </select>
            </div>
            <div className="min-w-0">
              <label className="block text-[12px] font-medium text-slate-500 mb-1.5">To venue</label>
              <select value={toVenueFilter} onChange={function (e) { setToVenueFilter(e.target.value) }}
                className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" style={{ fontSize: '15px' }}>
                <option value="">Any</option>
                {venues.map(function (v) { return <option key={v.id} value={v.id}>{v.code} — {v.name}</option> })}
              </select>
            </div>
            <div className="min-w-0">
              <label className="block text-[12px] font-medium text-slate-500 mb-1.5">Date from</label>
              <input type="date" value={dateFrom} max={dateTo || undefined}
                onChange={function (e) { setDateFrom(e.target.value) }}
                className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" style={{ fontSize: '15px' }} />
            </div>
            <div className="min-w-0">
              <label className="block text-[12px] font-medium text-slate-500 mb-1.5">Date to</label>
              <input type="date" value={dateTo} min={dateFrom || undefined}
                onChange={function (e) { setDateTo(e.target.value) }}
                className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" style={{ fontSize: '15px' }} />
            </div>
            <button type="button" onClick={resetFilters} disabled={filterCount === 0}
              className="col-span-2 sm:col-span-1 h-10 px-3.5 inline-flex items-center justify-center gap-1.5 rounded-lg text-[13px] font-semibold text-red-600 hover:bg-red-50 disabled:text-slate-400 disabled:hover:bg-transparent disabled:cursor-default transition-colors">
              Reset
            </button>
          </div>
        </div>
      )}

      {showSummary && (
        <div className="bg-white border border-indigo-200 rounded-xl p-4 space-y-3">
          <p className="text-[12px] font-semibold text-slate-500 flex items-center gap-1 flex-wrap">
            <span className="font-bold text-slate-700">{fromVenueFilter ? venueCode(fromVenueFilter) : 'Any venue'}</span>
            <Icon name="arrowRight" size={12} className="text-slate-400" />
            <span className="font-bold text-indigo-700">{toVenueFilter ? venueCode(toVenueFilter) : 'Any venue'}</span>
            <span className="text-slate-400">· Fulfilled transfers only{(dateFrom || dateTo) ? ' · ' + (dateFrom || '…') + ' to ' + (dateTo || '…') : ''}</span>
          </p>
          {/* The headline figure gets its own accent tile -- Transfers/Line
              items are context for it, not peers of it, so they read as
              lighter, secondary tiles beside it rather than three equal
              lines of plain text. */}
          <div className="grid grid-cols-2 sm:grid-cols-[1.4fr_1fr_1fr] gap-2.5">
            <div className="col-span-2 sm:col-span-1 rounded-xl p-3.5 text-white bg-gradient-to-br from-indigo-500 to-indigo-600 shadow-[0_6px_16px_-6px_rgba(79,70,229,0.45)]">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-indigo-100">Value moved</p>
              <p className="mt-0.5 text-2xl font-extrabold tabular-nums">{summaryLoading ? '…' : formatPoints(summaryTotals.value)}</p>
            </div>
            <div className="rounded-xl p-3.5 bg-slate-50 border border-slate-200">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Transfers</p>
              <p className="mt-0.5 text-2xl font-extrabold text-slate-800 tabular-nums">{summaryLoading ? '…' : summaryTotals.transfers}</p>
            </div>
            <div className="rounded-xl p-3.5 bg-slate-50 border border-slate-200">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Line items</p>
              <p className="mt-0.5 text-2xl font-extrabold text-slate-800 tabular-nums">{summaryLoading ? '…' : summaryTotals.lines}</p>
            </div>
          </div>

          {summaryError ? (
            <p className="text-red-600 text-[12px]">Failed to load summary: {summaryError}</p>
          ) : summaryLoading ? (
            <p className="text-slate-400 text-[12px]">Loading summary…</p>
          ) : summaryItems.length === 0 ? (
            <p className="text-slate-400 text-[12px]">No fulfilled transfers match these filters.</p>
          ) : (
            <>
              <div className="relative">
                <Icon name="search" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
                <input type="text" value={itemSearch} onChange={function (e) { setItemSearch(e.target.value) }}
                  placeholder="Search items…"
                  className="w-full h-9 pl-8 pr-3 border border-slate-300 rounded-lg bg-white text-[13px] placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  style={{ fontSize: '16px' }} />
              </div>
              {(function () {
                var shown = summaryItems.filter(function (it) { return !itemSearch || it.name.toLowerCase().indexOf(itemSearch.toLowerCase()) !== -1 })
                if (shown.length === 0) return <p className="text-slate-400 text-[12px] py-4 text-center">No items match "{itemSearch}".</p>
                return (
                  <div className="max-h-80 overflow-y-auto pr-0.5 -mr-0.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
                      {shown.map(function (it) {
                        return (
                          <div key={it.key} className="relative min-w-0 bg-slate-50 border border-slate-200 rounded-lg pl-3 pr-3 py-2 before:content-[''] before:absolute before:left-0 before:top-0 before:bottom-0 before:w-[3px] before:rounded-l-lg before:bg-indigo-300">
                            <div className="flex items-start justify-between gap-2">
                              <p className="min-w-0 flex-1 text-[12.5px] font-semibold text-slate-800 truncate" title={it.name}>{it.name}</p>
                              <p className="shrink-0 text-[13px] font-bold text-slate-900 tabular-nums">{formatPoints(it.value)}</p>
                            </div>
                            <p className="mt-0.5 text-[11px] font-medium text-slate-500 tabular-nums">
                              {Number(it.qty).toLocaleString('en-IN', { maximumFractionDigits: 2 })}{it.unit ? ' ' + it.unit : ''}
                            </p>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })()}
            </>
          )}
        </div>
      )}

      {loadError ? (
        <p className="text-red-600 text-sm text-center py-8">Failed to load: {loadError}</p>
      ) : loading ? (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map(function (i) { return <div key={i} className="h-[92px] rounded-xl bg-white border border-slate-200 animate-pulse" /> })}
        </div>
      ) : rows.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
          <div className="mx-auto w-11 h-11 rounded-full bg-indigo-50 text-indigo-500 flex items-center justify-center"><Icon name="transfer" size={20} /></div>
          <p className="mt-2 text-sm font-semibold text-slate-600">No store transfers here</p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
            {rows.map(function (r) {
              var badge = STATUS_BADGE[r.status] || STATUS_BADGE.requested
              var names = [venueName(r.from_venue_id), venueName(r.to_venue_id)]
              var itemCount = (r.store_transfer_items && r.store_transfer_items[0] && r.store_transfer_items[0].count) || 0
              return (
                <button key={r.id} type="button" onClick={function () { openDetail(r.id) }}
                  className="w-full min-w-0 text-left bg-white border border-slate-200 rounded-xl px-3.5 pt-3 pb-2.5 transition-all duration-200 ease-out hover:border-indigo-300 hover:shadow-[0_10px_24px_-12px_rgba(79,70,229,0.3)]">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 text-[13px] font-extrabold text-slate-800">{venueCode(r.from_venue_id)}</span>
                        <Icon name="arrowRight" size={14} className="shrink-0 text-slate-500" />
                        <span className="px-2 py-0.5 rounded-md bg-indigo-50 text-[13px] font-extrabold text-indigo-700">{venueCode(r.to_venue_id)}</span>
                      </div>
                      {(names[0] || names[1]) && (
                        <p className="mt-1 text-[12.5px] font-semibold text-slate-600 truncate">{names[0]} → {names[1]}</p>
                      )}
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="text-[17px] font-extrabold text-slate-900 tabular-nums leading-tight">{formatPoints(r.total_paise || 0)}</p>
                      <p className="mt-0.5 text-[12px] font-semibold text-slate-600 tabular-nums">{itemCount} item{itemCount === 1 ? '' : 's'}</p>
                    </div>
                  </div>
                  <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between gap-3">
                    <p className="min-w-0 truncate text-[12px] font-medium text-slate-500">
                      {formatDate(r.transfer_date)} · #{r.id}{r.transfer_no ? ' · Slip ' + r.transfer_no : ''}
                    </p>
                    <span className={'shrink-0 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold ' + badge.cls}>
                      <span className={'w-1.5 h-1.5 rounded-full ' + badge.dot} />{badge.label}
                    </span>
                  </div>
                </button>
              )
            })}
          </div>

          {totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-xl px-4 py-2.5">
              <p className="text-[12px] font-semibold text-slate-500">Page {pageNow + 1} of {totalPages}</p>
              <div className="flex items-center gap-1">
                <button type="button" disabled={pageNow === 0} onClick={function () { setPage(Math.max(0, pageNow - 1)) }}
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} className="rotate-180" />
                </button>
                <button type="button" disabled={pageNow >= totalPages - 1} onClick={function () { setPage(Math.min(totalPages - 1, pageNow + 1)) }}
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} />
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

export default StoreTransfers
