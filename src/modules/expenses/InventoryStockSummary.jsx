import { useState, useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { supabase, fetchAll } from '../../lib/supabase'
import { formatDate, formatPaise } from '../../lib/format'
import { useReferenceData } from '../../lib/referenceData.jsx'
import MultiSearchDropdown from '../../components/ui/MultiSearchDropdown'
import Icon from '../../components/ui/Icon'
import { CARD } from '../../lib/ui'
import InventoryStockMovements from './InventoryStockMovements'
import { itemIcon } from '../../lib/itemThumb'
import { scrollToTopOf } from '../../lib/scrollToTop'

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

// 11 tracks -- name, unit, dept, 7 figure columns (Opening/In/Out/
// Transfers in/Transfers out/Closing/Value) and the venue split.
// Shared by
// the header row and every item row so a column and the figures under it
// can't drift.
var GRID_COLS = '@lg:grid-cols-[minmax(0,1fr)_4.5rem_8rem_5rem_4.5rem_4.5rem_4.75rem_4.75rem_5.5rem_7rem_12rem]'
var PAGE_SIZE = 25

// ---- Speed: one heavy RPC, so ask once and remember ----
// rpc_stock_summary scans every stock movement on each call, which is what
// the wait on opening this page is. Answers are kept per exact set of
// arguments: going back to a page or a filter already seen shows at once,
// and the Inventory Ledger asks for the opening view in advance
// (prefetchStockSummary) so it is usually there before the click lands.
var SUMMARY_FRESH_MS = 60 * 1000
var summaryCache = new Map() // key -> { at, data, promise }

function summaryArgs(o) {
  var venueIds = o.venueFilters.filter(function (v) { return v !== 'unassigned' }).map(Number)
  return {
    p_from: o.from, p_to: o.to,
    p_venue_filter_active: o.venueFilters.length > 0,
    p_venue_ids: venueIds,
    p_include_unassigned: o.venueFilters.length === 0 || o.venueFilters.indexOf('unassigned') !== -1,
    p_dept_names: o.subDeptFilters.length > 0 ? o.subDeptFilters : null,
    p_cat_names: o.catFilters.length > 0 ? o.catFilters : null,
    p_hide_zero: o.hideZero,
    p_limit: PAGE_SIZE,
    p_offset: o.page * PAGE_SIZE,
    p_subcat_names: o.subCatFilters.length > 0 ? o.subCatFilters : null,
    p_search: o.searchText || null,
  }
}

// Same arguments, same answer: a call already on its way is shared, not repeated.
function fetchSummary(args) {
  var key = JSON.stringify(args)
  var hit = summaryCache.get(key)
  if (hit && hit.promise) return hit.promise
  var promise = supabase.rpc('rpc_stock_summary', args).then(function (res) {
    if (res.error) { summaryCache.delete(key); throw res.error }
    summaryCache.set(key, { at: Date.now(), data: res.data || [] })
    return res.data || []
  }, function (e) { summaryCache.delete(key); throw e })
  summaryCache.set(key, Object.assign({}, hit, { promise: promise }))
  return promise
}

function cachedSummary(args) {
  var hit = summaryCache.get(JSON.stringify(args))
  return hit && hit.data ? hit : null
}

// The master lists behind the filter dropdowns barely change; load them once.
var filterOptionsPromise = null
function loadFilterMasters() {
  if (!filterOptionsPromise) {
    filterOptionsPromise = Promise.all([
      fetchAll(supabase.from('sub_departments').select('id, name, code')),
      fetchAll(supabase.from('categories').select('id, name, sub_department_id')),
      fetchAll(supabase.from('sub_categories').select('name, category_id')),
    ]).catch(function (e) { filterOptionsPromise = null; throw e })
  }
  return filterOptionsPromise
}

// The page as it first opens: this month, every venue, no filters, page 1.
export function prefetchStockSummary() {
  var r = presetRange('month')
  var args = summaryArgs({ from: r.from, to: r.to, venueFilters: [], subDeptFilters: [], catFilters: [], subCatFilters: [], hideZero: true, page: 0, searchText: '' })
  var hit = cachedSummary(args)
  if (!(hit && Date.now() - hit.at < SUMMARY_FRESH_MS)) fetchSummary(args).catch(function () {})
  loadFilterMasters().catch(function () {})
}
// Venue chip colours, in the venues' own order. Unassigned is always
// grey so it never reads as a venue.
var SLICE_COLORS = ['#6366F1', '#0EA5E9', '#10B981', '#F59E0B', '#EC4899', '#8B5CF6', '#14B8A6', '#F97316']
var UNASSIGNED_COLOR = '#CBD5E1'

// Alignment is left out on purpose: text-left and text-right on one element
// do not override each other by order, so each heading names its own.
var COL_HEAD = 'text-[10px] font-bold uppercase tracking-[0.08em] text-slate-500 whitespace-nowrap'
var COL_HEAD_L = COL_HEAD + ' text-left'
var COL_HEAD_R = COL_HEAD + ' text-right'

function InventoryStockSummary({ profile, onBack, onOpenExpense }) {
  var refData = useReferenceData()
  var venues = (refData && refData.venues) || []
  var venueNameById = useMemo(function () {
    var m = {}
    venues.forEach(function (v) { m[v.id] = (v.code ? v.code + ' — ' : '') + v.name })
    return m
  }, [venues])
  var venueById = useMemo(function () {
    var m = {}
    venues.forEach(function (v) { m[v.id] = v })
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
  var [drill, setDrill] = useState(null) // { source, id, name, unit, venueId, venueLabel }

  var [subDeptOptions, setSubDeptOptions] = useState([])
  // Raw master rows for the cascade: Department -> Category -> Sub-category.
  var [deptRows, setDeptRows] = useState([]) // { id, label }
  var [catRows, setCatRows] = useState([]) // { id, name, sub_department_id }
  var [subCatRows, setSubCatRows] = useState([]) // { name, category_id }
  var [rows, setRows] = useState([]) // one already-aggregated row per item, this page only
  var [totalCount, setTotalCount] = useState(0)
  var [grandTotalPaise, setGrandTotalPaise] = useState(0)
  var [loading, setLoading] = useState(true)
  var [loadedOnce, setLoadedOnce] = useState(false)
  // Photos for the items on this page, by "source:id". The summary RPC does
  // not carry image_path, so they are read from the two item tables (the
  // same 'images' bucket Inventory and the Inventory Ledger use) once a page
  // of rows is in. An item with no photo gets the ledger's glyph tile.
  // Prev/Next replace every row under the reader, so the page goes back to
  // the top of the summary instead of staying at the foot of the old list.
  var topRef = useRef(null)
  function goPage(n) { setPage(n); scrollToTopOf(topRef.current) }
  // Hovering a thumbnail shows the photo large beside it. Drawn into <body>
  // at a fixed spot: inside the table it would be cut off by the card's
  // overflow-hidden at the edges.
  var [peek, setPeek] = useState(null) // { url, name, top, left }
  function showPeek(e, url, name) {
    var r = e.currentTarget.getBoundingClientRect()
    // As big as the screen allows, up to 420px, never off its edges.
    var pad = 16
    var size = Math.max(200, Math.min(420, window.innerHeight - 2 * pad - 32, window.innerWidth - 2 * pad))
    var left = r.right + pad
    if (left + size > window.innerWidth - pad) left = Math.max(pad, r.left - pad - size)
    var top = Math.min(Math.max(pad, r.top + r.height / 2 - size / 2), window.innerHeight - size - pad - 32)
    setPeek({ url: url, name: name, top: top, left: left, size: size })
  }
  // A scroll moves the thumbnail out from under a preview pinned in place.
  useEffect(function () {
    if (!peek) return
    function hide() { setPeek(null) }
    window.addEventListener('scroll', hide, true)
    return function () { window.removeEventListener('scroll', hide, true) }
  }, [peek])

  // Filter dropdown option lists -- every department/category that could
  // appear, independent of what's in view on the current page. Labels
  // match the RPC's own formatting exactly so a selected filter matches.
  useEffect(function () {
    async function loadFilterOptions() {
      var results = await loadFilterMasters()
      var depts = (results[0] || []).map(function (sd) { return { id: sd.id, label: (sd.code ? sd.code + ' — ' : '') + sd.name } })
      var dSeen = { Unassigned: true }
      depts.forEach(function (d) { dSeen[d.label] = true })
      setSubDeptOptions(Object.keys(dSeen).sort().map(function (d) { return { value: d, label: d } }))
      setDeptRows(depts)
      setCatRows((results[1] || []).filter(function (c) { return c.name }))
      setSubCatRows((results[2] || []).filter(function (sc) { return sc.name }))
    }
    loadFilterOptions().catch(function (e) { console.error('STOCK_SUMMARY_FILTER_OPTIONS_FAIL', e) })
  }, [])

  // Wait for typing to pause before the search costs a server round trip.
  useEffect(function () {
    var t = setTimeout(function () { setSearchText(searchInput.trim()) }, 300)
    return function () { clearTimeout(t) }
  }, [searchInput])

  // Cascade: a department narrows the categories, a category narrows the
  // sub-categories. Nothing picked upstream means everything is offered.
  function nameOptions(names) {
    var seen = { Uncategorized: true }
    names.forEach(function (n) { seen[n] = true })
    return Object.keys(seen).sort().map(function (n) { return { value: n, label: n } })
  }
  var visibleCats = useMemo(function () {
    if (subDeptFilters.length === 0) return catRows
    var ids = {}
    deptRows.forEach(function (d) { if (subDeptFilters.indexOf(d.label) !== -1) ids[d.id] = true })
    var wantNone = subDeptFilters.indexOf('Unassigned') !== -1
    return catRows.filter(function (c) { return c.sub_department_id == null ? wantNone : !!ids[c.sub_department_id] })
  }, [catRows, deptRows, subDeptFilters])
  var catOptions = useMemo(function () {
    return nameOptions(visibleCats.map(function (c) { return c.name }))
  }, [visibleCats])
  var subCatOptions = useMemo(function () {
    var parents = catFilters.length === 0 ? visibleCats : visibleCats.filter(function (c) { return catFilters.indexOf(c.name) !== -1 })
    var ids = {}
    parents.forEach(function (c) { ids[c.id] = true })
    return nameOptions(subCatRows.filter(function (sc) { return !!ids[sc.category_id] }).map(function (sc) { return sc.name }))
  }, [subCatRows, visibleCats, catFilters])

  // A pick that its parent no longer offers is dropped, so a stale category
  // can't keep filtering after its department was taken off.
  useEffect(function () {
    if (catRows.length === 0) return
    var ok = {}
    catOptions.forEach(function (o) { ok[o.value] = true })
    var kept = catFilters.filter(function (v) { return ok[v] })
    if (kept.length !== catFilters.length) setCatFilters(kept)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catOptions])
  // No category, no sub-category: clearing the categories clears these too.
  useEffect(function () {
    if (catFilters.length === 0 && subCatFilters.length > 0) setSubCatFilters([])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catFilters])
  useEffect(function () {
    if (subCatRows.length === 0) return
    var ok = {}
    subCatOptions.forEach(function (o) { ok[o.value] = true })
    var kept = subCatFilters.filter(function (v) { return ok[v] })
    if (kept.length !== subCatFilters.length) setSubCatFilters(kept)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subCatOptions])

  function applyPreset(p) {
    setDatePreset(p)
    if (p === 'custom') return
    var r = presetRange(p)
    setDateFrom(r.from)
    setDateTo(r.to)
  }

  var loadSeq = useRef(0)

  function applyRows(data, pageArg) {
    setRows(data)
    if (data.length > 0) {
      setTotalCount(Number(data[0].total_count || 0))
      setGrandTotalPaise(Number(data[0].grand_total_paise || 0))
    } else if (pageArg === 0) {
      setTotalCount(0)
      setGrandTotalPaise(0)
    }
  }

  async function loadRows(pageArg) {
    // Only the newest request may write: a slow answer to an older filter
    // must not land on top of the one the user is now looking at.
    var seq = ++loadSeq.current
    var args = summaryArgs({
      from: periodMode === 'today' ? today : dateFrom,
      to: periodMode === 'today' ? today : dateTo,
      venueFilters: venueFilters, subDeptFilters: subDeptFilters, catFilters: catFilters, subCatFilters: subCatFilters,
      hideZero: hideZero, page: pageArg, searchText: searchText,
    })
    var hit = cachedSummary(args)
    if (hit) {
      // Seen before: show it now. Ask again only if it has gone stale.
      applyRows(hit.data, pageArg)
      setLoading(false)
      setLoadedOnce(true)
      if (Date.now() - hit.at < SUMMARY_FRESH_MS) return
    } else {
      setLoading(true)
    }
    try {
      var data = await fetchSummary(args)
      if (seq !== loadSeq.current) return
      applyRows(data, pageArg)
    } catch (e) {
      if (seq !== loadSeq.current) return
      console.error('STOCK_SUMMARY_LOAD_FAIL', e)
      if (!hit) {
        setRows([])
        if (pageArg === 0) { setTotalCount(0); setGrandTotalPaise(0) }
      }
    }
    setLoading(false)
    setLoadedOnce(true)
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
  // a stable key and the unreconciled figure for display.
  var displayRows = useMemo(function () {
    return rows.map(function (r) {
      return {
        key: r.item_source + ':' + r.item_id,
        source: r.item_source, id: r.item_id, name: r.item_name, unit: r.unit, dept: r.dept, cat: r.cat,
        image: r.image_path ? (supabase.storage.from('images').getPublicUrl(r.image_path).data?.publicUrl || '') : '',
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

  // Where an item's closing stock sits, one entry per venue holding any.
  function venueParts(a) {
    var ci = 0
    return a.venues.map(function (v) {
      var isUn = v.venue_id == null
      var vv = isUn ? null : venueById[v.venue_id]
      return {
        v: v, isUn: isUn,
        code: isUn ? '' : ((vv && vv.code) || '#' + v.venue_id),
        label: isUn ? 'Unassigned' : (venueNameById[v.venue_id] || ('Venue #' + v.venue_id)),
        qty: Number(v.closing || 0),
        color: isUn ? UNASSIGNED_COLOR : SLICE_COLORS[(ci++) % SLICE_COLORS.length],
      }
    }).filter(function (p) { return p.qty !== 0 })
  }

  // One chip per venue: its code on a coloured tile, then the quantity.
  // A chip opens that venue's movements for the item.
  function venueChips(a, parts) {
    if (parts.length === 0) return <span className="text-slate-300">—</span>
    return (
      <span className="flex flex-wrap gap-1">
        {parts.map(function (pt, i) {
          return (
            <button key={i} type="button" title={pt.label + ': ' + fmtQty(pt.qty) + (a.unit ? ' ' + a.unit : '') + ' — see entries'}
              onClick={function () {
                setDrill({ source: a.source, id: a.id, name: a.name, unit: a.unit, venueId: pt.v.venue_id, venueLabel: pt.label, unassignedOnly: pt.isUn })
              }}
              className="inline-flex items-center h-6 rounded-md border border-slate-200 bg-white overflow-hidden text-[11.5px] font-bold hover:border-indigo-300 hover:ring-2 hover:ring-indigo-500/15 transition-shadow">
              <span className={'h-full px-1.5 inline-flex items-center ' + (pt.isUn ? 'text-slate-600' : 'text-white')} style={{ background: pt.color }}>
                {pt.isUn ? <Icon name="box" size={11} /> : pt.code}
              </span>
              <span className="px-1.5 tabular-nums text-slate-800" data-notranslate>{fmtQty(pt.qty)}</span>
            </button>
          )
        })}
      </span>
    )
  }

  if (drill) {
    return (
      <InventoryStockMovements
        source={drill.source} itemId={drill.id} name={drill.name} unit={drill.unit}
        venueId={drill.venueId} venueLabel={drill.venueLabel} unassignedOnly={!!drill.unassignedOnly}
        dateFrom={periodMode === 'today' ? today : dateFrom} dateTo={periodMode === 'today' ? today : dateTo}
        onBack={function () { setDrill(null) }}
        onOpenExpense={onOpenExpense}
        profile={profile}
      />
    )
  }

  // Figures for the stat cards. The RPC hands back one page of items plus a
  // value total for every item, so the quantity cards can only add up what
  // is on screen -- the note under them says so whenever there is more than
  // one page. Inventory Value is the all-items figure.
  var sums = displayRows.reduce(function (t, a) {
    t.opening += a.opening; t.stockIn += a.purchase_in; t.stockOut += a.req_out
    t.trfIn += a.transfer_in; t.trfOut += a.transfer_out; t.closing += a.closing
    t.unrec += a.unreconciled
    // The same quantities in money: each item's qty times its own rate.
    var r = a.rate_paise || 0
    t.v.opening += a.opening * r; t.v.stockIn += a.purchase_in * r; t.v.stockOut += a.req_out * r
    t.v.trfIn += a.transfer_in * r; t.v.trfOut += a.transfer_out * r; t.v.closing += a.closing * r
    return t
  }, { opening: 0, stockIn: 0, stockOut: 0, trfIn: 0, trfOut: 0, closing: 0, unrec: 0,
    v: { opening: 0, stockIn: 0, stockOut: 0, trfIn: 0, trfOut: 0, closing: 0 } })
  function statMoney(p) { return p ? '₹' + Math.round(p / 100).toLocaleString('en-IN') : '₹0' }
  var stats = [
    { label: 'Opening Stock', value: statMoney(sums.v.opening), full: 'Qty ' + fmtQty(sums.opening), icon: 'box', tile: 'bg-indigo-50 text-indigo-600', tone: 'text-slate-900' },
    { label: 'Stock In', value: statMoney(sums.v.stockIn), full: 'Qty ' + fmtQty(sums.stockIn), icon: 'download', tile: 'bg-emerald-50 text-emerald-600', tone: sums.stockIn ? 'text-emerald-700' : 'text-slate-900' },
    { label: 'Stock Out', value: statMoney(sums.v.stockOut), full: 'Qty ' + fmtQty(sums.stockOut), icon: 'send', tile: 'bg-rose-50 text-rose-600', tone: sums.stockOut ? 'text-rose-700' : 'text-slate-900' },
    { label: 'Transfer In', value: statMoney(sums.v.trfIn), full: 'Qty ' + fmtQty(sums.trfIn), icon: 'transfer', tile: 'bg-indigo-50 text-indigo-600', tone: 'text-slate-900' },
    { label: 'Transfer Out', value: statMoney(sums.v.trfOut), full: 'Qty ' + fmtQty(sums.trfOut), icon: 'transfer', tile: 'bg-indigo-50 text-indigo-600', tone: 'text-slate-900' },
    { label: 'Closing Stock', value: statMoney(sums.v.closing), full: 'Qty ' + fmtQty(sums.closing), icon: 'box', tile: 'bg-amber-50 text-amber-600', tone: 'text-slate-900' },
  ]
  var PILL = 'h-9 px-3.5 rounded-lg text-[12.5px] font-bold border whitespace-nowrap transition-colors '
  var PILL_ON = 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
  var PILL_OFF = 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
  var DATE_IN = 'h-full bg-transparent text-slate-800 text-[12.5px] font-semibold focus:outline-none'
  // A figure cell: right-aligned, stretched to the row's height so a tinted
  // column (Closing) runs unbroken from one row to the next.
  var customOn = periodMode === 'period' && datePreset === 'custom'
  // Only the very first load shows placeholders. A reload (a venue ticked,
  // a pill pressed) keeps whatever is on screen -- the rows, or the "nothing
  // here" card -- dimmed, until the new result lands. Swapping it for five
  // placeholder rows changed the page's height for a moment, so the page
  // scrollbar came and went and everything jumped sideways on each tick.
  // The results area also holds a minimum height (below), so a short result
  // cannot make the scrollbar flip either.
  var firstLoad = loading && !loadedOnce
  var reloading = loading && loadedOnce
  var CELL = 'hidden @lg:flex items-center justify-end px-2 tabular-nums text-[13.5px]'

  return (
    <div ref={topRef} className="@container space-y-3 scroll-mt-20">
      {peek && createPortal(
        <div aria-hidden="true" className="fixed z-[10000] pointer-events-none rounded-2xl bg-white border border-slate-200 p-2 shadow-[0_24px_60px_-12px_rgba(15,23,42,0.4)]"
          style={{ top: peek.top, left: peek.left, width: peek.size }}>
          <img src={peek.url} alt="" className="w-full object-contain rounded-xl bg-slate-50" style={{ height: peek.size - 16 }} />
          <p className="px-1.5 pt-2 pb-0.5 text-[13px] font-semibold text-slate-700 truncate">{peek.name}</p>
        </div>,
        document.body
      )}
      <div className={CARD + ' px-4 py-3.5 space-y-3'}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
          <div className="flex items-center gap-3 min-w-0 mr-auto">
            <button type="button" onClick={onBack} aria-label="Back"
              className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 hover:bg-slate-50">
              <Icon name="arrowLeft" size={16} />
            </button>
            <div className="min-w-0">
              <h2 className="font-display text-[19px] @lg:text-[21px] font-extrabold text-slate-900 leading-tight tracking-[-0.01em]">Stock Summary</h2>
              <p className="text-[12.5px] font-semibold text-slate-500">
                {venueFilters.length === 0 ? 'Inventory overview across all venues' : 'Inventory overview for ' + venueFilters.length + ' venue' + (venueFilters.length === 1 ? '' : 's')}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {[['month', 'This Month'], ['lastMonth', 'Last Month'], ['ytd', 'Year to Date']].map(function (p) {
              var on = periodMode === 'period' && datePreset === p[0]
              return (
                <button key={p[0]} type="button" aria-pressed={on} onClick={function () { setPeriodMode('period'); applyPreset(p[0]) }}
                  className={PILL + (on ? PILL_ON : PILL_OFF)}>
                  {p[1]}
                </button>
              )
            })}
            <button type="button" aria-pressed={periodMode === 'today'} onClick={function () { setPeriodMode('today') }}
              className={PILL + (periodMode === 'today' ? PILL_ON : PILL_OFF)}>
              Today
            </button>
            <button type="button" aria-pressed={customOn} onClick={function () { setPeriodMode('period'); applyPreset('custom') }}
              className={PILL + (customOn ? PILL_ON : PILL_OFF)}>
              Custom
            </button>
          </div>
        </div>

        {/* Custom's date boxes get a line of their own under the header: in
            the header row they pushed the pills and the venue box sideways
            every time Custom was picked. A preset's range is fixed, so there
            is nothing to edit until Custom is on. */}
        {customOn && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="text-[12px] font-semibold text-slate-500">Custom range</span>
            <div className="h-9 inline-flex items-center gap-2 pl-3 pr-2 rounded-lg border border-slate-200 bg-white focus-within:border-indigo-400 focus-within:ring-2 focus-within:ring-indigo-500/15">
              <Icon name="calendar" size={14} className="shrink-0 text-slate-500" />
              <input type="date" aria-label="From date" value={dateFrom} max={dateTo || undefined}
                onChange={function (e) { setDatePreset('custom'); setDateFrom(e.target.value) }} className={DATE_IN} />
              <span className="text-slate-400 text-[12.5px]">–</span>
              <input type="date" aria-label="To date" value={dateTo} min={dateFrom || undefined}
                onChange={function (e) { setDatePreset('custom'); setDateTo(e.target.value) }} className={DATE_IN} />
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 @lg:grid-cols-3 @6xl:grid-cols-6 gap-2">
          {stats.map(function (s) {
            return (
              <div key={s.label} className="min-w-0 flex items-center gap-2.5 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                <span aria-hidden="true" className={'shrink-0 w-9 h-9 rounded-lg inline-flex items-center justify-center ' + s.tile}>
                  <Icon name={s.icon} size={17} />
                </span>
                <div className="min-w-0">
                  <p className="text-[12px] font-bold text-slate-600 truncate">{s.label}</p>
                  {/* Never cut a figure short: a long one steps down in size
                      and may wrap rather than end in an ellipsis. */}
                  <p className={(s.value.length > 11 ? 'text-[13.5px]' : s.value.length > 8 ? 'text-[15.5px]' : 'text-[18px]') + ' font-extrabold leading-tight tabular-nums break-all ' + s.tone}
                    data-notranslate title={s.full || s.value}>{firstLoad ? '…' : s.value}</p>
                </div>
              </div>
            )
          })}
        </div>
        {/* Search leads the line the toggle and Filters sit on. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="relative w-full @2xl:w-auto @2xl:flex-1 @2xl:min-w-[280px]">
            <Icon name="search" size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input type="text" value={searchInput} onChange={function (e) { setSearchInput(e.target.value) }}
              placeholder="Search item name or category" aria-label="Search item name or category"
              className="w-full h-11 pl-10 pr-10 rounded-xl border border-slate-200 bg-white text-slate-800 text-[14px] font-semibold placeholder:font-medium placeholder:text-slate-400 focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15" />
            {searchInput && (
              <button type="button" onClick={function () { setSearchInput('') }} aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100">
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
          <button type="button" role="switch" aria-checked={hideZero} onClick={function () { setHideZero(!hideZero) }}
            className="inline-flex items-center gap-2.5 text-[13px] font-semibold text-slate-700">
            <span className={'relative w-9 h-5 rounded-full transition-colors ' + (hideZero ? 'bg-indigo-600' : 'bg-slate-300')}>
              <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ' + (hideZero ? 'translate-x-4' : '')} />
            </span>
            Hide No-Movement Items
          </button>
          <button type="button" onClick={function () { setFiltersOpen(!filtersOpen) }} aria-pressed={filtersOpen}
            className={'h-9 px-3.5 rounded-lg text-[12.5px] font-bold border whitespace-nowrap inline-flex items-center gap-1.5 transition-colors ' +
              (filtersOpen || activeFilterCount > 0 ? 'bg-indigo-50 border-indigo-300 text-indigo-700 hover:bg-indigo-100' : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50')}>
            <Icon name="filter" size={14} />
            Filters{activeFilterCount > 0 ? ' (' + activeFilterCount + ')' : ''}
          </button>
        </div>

        {filtersOpen && (
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
            <div className="flex items-center justify-between gap-3 mb-2.5">
              <p className="inline-flex items-center gap-1.5 text-[12.5px] font-extrabold text-slate-800">
                <Icon name="filter" size={13} className="text-indigo-600" />More filters
                {activeFilterCount > 0 && (
                  <span className="ml-0.5 px-1.5 py-0.5 rounded-full bg-indigo-600 text-white text-[10.5px] font-bold tabular-nums">{activeFilterCount}</span>
                )}
              </p>
              {activeFilterCount > 0 && (
                <button type="button" onClick={function () { setVenueFilters([]); setSubDeptFilters([]); setCatFilters([]); setSubCatFilters([]) }}
                  className="inline-flex items-center gap-1 h-7 px-2 rounded-md text-[12px] font-bold text-slate-500 hover:text-rose-600 hover:bg-white">
                  <Icon name="close" size={12} />Clear filters
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 @2xl:grid-cols-2 @6xl:grid-cols-4 gap-3">
              <div className="min-w-0">
                <label className="flex items-center gap-1.5 mb-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">
                  <Icon name="mapPin" size={12} />Venue
                  {venueFilters.length > 0 && <span className="normal-case tracking-normal font-semibold text-indigo-600">· {venueFilters.length} selected</span>}
                </label>
                <MultiSearchDropdown items={venueOptions} values={venueFilters} onChange={setVenueFilters} placeholder="All venues" scrollChips />
              </div>
              <div className="min-w-0">
                <label className="flex items-center gap-1.5 mb-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">
                  <Icon name="building" size={12} />Department
                  {subDeptFilters.length > 0 && <span className="normal-case tracking-normal font-semibold text-indigo-600">· {subDeptFilters.length} selected</span>}
                </label>
                <MultiSearchDropdown items={subDeptOptions} values={subDeptFilters} onChange={setSubDeptFilters} placeholder="All departments" scrollChips />
              </div>
              <div className="min-w-0">
                <label className="flex items-center gap-1.5 mb-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">
                  <Icon name="tag" size={12} />Category
                  {catFilters.length > 0 && <span className="normal-case tracking-normal font-semibold text-indigo-600">· {catFilters.length} selected</span>}
                </label>
                <MultiSearchDropdown items={catOptions} values={catFilters} onChange={setCatFilters} placeholder="All categories" scrollChips />
              </div>
              <div className="min-w-0">
                <label className="flex items-center gap-1.5 mb-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">
                  <Icon name="list" size={12} />Sub-category
                  {subCatFilters.length > 0 && <span className="normal-case tracking-normal font-semibold text-indigo-600">· {subCatFilters.length} selected</span>}
                </label>
                {/* Sub-category waits for a category: on its own it is a list of
                    hundreds of names with no way to tell whose they are. */}
                {catFilters.length === 0 ? (
                  <div aria-disabled="true" title="Pick a category first"
                    className="flex items-center gap-2 px-3 min-h-[40px] rounded-xl border border-dashed border-slate-300 bg-slate-100/70 text-[13px] text-slate-400 cursor-not-allowed select-none">
                    <Icon name="lock" size={13} className="shrink-0" />Pick a category first
                  </div>
                ) : (
                  <MultiSearchDropdown items={subCatOptions} values={subCatFilters} onChange={setSubCatFilters} placeholder="All sub-categories" scrollChips />
                )}
              </div>
            </div>
          </div>
        )}
      </div>


      <div className="min-h-[75vh] space-y-3">
      {firstLoad ? (
        <div className={CARD + ' overflow-hidden divide-y divide-slate-100'}>
          {[0, 1, 2, 3, 4].map(function (i) { return <div key={i} className="h-12 bg-white animate-pulse" /> })}
        </div>
      ) : displayRows.length === 0 ? (
        <div aria-busy={reloading} className={CARD + ' py-12 text-center text-sm text-slate-400 transition-opacity duration-150 ' + (reloading ? 'opacity-50' : '')}>No stock movement for this range.</div>
      ) : (
        <div aria-busy={reloading} className={'space-y-3 transition-opacity duration-150 ' + (reloading ? 'opacity-50 pointer-events-none' : '')}>
          <div className={CARD + ' overflow-hidden'}>
            {/* Two header rows on the same tracks as the item rows: the group
                names (Stock movement, Transfer) over their pair of columns,
                then the column names. */}
            <div className="hidden @lg:block bg-slate-50 border-b border-slate-200">
              <div className={'grid ' + GRID_COLS + ' items-stretch pl-4 pr-2'}>
                <span className="col-span-4" />
                <span className="col-span-2 px-2 pt-2"><span className={COL_HEAD + ' block text-center pb-1 border-b border-slate-300'}>Stock movement</span></span>
                <span className="col-span-2 px-2 pt-2"><span className={COL_HEAD + ' block text-center pb-1 border-b border-slate-300'}>Transfer</span></span>
                <span className="col-span-5" />
              </div>
              <div className={'grid ' + GRID_COLS + ' items-stretch pl-4 pr-2'}>
                <span className={COL_HEAD_L + ' py-2.5 pl-[2.875rem]'}>Item</span>
                <span className={COL_HEAD_L + ' py-2.5'}>Unit</span>
                <span className={COL_HEAD_L + ' py-2.5'}>Dept</span>
                <span className={COL_HEAD_R + ' py-2.5 px-2'}>Opening</span>
                <span className={COL_HEAD_R + ' py-2.5 px-2'}>In</span>
                <span className={COL_HEAD_R + ' py-2.5 px-2'}>Out</span>
                <span className={COL_HEAD_R + ' py-2.5 px-2'}>Trf in</span>
                <span className={COL_HEAD_R + ' py-2.5 px-2'}>Trf out</span>
                <span className={COL_HEAD_R + ' py-2.5 px-2'}>Closing</span>
                <span className={COL_HEAD_R + ' py-2.5 px-2'}>Value</span>
                <span className={COL_HEAD_L + ' py-2.5 pl-4 pr-2'}>Venues</span>
              </div>
            </div>
            <div className="divide-y divide-slate-100">
              {displayRows.map(function (a) {
                var vparts = venueParts(a)
                return (
                  <div key={a.key}>
                    <div className={'px-4 py-2.5 @lg:py-0 @lg:pr-2 @lg:grid ' + GRID_COLS + ' @lg:items-stretch @lg:min-h-[46px] @lg:hover:bg-slate-50/60 transition-colors'}>
                      <div className="flex items-center gap-1.5 min-w-0 @lg:py-2 @lg:pr-3">
                        {(function () {
                          var img = a.image
                          return (
                            <span className={'shrink-0 w-9 h-9 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden inline-flex items-center justify-center mr-1' + (img ? ' cursor-zoom-in hover:border-indigo-300 hover:ring-2 hover:ring-indigo-500/15 transition-shadow' : '')}
                              onMouseEnter={img ? function (e) { showPeek(e, img, a.name) } : undefined}
                              onMouseLeave={img ? function () { setPeek(null) } : undefined}>
                              {img
                                ? <img src={img} alt="" loading="lazy" className="w-full h-full object-cover" />
                                : <Icon name={itemIcon(a.name, a.cat)} size={16} className="text-slate-400" />}
                            </span>
                          )
                        })()}
                        <button type="button" onClick={function () {
                          setDrill({ source: a.source, id: a.id, name: a.name, unit: a.unit, venueId: null, venueLabel: 'All venues' })
                        }} className="min-w-0 text-left text-[13.5px] font-semibold text-slate-900 hover:text-indigo-700 leading-snug line-clamp-3" title={a.name}>
                          {a.name}
                        </button>
                      </div>
                      <span className="hidden @lg:flex items-center text-[12.5px] text-slate-600">{a.unit || '—'}</span>
                      <span className="hidden @lg:flex items-center min-w-0 text-[12.5px] text-slate-600"><span className="truncate" title={a.dept || ''}>{a.dept || '—'}</span></span>
                      <span className={CELL}>{qtyCell(a.opening, 'text-slate-800')}</span>
                      <span className={CELL}>{qtyCell(a.purchase_in, 'font-semibold text-emerald-700')}</span>
                      <span className={CELL}>{qtyCell(-a.req_out, 'font-semibold text-rose-700')}</span>
                      <span className={CELL}>{qtyCell(a.transfer_in, 'font-semibold text-slate-800')}</span>
                      <span className={CELL}>{qtyCell(-a.transfer_out, 'font-semibold text-slate-800')}</span>
                      <span className={CELL + ' font-extrabold text-[14px]'}>{qtyCell(a.closing, 'text-slate-900')}</span>
                      <span className={CELL + ' text-[12.5px] text-slate-700'} data-notranslate>{formatPaise(a.closing * (a.rate_paise || 0))}</span>
                      <span className="hidden @lg:flex items-center min-w-0 pl-4 pr-1 py-2">{venueChips(a, vparts)}</span>
                      {/* Phone: the same figures, stacked, since 11 columns do not fit. */}
                      <div className="@lg:hidden mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-slate-600">
                        <span>Dept <b className="text-slate-900">{a.dept || '—'}</b></span>
                        <span>Opening <b className="text-slate-900" data-notranslate>{fmtQty(a.opening)}</b></span>
                        <span>In <b className="text-emerald-700" data-notranslate>{fmtQty(a.purchase_in)}</b></span>
                        <span>Out <b className="text-rose-700" data-notranslate>{fmtQty(a.req_out)}</b></span>
                        <span>Transfers <b className="text-indigo-700" data-notranslate>{fmtQty(a.transfer_in)} / {fmtQty(a.transfer_out)}</b></span>
                        <span>Closing <b className="text-slate-900" data-notranslate>{fmtQty(a.closing)}</b></span>
                      </div>
                      {vparts.length > 0 && <div className="@lg:hidden mt-2">{venueChips(a, vparts)}</div>}
                    </div>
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
              <button type="button" disabled={page <= 0} onClick={function () { goPage(page - 1) }}
                className="h-8 px-3 rounded-lg text-[12.5px] font-bold border border-slate-300 bg-white text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50">
                Prev
              </button>
              <span className="text-[12px] text-slate-500">Page {page + 1} of {totalPages}</span>
              <button type="button" disabled={page >= totalPages - 1} onClick={function () { goPage(page + 1) }}
                className="h-8 px-3 rounded-lg text-[12.5px] font-bold border border-slate-300 bg-white text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50">
                Next
              </button>
            </div>
          </div>

          <div className={CARD + ' px-4 py-3 flex items-center justify-between'}>
            <span className="text-[12.5px] font-bold text-slate-600">Grand total</span>
            <span className="text-[15px] font-extrabold text-slate-900 tabular-nums" data-notranslate>{formatPaise(grandTotalPaise)}</span>
          </div>

          {anyOther && (
            <div className="text-[11px] text-slate-400 px-1 leading-relaxed">
              Some items also carry an opening-balance adjustment inside this range.
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  )
}

export default InventoryStockSummary
