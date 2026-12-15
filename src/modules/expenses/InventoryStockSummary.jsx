import { useState, useEffect, useMemo } from 'react'
import { supabase, fetchAll } from '../../lib/supabase'
import { formatDate, formatPaise } from '../../lib/format'
import { useReferenceData } from '../../lib/referenceData.jsx'
import MultiSearchDropdown from '../../components/ui/MultiSearchDropdown'
import Icon from '../../components/ui/Icon'
import HoverZoomThumb from '../../components/ui/HoverZoomThumb'
import { CARD, ON, OFF } from '../../lib/ui'
import InventoryStockMovements from './InventoryStockMovements'

function toYMD(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }

function presetRange(preset) {
  var d = new Date()
  if (preset === 'lastMonth') return { from: toYMD(new Date(d.getFullYear(), d.getMonth() - 1, 1)), to: toYMD(new Date(d.getFullYear(), d.getMonth(), 0)) }
  if (preset === 'ytd') return { from: toYMD(new Date(d.getFullYear(), 0, 1)), to: toYMD(d) }
  return { from: toYMD(new Date(d.getFullYear(), d.getMonth(), 1)), to: toYMD(d) }
}

function fmtQty(n) {
  var num = Number(n || 0)
  if (!isFinite(num)) return '0'
  var rounded = Math.round(num * 100) / 100
  return String(rounded)
}

// Blank reads as "nothing happened here" rather than as a zero someone typed.
function qtyCell(n, cls) {
  var num = Number(n || 0)
  if (!num) return <span className="text-slate-300">—</span>
  return <span className={cls} data-notranslate>{fmtQty(num)}</span>
}

function imgUrl(path) {
  if (!path) return ''
  try { return supabase.storage.from('images').getPublicUrl(path).data?.publicUrl || '' } catch (e) { return '' }
}

// 12 tracks -- name, unit, dept, and 9 figure columns (Opening/In/Out/
// Transfers in/Transfers out/Closing/Value/Live/Unreconciled). Shared by
// the header row and every item row so a column and the figures under it
// can't drift. Widened past the header labels' own rendered width (at
// 10px bold uppercase + letter-spacing, "OPENING" and "UNRECONCILED" both
// overflowed their old, narrower tracks and visually drifted over their
// neighbors) -- this is what the original report was seeing.
var GRID_COLS = '@lg:grid-cols-[1fr_3.5rem_6rem_5.5rem_4.5rem_4.5rem_4.5rem_4.5rem_5.5rem_6rem_5rem_7.5rem]'
var PAGE_SIZE = 25
var COL_HEAD = 'text-[10px] font-bold uppercase tracking-[0.08em] text-slate-500 text-right whitespace-nowrap'
var SEARCH_DEBOUNCE_MS = 300

function InventoryStockSummary({ profile, onBack }) {
  var refData = useReferenceData()
  var venues = (refData && refData.venues) || []
  var venueNameById = useMemo(function () {
    var m = {}
    venues.forEach(function (v) { m[v.id] = (v.code ? v.code + ' — ' : '') + v.name })
    return m
  }, [venues])

  var today = toYMD(new Date())
  var [periodMode, setPeriodMode] = useState('period') // 'period' | 'today'
  var [datePreset, setDatePreset] = useState('month') // 'month' | 'lastMonth' | 'ytd' | 'custom'
  var monthRange = presetRange('month')
  var [dateFrom, setDateFrom] = useState(monthRange.from)
  var [dateTo, setDateTo] = useState(monthRange.to)
  var [venueFilters, setVenueFilters] = useState([]) // [] = every venue, incl. Unassigned
  var [hideZero, setHideZero] = useState(true)
  var [filtersOpen, setFiltersOpen] = useState(false)
  var [subDeptFilters, setSubDeptFilters] = useState([])
  var [catFilters, setCatFilters] = useState([])
  var [subCatFilters, setSubCatFilters] = useState([])
  var [searchInput, setSearchInput] = useState('')
  var [searchText, setSearchText] = useState('')
  var [page, setPage] = useState(0)
  var [expanded, setExpanded] = useState({}) // itemKey -> true
  var [drill, setDrill] = useState(null) // { source, id, name, unit, venueId, venueLabel }

  var [subDeptOptions, setSubDeptOptions] = useState([])
  var [catOptions, setCatOptions] = useState([])
  var [subCatOptions, setSubCatOptions] = useState([])
  var [rows, setRows] = useState([]) // one already-aggregated row per item, this page only
  var [totalCount, setTotalCount] = useState(0)
  var [grandTotalPaise, setGrandTotalPaise] = useState(0)
  var [loading, setLoading] = useState(true)

  // Debounce what's typed before it drives a server round-trip.
  useEffect(function () {
    var t = setTimeout(function () { setSearchText(searchInput.trim()) }, SEARCH_DEBOUNCE_MS)
    return function () { clearTimeout(t) }
  }, [searchInput])

  // Filter dropdown option lists -- every department/category/sub-category
  // that could appear, independent of what's in view on the current page.
  // Labels match the RPC's own formatting exactly so a selected filter matches.
  useEffect(function () {
    async function loadFilterOptions() {
      var results = await Promise.all([
        fetchAll(supabase.from('sub_departments').select('id, name, code')),
        fetchAll(supabase.from('categories').select('name')),
        fetchAll(supabase.from('sub_categories').select('name')),
      ])
      var dSeen = { Unassigned: true }
      ;(results[0] || []).forEach(function (sd) { dSeen[(sd.code ? sd.code + ' — ' : '') + sd.name] = true })
      setSubDeptOptions(Object.keys(dSeen).sort().map(function (d) { return { value: d, label: d } }))

      var cSeen = { Uncategorized: true }
      ;(results[1] || []).forEach(function (c) { if (c.name) cSeen[c.name] = true })
      setCatOptions(Object.keys(cSeen).sort().map(function (c) { return { value: c, label: c } }))

      var scSeen = { Uncategorized: true }
      ;(results[2] || []).forEach(function (sc) { if (sc.name) scSeen[sc.name] = true })
      setSubCatOptions(Object.keys(scSeen).sort().map(function (sc) { return { value: sc, label: sc } }))
    }
    loadFilterOptions().catch(function (e) { console.error('STOCK_SUMMARY_FILTER_OPTIONS_FAIL', e) })
  }, [])

  function applyPreset(p) {
    setDatePreset(p)
    if (p === 'custom') return
    var r = presetRange(p)
    setDateFrom(r.from)
    setDateTo(r.to)
  }

  async function loadRows(pageArg) {
    setLoading(true)
    var pFrom = periodMode === 'today' ? today : dateFrom
    var pTo = periodMode === 'today' ? today : dateTo
    var venueIds = venueFilters.filter(function (v) { return v !== 'unassigned' }).map(Number)
    var includeUnassigned = venueFilters.length === 0 || venueFilters.indexOf('unassigned') !== -1
    try {
      var { data, error } = await supabase.rpc('rpc_stock_summary', {
        p_from: pFrom, p_to: pTo,
        p_venue_filter_active: venueFilters.length > 0,
        p_venue_ids: venueIds,
        p_include_unassigned: includeUnassigned,
        p_dept_names: subDeptFilters.length > 0 ? subDeptFilters : null,
        p_cat_names: catFilters.length > 0 ? catFilters : null,
        p_hide_zero: hideZero,
        p_limit: PAGE_SIZE,
        p_offset: pageArg * PAGE_SIZE,
        p_subcat_names: subCatFilters.length > 0 ? subCatFilters : null,
        p_search: searchText || null,
      })
      if (error) throw error
      setRows(data || [])
      if (data && data.length > 0) {
        setTotalCount(Number(data[0].total_count || 0))
        setGrandTotalPaise(Number(data[0].grand_total_paise || 0))
      } else if (pageArg === 0) {
        setTotalCount(0)
        setGrandTotalPaise(0)
      }
    } catch (e) {
      console.error('STOCK_SUMMARY_LOAD_FAIL', e)
      setRows([])
      if (pageArg === 0) { setTotalCount(0); setGrandTotalPaise(0) }
    }
    setLoading(false)
  }

  // Any filter change invalidates the current offset -- jump back to page 0
  // rather than risk requesting a page past the newly filtered total.
  useEffect(function () {
    setPage(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodMode, dateFrom, dateTo, venueFilters, hideZero, subDeptFilters, catFilters, subCatFilters, searchText])

  useEffect(function () {
    loadRows(page)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodMode, dateFrom, dateTo, venueFilters, hideZero, subDeptFilters, catFilters, subCatFilters, searchText, page])

  var includesToday = periodMode === 'today' || dateTo >= today

  var venueOptions = useMemo(function () {
    return venues.filter(function (v) { return v.active !== false }).map(function (v) { return { value: String(v.id), label: (v.code ? v.code + ' — ' : '') + v.name } })
      .concat([{ value: 'unassigned', label: 'Unassigned' }])
  }, [venues])

  // Each row is already aggregated and filtered server-side -- just attach
  // a stable key, the display image URL and the unreconciled figure.
  var displayRows = useMemo(function () {
    return rows.map(function (r) {
      return {
        key: r.item_source + ':' + r.item_id,
        source: r.item_source, id: r.item_id, name: r.item_name, unit: r.unit, dept: r.dept, cat: r.cat,
        image: imgUrl(r.image_path),
        opening: Number(r.opening || 0), purchase_in: Number(r.purchase_in || 0), req_out: Number(r.req_out || 0),
        transfer_in: Number(r.transfer_in || 0), transfer_out: Number(r.transfer_out || 0), other: Number(r.other || 0),
        closing: Number(r.closing || 0), live_qty: Number(r.live_qty || 0), rate_paise: r.rate_paise || 0,
        unreconciled: Number(r.live_qty || 0) - Number(r.closing || 0),
        venues: r.venues || [],
      }
    })
  }, [rows])

  var totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE))
  var activeFilterCount = venueFilters.length + subDeptFilters.length + catFilters.length + subCatFilters.length
  var anyOther = displayRows.some(function (a) { return !!a.other })

  function toggleExpand(key) {
    setExpanded(function (prev) { var next = Object.assign({}, prev); next[key] = !next[key]; return next })
  }

  if (drill) {
    return (
      <InventoryStockMovements
        source={drill.source} itemId={drill.id} name={drill.name} unit={drill.unit}
        venueId={drill.venueId} venueLabel={drill.venueLabel} unassignedOnly={!!drill.unassignedOnly}
        dateFrom={periodMode === 'today' ? today : dateFrom} dateTo={periodMode === 'today' ? today : dateTo}
        onBack={function () { setDrill(null) }}
      />
    )
  }

  return (
    <div className="@container space-y-3">
      <div className={CARD + ' px-4 py-3 space-y-3'}>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onBack}
            className="h-9 w-9 shrink-0 inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white text-slate-600 hover:bg-slate-50">
            <Icon name="arrowLeft" size={16} />
          </button>
          <h2 className="text-[15px] font-bold text-slate-900">Stock summary</h2>
          <div className="basis-full @lg:basis-auto @lg:ml-auto inline-flex rounded-xl border border-slate-300 bg-slate-50 p-0.5">
            <button type="button" onClick={function () { setPeriodMode('period') }}
              className={'px-3 h-8 rounded-[10px] text-[12.5px] font-bold transition-colors ' +
                (periodMode === 'period' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
              Period
            </button>
            <button type="button" onClick={function () { setPeriodMode('today') }}
              className={'px-3 h-8 rounded-[10px] text-[12.5px] font-bold transition-colors ' +
                (periodMode === 'today' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
              As of today
            </button>
          </div>
        </div>

        {periodMode === 'period' && (
          <div className="flex flex-wrap items-center gap-2">
            {[['month', 'This month'], ['lastMonth', 'Last month'], ['ytd', 'Year to date']].map(function (p) {
              return (
                <button key={p[0]} type="button" onClick={function () { applyPreset(p[0]) }}
                  className={'h-9 px-3 rounded-xl text-[12.5px] font-bold border ' + (datePreset === p[0] ? ON : OFF)}>
                  {p[1]}
                </button>
              )
            })}
            <input type="date" value={dateFrom} max={dateTo || undefined}
              onChange={function (e) { setDatePreset('custom'); setDateFrom(e.target.value) }}
              className="h-9 px-2.5 border border-slate-300 rounded-xl bg-white text-slate-800 text-[12.5px] focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
            <span className="text-slate-400 text-[12.5px]">–</span>
            <input type="date" value={dateTo} min={dateFrom || undefined}
              onChange={function (e) { setDatePreset('custom'); setDateTo(e.target.value) }}
              className="h-9 px-2.5 border border-slate-300 rounded-xl bg-white text-slate-800 text-[12.5px] focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[220px] flex-1 relative">
            <Icon name="search" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input type="text" value={searchInput} onChange={function (e) { setSearchInput(e.target.value) }}
              placeholder="Search by item name"
              className="w-full h-9 pl-8 pr-3 border border-slate-300 rounded-xl bg-white text-slate-800 text-[12.5px] focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
          </div>
          <button type="button" onClick={function () { setHideZero(!hideZero) }} aria-pressed={hideZero}
            className={'h-9 px-3 rounded-xl text-[12.5px] font-bold border whitespace-nowrap ' + (hideZero ? ON : OFF)}>
            Hide no-movement items
          </button>
          <button type="button" onClick={function () { setFiltersOpen(!filtersOpen) }} aria-pressed={filtersOpen}
            className={'h-9 px-3 rounded-xl text-[12.5px] font-bold border whitespace-nowrap inline-flex items-center gap-1.5 ' + (filtersOpen || activeFilterCount > 0 ? ON : OFF)}>
            <Icon name="filter" size={13} />
            Filters{activeFilterCount > 0 ? ' (' + activeFilterCount + ')' : ''}
          </button>
        </div>

        {filtersOpen && (
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
            <div className="min-w-[200px] flex-1">
              <MultiSearchDropdown items={venueOptions} values={venueFilters} onChange={setVenueFilters} placeholder="All venues" />
            </div>
            <div className="min-w-[200px] flex-1">
              <MultiSearchDropdown items={subDeptOptions} values={subDeptFilters} onChange={setSubDeptFilters} placeholder="All departments" />
            </div>
            <div className="min-w-[200px] flex-1">
              <MultiSearchDropdown items={catOptions} values={catFilters} onChange={setCatFilters} placeholder="All categories" />
            </div>
            <div className="min-w-[200px] flex-1">
              <MultiSearchDropdown items={subCatOptions} values={subCatFilters} onChange={setSubCatFilters} placeholder="All sub-categories" />
            </div>
          </div>
        )}
      </div>

      {!includesToday && (
        <div className="text-[11.5px] text-slate-500 px-1">
          Live and Unreconciled only show for a range that reaches today — this one ends {formatDate(dateTo)}.
        </div>
      )}

      {loading ? (
        <div className="text-center py-12 text-sm text-slate-400">Loading…</div>
      ) : displayRows.length === 0 ? (
        <div className={CARD + ' py-12 text-center text-sm text-slate-400'}>No stock movement for this range.</div>
      ) : (
        <>
          <div className={'hidden @lg:grid ' + GRID_COLS + ' gap-x-2 px-4'}>
            <span className={COL_HEAD + ' text-left'}>Item</span>
            <span className={COL_HEAD + ' text-left'}>Unit</span>
            <span className={COL_HEAD + ' text-left'}>Dept</span>
            <span className={COL_HEAD}>Opening</span>
            <span className={COL_HEAD}>In</span>
            <span className={COL_HEAD}>Out</span>
            <span className={COL_HEAD}>Trf in</span>
            <span className={COL_HEAD}>Trf out</span>
            <span className={COL_HEAD}>Closing</span>
            <span className={COL_HEAD}>Value ₹</span>
            <span className={COL_HEAD}>Live</span>
            <span className={COL_HEAD}>Unreconciled</span>
          </div>
          <div className={CARD + ' overflow-hidden'}>
            <div className="divide-y divide-slate-100">
              {displayRows.map(function (a) {
                var isOpen = !!expanded[a.key]
                var multiVenue = a.venues.length > 1 && venueFilters.length !== 1
                return (
                  <div key={a.key}>
                    <div className={'px-4 py-2.5 @lg:grid ' + GRID_COLS + ' @lg:items-center @lg:gap-x-2'}>
                      <div className="flex items-center gap-1.5 min-w-0">
                        {multiVenue && (
                          <button type="button" onClick={function () { toggleExpand(a.key) }}
                            className="shrink-0 text-slate-400 hover:text-slate-700">
                            <Icon name={isOpen ? 'chevronUp' : 'chevronDown'} size={14} />
                          </button>
                        )}
                        <span className="shrink-0 w-9 h-9 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden inline-flex items-center justify-center">
                          {a.image
                            ? <HoverZoomThumb url={a.image} alt={a.name} className="w-full h-full object-cover cursor-zoom-in" />
                            : <Icon name="box" size={15} className="text-slate-400" />}
                        </span>
                        <button type="button" onClick={function () {
                          setDrill({ source: a.source, id: a.id, name: a.name, unit: a.unit, venueId: null, venueLabel: 'All venues' })
                        }} className="min-w-0 text-left text-[13px] font-semibold text-slate-900 hover:text-indigo-700 truncate">
                          {a.name}
                        </button>
                      </div>
                      <span className="hidden @lg:block text-[11.5px] text-slate-500">{a.unit || '—'}</span>
                      <span className="hidden @lg:block text-[11.5px] text-slate-500 truncate">{a.dept || '—'}</span>
                      <span className="hidden @lg:block text-right">{qtyCell(a.opening, 'text-slate-700')}</span>
                      <span className="hidden @lg:block text-right">{qtyCell(a.purchase_in, 'text-emerald-700')}</span>
                      <span className="hidden @lg:block text-right">{qtyCell(-a.req_out, 'text-rose-700')}</span>
                      <span className="hidden @lg:block text-right">{qtyCell(a.transfer_in, 'text-indigo-700')}</span>
                      <span className="hidden @lg:block text-right">{qtyCell(-a.transfer_out, 'text-indigo-700')}</span>
                      <span className="hidden @lg:block text-right font-bold">{qtyCell(a.closing, 'text-slate-900')}</span>
                      <span className="hidden @lg:block text-right text-[12px] text-slate-600" data-notranslate>₹ {formatPaise(a.closing * (a.rate_paise || 0))}</span>
                      <span className="hidden @lg:block text-right">{includesToday ? qtyCell(a.live_qty, 'text-slate-700') : <span className="text-slate-300">—</span>}</span>
                      <span className="hidden @lg:block text-right">
                        {includesToday && a.unreconciled
                          ? <span className="text-[12.5px] font-bold text-amber-700 bg-amber-50 rounded-md px-1.5 py-0.5" data-notranslate>{fmtQty(a.unreconciled)}</span>
                          : <span className="text-slate-300">—</span>}
                      </span>
                      {/* Phone: the same figures, stacked, since 11 columns do not fit. */}
                      <div className="@lg:hidden mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-slate-600">
                        <span>Dept <b className="text-slate-900">{a.dept || '—'}</b></span>
                        <span>Opening <b className="text-slate-900" data-notranslate>{fmtQty(a.opening)}</b></span>
                        <span>In <b className="text-emerald-700" data-notranslate>{fmtQty(a.purchase_in)}</b></span>
                        <span>Out <b className="text-rose-700" data-notranslate>{fmtQty(a.req_out)}</b></span>
                        <span>Transfers <b className="text-indigo-700" data-notranslate>{fmtQty(a.transfer_in)} / {fmtQty(a.transfer_out)}</b></span>
                        <span>Closing <b className="text-slate-900" data-notranslate>{fmtQty(a.closing)}</b></span>
                        {includesToday && <span>Live <b className="text-slate-900" data-notranslate>{fmtQty(a.live_qty)}</b></span>}
                        {includesToday && !!a.unreconciled && <span className="text-amber-700 font-bold">Unreconciled {fmtQty(a.unreconciled)}</span>}
                      </div>
                    </div>
                    {isOpen && a.venues.map(function (v, vi) {
                      var label = v.venue_id == null ? 'Unassigned' : (venueNameById[v.venue_id] || ('Venue #' + v.venue_id))
                      return (
                        <div key={vi} className="pl-9 pr-4 py-1.5 bg-slate-50/60 border-t border-slate-100 flex items-center justify-between text-[11.5px]">
                          <button type="button" onClick={function () {
                            setDrill({ source: a.source, id: a.id, name: a.name, unit: a.unit, venueId: v.venue_id, venueLabel: label, unassignedOnly: v.venue_id == null })
                          }} className="text-slate-600 hover:text-indigo-700 font-semibold">{label}</button>
                          <span className="text-slate-500" data-notranslate>
                            Closing {fmtQty(v.closing)}{includesToday ? ' · Live ' + fmtQty(v.live_qty) : ''}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </div>
          </div>

          <div className={CARD + ' px-4 py-2.5 flex items-center justify-between flex-wrap gap-2'}>
            <span className="text-[12px] text-slate-500">
              Showing {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, totalCount)} of {totalCount}
            </span>
            <div className="flex items-center gap-2">
              <button type="button" disabled={page <= 0} onClick={function () { setPage(page - 1) }}
                className="h-8 px-3 rounded-lg text-[12.5px] font-bold border border-slate-300 bg-white text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50">
                Prev
              </button>
              <span className="text-[12px] text-slate-500">Page {page + 1} of {totalPages}</span>
              <button type="button" disabled={page >= totalPages - 1} onClick={function () { setPage(page + 1) }}
                className="h-8 px-3 rounded-lg text-[12.5px] font-bold border border-slate-300 bg-white text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50">
                Next
              </button>
            </div>
          </div>

          <div className={CARD + ' px-4 py-3 flex items-center justify-between'}>
            <span className="text-[12.5px] font-bold text-slate-600">Grand total</span>
            <span className="text-[15px] font-extrabold text-slate-900 tabular-nums" data-notranslate>₹ {formatPaise(grandTotalPaise)}</span>
          </div>

          <div className="text-[11px] text-slate-400 px-1 leading-relaxed">
            Unreconciled is the live stock minus what this ledger can account for. It only tracks Purchase receive, Store Requisition
            and Store Transfer so far — manual edits, merges, issue-from-stock and FnB event close aren't posted here yet, and show up
            as Unreconciled until they are.
            {anyOther && ' Some items also carry an opening-balance adjustment inside this range.'}
          </div>
        </>
      )}
    </div>
  )
}

export default InventoryStockSummary
