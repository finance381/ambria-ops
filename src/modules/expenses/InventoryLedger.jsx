import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect, useMemo, useRef } from 'react'
import { supabase, fetchAll } from '../../lib/supabase'
import { formatDate, formatDateTime, formatPaise, matchesAmountQuery } from '../../lib/format'
import { useRealtime } from '../../lib/useRealtime'
import { scrollToTopOf } from '../../lib/scrollToTop'
import { registerPdfFont } from '../../lib/pdfFont'
import { openOrSharePdf } from '../../lib/pdfOutput'
import { useExpenseDetailModal } from '../../hooks/useExpenseDetailModal.jsx'
import MultiSearchDropdown from '../../components/ui/MultiSearchDropdown'
import { hasPerm } from '../../lib/permissions'
import SearchField from '../../components/ui/SearchField'
import Icon from '../../components/ui/Icon'
import { CARD } from '../../lib/ui'
import { itemIcon } from '../../lib/itemThumb'
import InventoryStockSummary, { prefetchStockSummary } from './InventoryStockSummary'

// fetchAll asks for page after page, one round trip each. This asks for
// several pages at once and stops at the first short one. `makeQuery`
// returns a fresh query each time, since one builder can't carry two ranges.
async function fetchAllFast(makeQuery, pageSize, batch) {
  pageSize = pageSize || 1000
  batch = batch || 4
  // The first page alone: most lists end inside it, and a short list
  // shouldn't cost three extra empty calls to a heavy view.
  var first = await makeQuery().range(0, pageSize - 1)
  if (first.error) throw first.error
  var all = first.data || []
  if (all.length < pageSize) return all
  for (var start = pageSize; ; start += pageSize * batch) {
    var calls = []
    for (var b = 0; b < batch; b++) {
      var from = start + b * pageSize
      calls.push(makeQuery().range(from, from + pageSize - 1))
    }
    var pages = await Promise.all(calls)
    for (var i = 0; i < pages.length; i++) {
      if (pages[i].error) throw pages[i].error
      var data = pages[i].data || []
      all = all.concat(data)
      if (data.length < pageSize) return all
    }
  }
}

function chunked(list, size) {
  var out = []
  for (var i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

// Who entered each purchase and when: expenses.user_id/created_at for an
// expense, the PO's created_by and the item's purchased_at for a PO line.
// The expense and PO lookups run side by side, every chunk at once.
async function withCreators(histRes) {
  var expIds = []
  var poItemIds = []
  var seenExp = {}, seenPo = {}
  histRes.forEach(function (h) {
    if (!h.source_id) return
    if (h.source_type === 'expense') {
      var n = Number(h.source_id)
      if (isFinite(n) && !seenExp[n]) { seenExp[n] = true; expIds.push(n) }
    } else if (h.source_type === 'po') {
      if (!seenPo[h.source_id]) { seenPo[h.source_id] = true; poItemIds.push(h.source_id) }
    }
  })
  var userIdBySource = {}
  var loggedAtBySource = {}
  var uidSeen = {}
  var allUserIds = []
  function addUid(u) { if (u && !uidSeen[u]) { uidSeen[u] = true; allUserIds.push(u) } }

  async function expenseSide() {
    var pages = await Promise.all(chunked(expIds, 500).map(function (ids) {
      return supabase.from('expenses').select('id, user_id, created_at').in('id', ids)
    }))
    pages.forEach(function (res) {
      ;(res.data || []).forEach(function (r) {
        userIdBySource['expense:' + r.id] = r.user_id
        loggedAtBySource['expense:' + r.id] = r.created_at
        addUid(r.user_id)
      })
    })
  }

  async function poSide() {
    if (poItemIds.length === 0) return
    var poIdByItem = {}
    var poIdSeen = {}
    var poIds = []
    var itemPages = await Promise.all(chunked(poItemIds, 500).map(function (ids) {
      return supabase.from('purchase_order_items').select('id, po_id, purchased_at').in('id', ids)
    }))
    itemPages.forEach(function (res) {
      ;(res.data || []).forEach(function (pi) {
        poIdByItem[pi.id] = pi.po_id
        if (pi.purchased_at) loggedAtBySource['po:' + pi.id] = pi.purchased_at
        if (pi.po_id && !poIdSeen[pi.po_id]) { poIdSeen[pi.po_id] = true; poIds.push(pi.po_id) }
      })
    })
    var poCreatorById = {}
    var poCreatedAtById = {}
    var poPages = await Promise.all(chunked(poIds, 500).map(function (ids) {
      return supabase.from('purchase_orders').select('id, created_by, created_at').in('id', ids)
    }))
    poPages.forEach(function (res) {
      ;(res.data || []).forEach(function (po) { poCreatorById[po.id] = po.created_by; poCreatedAtById[po.id] = po.created_at; addUid(po.created_by) })
    })
    poItemIds.forEach(function (piId) {
      var poId = poIdByItem[piId]
      if (poId && poCreatorById[poId]) userIdBySource['po:' + piId] = poCreatorById[poId]
      // Fall back to the PO's own created_at if the item was never marked purchased
      if (!loggedAtBySource['po:' + piId] && poId && poCreatedAtById[poId]) loggedAtBySource['po:' + piId] = poCreatedAtById[poId]
    })
  }

  await Promise.all([expenseSide(), poSide()])

  var nameById = {}
  if (allUserIds.length > 0) {
    // fn_profile_names, not a direct select -- RLS on profiles only lets
    // a user read their own row, and most of this history is someone
    // else's.
    var { data: profRows } = await supabase.rpc('fn_profile_names', { p_ids: allUserIds })
    ;(profRows || []).forEach(function (p) { nameById[p.id] = p.name || null })
  }
  return histRes.map(function (h) {
    var key = h.source_type + ':' + h.source_id
    var uid = userIdBySource[key]
    return Object.assign({}, h, { _creatorName: (uid ? nameById[uid] : null) || null, _loggedAt: loggedAtBySource[key] || null })
  })
}

// How many rows a page holds, and the sizes offered. The rows carry a
// photograph now, so fifty of them is a very long page.
var PAGE_SIZES = [10, 25, 50, 100]

// Each filter gets its name above it. The placeholder was doing that job —
// "All categories" — but a placeholder is gone the moment you pick something,
// so four fields holding chips said nothing about which was which. `note` is
// the right-hand end of the same line: the number chosen, or, for
// sub-categories, what the categories above have narrowed it to.
function FilterField({ label, note, noteTone, className, children }) {
  return (
    <div className={'min-w-0 ' + (className || '')}>
      <div className="flex items-baseline justify-between gap-2 mb-1">
        <span className="text-[10.5px] font-bold uppercase tracking-[0.07em] text-slate-500">{label}</span>
        {note && (
          <span data-notranslate className={'shrink-0 text-[10.5px] font-bold tabular-nums ' +
            (noteTone === 'quiet' ? 'text-slate-400' : 'text-indigo-600')}>{note}</span>
        )}
      </div>
      {children}
    </div>
  )
}

// The header band and the rows are separate elements that have to line up.
// Matching two flex rows by hand does not hold — a spacer one of them has and
// the other does not, or a border counted on one side only, and the headings
// sit a few pixels off the figures they name. One grid template, used by both,
// cannot drift: the columns are declared once and the browser places the cells.
//
// Cells hidden at a breakpoint leave the flow entirely, so the template has as
// many columns as there are visible cells at that width.
// Seven columns, declared once and used by the heading row and by every item
// row, so a column and the figures under it cannot drift apart. The picture
// and the name are two columns rather than one so the names start in the same
// place whether or not a photograph loaded. Category and Sub-category used
// to be columns here too — still filterable above, just no longer printed on
// every row, since Last 3 rates is the column this ledger is actually read
// for and two columns of mostly-empty sub-category cells were competing with
// it for width.
// The item name used to hold the 1fr — the one column that eats whatever
// width is left over — which on a wide screen meant a short name like
// "Anar" left a dead gap before Recent vendor while Last 3 rates, the
// column this ledger is actually read for, stayed pinned at 13rem and
// wrapped onto a second line. The leftover space belongs there instead.
var GRID = 'grid items-center gap-x-3 grid-cols-[2.5rem_minmax(11rem,22rem)_10rem_5.5rem_5.5rem_6.5rem_minmax(17rem,1fr)]'

var COL_HEAD = 'text-[10px] font-bold uppercase tracking-[0.08em] text-slate-500'

function InventoryLedger({ profile, deepLinkInventoryItem, onDeepLinkInventoryItemHandled, onNavigateToExpenses }) {
  var permsNew = (profile && profile.permsNew) || []
  var isAdmin = hasPerm(profile?.permsNew, 'finance.ledgers.inventory')
  var canView = isAdmin || hasPerm(permsNew, 'finance.ledgers.inventory')
  var canExport = hasPerm(permsNew, 'exports.inventory_ledger')

  var [items, setItems] = useState([])
  var [history, setHistory] = useState([])
  var [loading, setLoading] = useState(true)
  var [selectedItem, setSelectedItem] = useState(null)
  // 'rates' is this screen's original purchase-history view, left
  // untouched; 'stock' is the new Stock Movement ledger (00305) -- Opening/
  // In/Out/Transfers/Closing per item and venue, fed by Purchase receive,
  // Store Requisition and Store Transfer only (the other ~9 paths that can
  // change qty aren't instrumented yet, hence that view's "Unreconciled"
  // column).
  var [mode, setMode] = useState('rates')
  var [search, setSearch] = useState('')
  var [catFilters, setCatFilters] = useState([])
  var [subCatFilters, setSubCatFilters] = useState([])
  var [sourceFilters, setSourceFilters] = useState([])
  var [vendorFilters, setVendorFilters] = useState([])
  // 'up' | 'down' — whether the item's most recent purchase cost more or
  // less than the previous one from that same vendor (the same comparison
  // the row's own trend arrow already shows).
  var [trendFilters, setTrendFilters] = useState([])
  // Against txn_date -- a purchase with no date recorded drops out the
  // moment either end is set, same as a row missing a vendor already does
  // under vendorFilters.
  var [dateFrom, setDateFrom] = useState('')
  var [dateTo, setDateTo] = useState('')
  var [sortBy, setSortBy] = useState('name')  // name | value_desc | value_asc | rate_desc | rate_asc
  var [showNoHistory, setShowNoHistory] = useState(false)
  var [page, setPage] = useState(0)
  var [pageSize, setPageSize] = useState(25)
  var listRef = useRef(null)

  // Paging, and changing how many a page holds, both land you at the top of
  // the new page. Pressing Next at the foot of twenty-five rows otherwise
  // leaves you at the foot of the next twenty-five, reading upwards from the
  // end of something you never saw the start of.
  function goPage(n) {
    setPage(n)
    scrollToTopOf(listRef.current)
  }
  var [exporting, setExporting] = useState(false)
  var [showFilters, setShowFilters] = useState(false)

  function fmtQty(n) {
    var num = Number(n || 0)
    if (!isFinite(num)) return '0'
    // Round to 2 decimals, then strip trailing zeros. Handles float artifacts like 404.400000000000801.
    var rounded = Math.round(num * 100) / 100
    return String(rounded)
  }

  function fmtQtyUnit(n, unit) {
    return fmtQty(n) + (unit ? ' ' + unit : '')
  }

  var { openExpenseDetail, expenseDetailModal } = useExpenseDetailModal(profile, isAdmin, function () { loadAll() }, onNavigateToExpenses)

  useEffect(function () {
    if (canView) loadAll()
    else setLoading(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Stock Summary's opening view is slow to build on the server; start it a
  // moment after this screen has its own data, so the click finds it ready.
  useEffect(function () {
    if (!canView) return
    var t = setTimeout(prefetchStockSummary, 1500)
    return function () { clearTimeout(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useRealtime(['inventory_items', 'catering_store_items', 'purchase_order_items', 'expenses'], function () {
    if (canView) loadAll()
  })

  // "Open this item's ledger" (AdminItems.jsx) lands here as 'source:id' via
  // AdminShell's deep-link plumbing. Opens that item's detail drawer the
  // instant its row is in `items` — waits rather than firing once, since the
  // deep link can arrive before loadAll()'s fetch has resolved. Reports back
  // as soon as it's consumed so AdminShell clears it — loadAll() reruns on
  // every realtime refresh and hands this effect a brand-new `items` array
  // each time, so leaving deepLinkInventoryItem set would reopen the drawer
  // out of nowhere every time the ledger refreshes, even after the user
  // closed it, and would also force Ledgers back onto this item's tab on
  // every later visit.
  useEffect(function () {
    if (!deepLinkInventoryItem || items.length === 0) return
    var sep = deepLinkInventoryItem.indexOf(':')
    if (sep === -1) return
    var source = deepLinkInventoryItem.slice(0, sep)
    var id = deepLinkInventoryItem.slice(sep + 1)
    var match = items.find(function (it) { return it._source === source && String(it.id) === id })
    if (match) setSelectedItem(match)
    if (onDeepLinkInventoryItemHandled) onDeepLinkInventoryItemHandled()
  }, [deepLinkInventoryItem, items])

  useEffect(function () { setPage(0) }, [search, catFilters, subCatFilters, sourceFilters, vendorFilters, trendFilters, dateFrom, dateTo, sortBy, showNoHistory, pageSize])

  // Only the newest load may write, and only the first one blanks the page:
  // a realtime refresh redraws in place instead of flashing "Loading...".
  var loadSeqRef = useRef(0)
  var loadedOnceRef = useRef(false)

  async function loadAll() {
    var seq = ++loadSeqRef.current
    if (!loadedOnceRef.current) setLoading(true)
    try {
      var results = await Promise.all([
        fetchAllFast(function () {
          return supabase.from('inventory_items')
            .select('id, name, inventory_id, qty, unit, rate_paise, image_path, categories(id, name, sub_department_id), sub_categories(id, name)')
            .order('name', { ascending: true }).order('id', { ascending: true })
        }),
        fetchAllFast(function () {
          return supabase.from('catering_store_items')
            .select('id, name, inventory_id, qty, unit, rate_paise, image_path, categories(id, name, sub_department_id), sub_categories(id, name)')
            .order('name', { ascending: true }).order('id', { ascending: true })
        }),
        fetchAllFast(function () {
          return supabase.from('v_item_purchase_history')
            .select('item_id, item_source, vendor_name, qty, unit, rate_paise, amount_paise, txn_date, source_type, source_id, source_ref')
        }),
        fetchAll(supabase.from('sub_departments').select('id, name, code').eq('active', true))
      ])
      if (seq !== loadSeqRef.current) return
      var invRes = results[0] || []
      var csRes = results[1] || []
      var histRes = results[2] || []
      var subDeptRes = results[3] || []
      // "Source" here means the Inventory Master sub-department a category
      // belongs to (ADI, CS, KE, ...) — the grouping one level above Category
      // — not which of the two item tables the row lives in.
      var subDeptById = {}
      subDeptRes.forEach(function (sd) { subDeptById[sd.id] = (sd.code ? sd.code + ' — ' : '') + sd.name })

      var merged = []
      invRes.forEach(function (r) {
        merged.push({
          _key: 'inventory:' + r.id, _source: 'inventory', id: r.id,
          name: r.name || '', code: r.inventory_id || '',
          cat: r.categories && r.categories.name || '', subcat: r.sub_categories && r.sub_categories.name || '',
          subDept: (r.categories && subDeptById[r.categories.sub_department_id]) || '',
          rate_paise: r.rate_paise || 0, live_qty: Number(r.qty || 0), unit: (r.unit || '').trim(),
          img: r.image_path ? (supabase.storage.from('images').getPublicUrl(r.image_path).data?.publicUrl || '') : ''
        })
      })
      csRes.forEach(function (r) {
        merged.push({
          _key: 'catering_store:' + r.id, _source: 'catering_store', id: r.id,
          name: r.name || '', code: r.inventory_id || '',
          cat: r.categories && r.categories.name || '', subcat: r.sub_categories && r.sub_categories.name || '',
          subDept: (r.categories && subDeptById[r.categories.sub_department_id]) || '',
          rate_paise: r.rate_paise || 0, live_qty: Number(r.qty || 0), unit: (r.unit || '').trim(),
          img: r.image_path ? (supabase.storage.from('images').getPublicUrl(r.image_path).data?.publicUrl || '') : ''
        })
      })
      merged.sort(function (a, b) { return (a.name || '').localeCompare(b.name || '') })
      setItems(merged)
      // Draw the table now. Who logged each purchase, and when, takes four
      // more round trips and only shows inside an item -- it follows.
      setHistory(histRes)
      setLoading(false)
      loadedOnceRef.current = true

      var enriched = await withCreators(histRes)
      if (seq !== loadSeqRef.current) return
      setHistory(enriched)
    } catch (e) {
      console.error('INVENTORY_LEDGER_LOAD_FAIL', e)
    }
    if (seq === loadSeqRef.current) setLoading(false)
  }

  var historyByItem = useMemo(function () {
    var m = {}
    history.forEach(function (h) {
      var k = h.item_source + ':' + h.item_id
      if (!m[k]) m[k] = []
      m[k].push(h)
    })
    Object.keys(m).forEach(function (k) {
      // txn_date is a date with no time, and the view is fetched with no
      // ORDER BY — so two purchases on the same day were left in whatever
      // order the database happened to return, and "the latest vendor" could
      // differ between two loads of the same page. Broken by when the entry
      // was logged, then by its reference, so the answer is the same every
      // time and is the one a reader would call latest.
      m[k].sort(function (a, b) {
        var d = (b.txn_date || '0000-00-00').localeCompare(a.txn_date || '0000-00-00')
        if (d !== 0) return d
        var l = String(b._loggedAt || '').localeCompare(String(a._loggedAt || ''))
        if (l !== 0) return l
        return String(b.source_ref || '').localeCompare(String(a.source_ref || ''))
      })
    })
    return m
  }, [history])

  function computeTrend(rows) {
    var byVendor = {}
    rows.forEach(function (r) {
      if (!byVendor[r.vendor_name]) byVendor[r.vendor_name] = []
      byVendor[r.vendor_name].push(r)
    })
    Object.keys(byVendor).forEach(function (v) {
      byVendor[v].sort(function (a, b) {
        return (b.txn_date || '').localeCompare(a.txn_date || '')
      })
    })
    return rows.map(function (r) {
      var vendorRows = byVendor[r.vendor_name] || []
      var idx = -1
      for (var i = 0; i < vendorRows.length; i++) {
        if (vendorRows[i].source_type === r.source_type && vendorRows[i].source_id === r.source_id) { idx = i; break }
      }
      var prev = idx >= 0 ? vendorRows[idx + 1] : null
      var trend = null
      if (prev && prev.rate_paise != null && r.rate_paise != null) {
        if (r.rate_paise > prev.rate_paise) trend = 'up'
        else if (r.rate_paise < prev.rate_paise) trend = 'down'
        else trend = 'same'
      } else if (!prev) trend = 'new'
      return Object.assign({}, r, { _trend: trend, _prev_rate: prev ? prev.rate_paise : null })
    })
  }

  // No range set -> everything passes. Otherwise a row with no txn_date
  // can't be said to fall inside a range, so it's excluded rather than
  // silently counted either way.
  function inDateRange(d) {
    if (!dateFrom && !dateTo) return true
    if (!d) return false
    if (dateFrom && d < dateFrom) return false
    if (dateTo && d > dateTo) return false
    return true
  }

  // Every spend/rate figure below is scoped to this range once it's set --
  // "all time"/"ever" labels would otherwise keep claiming a figure that's
  // actually been narrowed, with nothing on screen to say so.
  var dateRangeLabel = (dateFrom || dateTo) ? (dateFrom ? formatDate(dateFrom) : 'start') + ' – ' + (dateTo ? formatDate(dateTo) : 'now') : null

  function aggregateItem(item) {
    var rows = historyByItem[item._key] || []
    if (vendorFilters.length > 0) rows = rows.filter(function (r) { return vendorFilters.indexOf(r.vendor_name) !== -1 })
    // Trend computed against the full vendor-filtered history BEFORE the
    // date range trims it further, and sliced to the latest 3 only after --
    // computeTrend looks up each row's immediate predecessor from the same
    // vendor; narrowing first can drop that predecessor and make an older
    // purchase look like a vendor's very first ("New"), when an earlier one
    // just isn't in view (or in the top 3).
    var trended = computeTrend(rows)
    if (dateFrom || dateTo) trended = trended.filter(function (r) { return inDateRange(r.txn_date) })
    rows = trended
    var vendors = []
    var vendorStats = {}
    var totalSpend = 0
    var totalQty = 0
    var qtyByUnit = {}
    var bestRate = null
    rows.forEach(function (r) {
      if (r.vendor_name) {
        if (vendors.indexOf(r.vendor_name) === -1) vendors.push(r.vendor_name)
        if (!vendorStats[r.vendor_name]) vendorStats[r.vendor_name] = { spend: 0, qty: 0, count: 0 }
        vendorStats[r.vendor_name].spend += Number(r.amount_paise || 0)
        vendorStats[r.vendor_name].qty += Number(r.qty || 0)
        vendorStats[r.vendor_name].count += 1
      }
      totalSpend += Number(r.amount_paise || 0)
      totalQty += Number(r.qty || 0)
      // Kept apart as well as summed. One item can be bought in Kg from one
      // vendor and in Liters from another, and adding those gives a number
      // that is not a quantity of anything — the detail panel was printing
      // 144 Kg + 4 Liters as "148".
      var u = (r.unit || '').trim() || '—'
      qtyByUnit[u] = (qtyByUnit[u] || 0) + Number(r.qty || 0)
      if (r.rate_paise != null && (bestRate == null || r.rate_paise < bestRate)) bestRate = r.rate_paise
    })
    var avgRate = totalQty > 0 ? Math.round(totalSpend / totalQty) : null
    var cheapest = null
    Object.keys(vendorStats).forEach(function (v) {
      var s = vendorStats[v]
      if (s.qty <= 0) return
      var avg = Math.round(s.spend / s.qty)
      if (!cheapest || avg < cheapest.avgRate) cheapest = { vendor: v, avgRate: avg, count: s.count }
    })
    return {
      vendors: vendors, last3: rows.slice(0, 3),
      totalSpend: totalSpend, totalQty: totalQty, qtyByUnit: qtyByUnit, txnCount: rows.length,
      avgRate: avgRate, bestRate: bestRate, cheapest: cheapest,
      allRows: rows
    }
  }

  var allVendors = useMemo(function () {
    var s = {}
    history.forEach(function (h) { if (h.vendor_name) s[h.vendor_name] = true })
    return Object.keys(s).sort()
  }, [history])

  // Source (Inventory Master sub-department) is always every sub-dept any
  // item actually belongs to — nothing narrows it from above.
  var allSourceSubDepts = useMemo(function () {
    var s = {}
    items.forEach(function (i) { if (i.subDept) s[i.subDept] = true })
    return Object.keys(s).sort()
  }, [items])

  // Category cascades from Source, Sub-category cascades from both Source
  // and Category — each level only ever offers what the one(s) above it
  // actually contain, same rule the Category → Sub-category step already
  // used before Source existed.
  var allCats = useMemo(function () {
    var s = {}
    items.forEach(function (i) {
      if (i.cat && (sourceFilters.length === 0 || sourceFilters.indexOf(i.subDept) !== -1)) s[i.cat] = true
    })
    return Object.keys(s).sort()
  }, [items, sourceFilters])

  var allSubCats = useMemo(function () {
    var s = {}
    items.forEach(function (i) {
      if (!i.subcat) return
      if (sourceFilters.length > 0 && sourceFilters.indexOf(i.subDept) === -1) return
      if (catFilters.length > 0 && catFilters.indexOf(i.cat) === -1) return
      s[i.subcat] = true
    })
    return Object.keys(s).sort()
  }, [items, sourceFilters, catFilters])

  // Everything the search and the four filters leave, with the no-history
  // rule applied or not. Asked both ways because "17 of 2,785" reads as the
  // filters having removed 2,768 when almost all of them are held back by a
  // default toggle instead.
  var matchesFilters = useMemo(function () {
    var q = search.trim().toLowerCase()
    return items.filter(function (i) {
      var rows = historyByItem[i._key] || []
      if (sourceFilters.length > 0 && sourceFilters.indexOf(i.subDept) === -1) return false
      if (catFilters.length > 0 && catFilters.indexOf(i.cat) === -1) return false
      if (subCatFilters.length > 0 && subCatFilters.indexOf(i.subcat) === -1) return false
      if (vendorFilters.length > 0) {
        var has = false
        for (var k = 0; k < rows.length; k++) { if (vendorFilters.indexOf(rows[k].vendor_name) !== -1) { has = true; break } }
        if (!has) return false
      }
      if (trendFilters.length > 0) {
        // Trend computed on the full vendor-filtered history, same reason as
        // aggregateItem's own trended/rows split -- then narrowed to the
        // date range so "latest" means latest WITHIN it, matching what the
        // row's own trend arrow shows once opened.
        var lastRows = vendorFilters.length > 0 ? rows.filter(function (r) { return vendorFilters.indexOf(r.vendor_name) !== -1 }) : rows
        var lastTrended = computeTrend(lastRows)
        if (dateFrom || dateTo) lastTrended = lastTrended.filter(function (r) { return inDateRange(r.txn_date) })
        var lastTrend = lastTrended.length > 0 ? lastTrended[0]._trend : null
        if (!lastTrend || trendFilters.indexOf(lastTrend) === -1) return false
      }
      if (dateFrom || dateTo) {
        var dateCandidates = vendorFilters.length > 0 ? rows.filter(function (r) { return vendorFilters.indexOf(r.vendor_name) !== -1 }) : rows
        if (!dateCandidates.some(function (r) { return inDateRange(r.txn_date) })) return false
      }
      if (q) {
        var hay = (i.name + ' ' + (i.code || '') + ' ' + (i.cat || '') + ' ' + (i.subcat || '')).toLowerCase()
        if (hay.indexOf(q) === -1) {
          // Not a name/code hit -- still worth surfacing if this is the one
          // item whose rate, or some past purchase's line total, is the
          // number someone typed in.
          var amtHit = matchesAmountQuery(q, i.rate_paise) ||
            rows.some(function (r) { return matchesAmountQuery(q, [r.amount_paise, r.rate_paise]) })
          if (!amtHit) return false
        }
      }
      return true
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, search, catFilters, subCatFilters, sourceFilters, vendorFilters, trendFilters, dateFrom, dateTo, historyByItem])

  var filteredItems = useMemo(function () {
    if (showNoHistory) return matchesFilters
    return matchesFilters.filter(function (i) { return (historyByItem[i._key] || []).length > 0 })
  }, [matchesFilters, historyByItem, showNoHistory])

  // Held back by the toggle, not by anything the reader chose.
  var hiddenNoHistory = matchesFilters.length - filteredItems.length

  var sortedItems = useMemo(function () {
    if (sortBy === 'name') return filteredItems
    var arr = filteredItems.slice()
    if (sortBy === 'value_desc' || sortBy === 'value_asc') {
      arr.sort(function (a, b) {
        var va = (a.live_qty || 0) * (a.rate_paise || 0)
        var vb = (b.live_qty || 0) * (b.rate_paise || 0)
        return sortBy === 'value_desc' ? vb - va : va - vb
      })
    } else if (sortBy === 'rate_desc' || sortBy === 'rate_asc') {
      arr.sort(function (a, b) {
        var aa = aggregateItem(a).avgRate
        var ab = aggregateItem(b).avgRate
        // Nulls (no history) sink to bottom regardless of direction
        if (aa == null && ab == null) return 0
        if (aa == null) return 1
        if (ab == null) return -1
        return sortBy === 'rate_desc' ? ab - aa : aa - ab
      })
    }
    return arr
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredItems, sortBy, historyByItem, vendorFilters])

  var totalPages = Math.max(1, Math.ceil(sortedItems.length / pageSize))
  // Shrinking the page size can leave `page` past the end; clamp rather than
  // reset, so changing it keeps you near where you were.
  var pageNow = Math.min(page, totalPages - 1)
  var pagedItems = useMemo(function () {
    return sortedItems.slice(pageNow * pageSize, (pageNow + 1) * pageSize)
  }, [sortedItems, pageNow, pageSize])
  var firstShown = sortedItems.length === 0 ? 0 : pageNow * pageSize + 1
  var lastShown = Math.min((pageNow + 1) * pageSize, sortedItems.length)

  // 1 … 4 5 6 … 65, never sixty-five buttons.
  var pageButtons = []
  for (var pb = 0; pb < totalPages; pb++) {
    if (pb === 0 || pb === totalPages - 1 || (pb >= pageNow - 1 && pb <= pageNow + 1)) pageButtons.push(pb)
    else if (pageButtons[pageButtons.length - 1] !== '…') pageButtons.push('…')
  }

  var activeFilterCount = (sourceFilters.length > 0 ? 1 : 0) + (catFilters.length > 0 ? 1 : 0) +
    (subCatFilters.length > 0 ? 1 : 0) + (vendorFilters.length > 0 ? 1 : 0) + (trendFilters.length > 0 ? 1 : 0) +
    ((dateFrom || dateTo) ? 1 : 0)

  var totalValue = useMemo(function () {
    var sum = 0
    filteredItems.forEach(function (i) { sum += (i.live_qty || 0) * (i.rate_paise || 0) })
    return sum
  }, [filteredItems])

  var totalSpendFiltered = useMemo(function () {
    var sum = 0
    filteredItems.forEach(function (i) {
      var rows = historyByItem[i._key] || []
      if (vendorFilters.length > 0) rows = rows.filter(function (r) { return vendorFilters.indexOf(r.vendor_name) !== -1 })
      if (dateFrom || dateTo) rows = rows.filter(function (r) { return inDateRange(r.txn_date) })
      rows.forEach(function (r) { sum += Number(r.amount_paise || 0) })
    })
    return sum
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filteredItems, historyByItem, vendorFilters, dateFrom, dateTo])

  function exportCSV() {
    var esc = function (v) { if (v == null) return ''; var s = String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s }
    var lines = ['Item,Code,Category,Sub-category,Source,Live Qty,Master Rate (₹),Value (₹),Vendors,Transactions,Total Spend (₹),Total Qty Purchased,Avg Rate (₹),Best Rate (₹),Best Avg Vendor,Best Avg Rate (₹)']
    filteredItems.forEach(function (i) {
      var a = aggregateItem(i)
      var value = (i.live_qty || 0) * (i.rate_paise || 0)
      lines.push([
        esc(i.name), esc(i.code), esc(i.cat), esc(i.subcat), esc(i._source),
        i.live_qty || 0, ((i.rate_paise || 0) / 100).toFixed(2), (value / 100).toFixed(2),
        esc(a.vendors.join('; ')), a.txnCount, (a.totalSpend / 100).toFixed(2),
        a.totalQty, a.avgRate != null ? (a.avgRate / 100).toFixed(2) : '',
        a.bestRate != null ? (a.bestRate / 100).toFixed(2) : '',
        esc(a.cheapest ? a.cheapest.vendor : ''),
        a.cheapest ? (a.cheapest.avgRate / 100).toFixed(2) : ''
      ].join(','))
    })
    var blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' })
    var url = URL.createObjectURL(blob)
    var a = document.createElement('a')
    a.href = url; a.download = 'inventory_ledger_' + new Date().toISOString().slice(0, 10) + '.csv'
    document.body.appendChild(a); a.click(); document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  async function exportPDF() {
    if (exporting) return
    setExporting(true)
    try {
      var jsPDFmod = await import('jspdf')
      var jsPDF = jsPDFmod.default || jsPDFmod.jsPDF
      var autoTableMod = await import('jspdf-autotable')
      var autoTable = autoTableMod.default || autoTableMod.autoTable
      var doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
      var fontRegistered = false
      try { await registerPdfFont(doc); fontRegistered = true } catch (_) {}
      var baseFont = fontRegistered ? 'NotoSans' : 'helvetica'
      doc.setFont(baseFont, 'bold'); doc.setFontSize(14)
      doc.text('INVENTORY LEDGER', 10, 12)
      doc.setFont(baseFont, 'normal'); doc.setFontSize(9)
      doc.text('Generated ' + new Date().toLocaleString('en-IN'), 10, 18)
      doc.text('Items shown: ' + filteredItems.length, 10, 23)
      var rows = filteredItems.map(function (i) {
        var a = aggregateItem(i)
        var value = (i.live_qty || 0) * (i.rate_paise || 0)
        return [
          i.name + (i.code ? '\n' + i.code : ''),
          (i.cat || '—') + (i.subcat ? ' › ' + i.subcat : ''),
          String(i.live_qty || 0),
          i.rate_paise > 0 ? formatPaise(i.rate_paise) : '—',
          value > 0 ? formatPaise(value) : '—',
          String(a.txnCount),
          a.totalSpend > 0 ? formatPaise(a.totalSpend) : '—',
          a.avgRate != null ? formatPaise(a.avgRate) : '—',
          a.cheapest ? a.cheapest.vendor + '\n' + formatPaise(a.cheapest.avgRate) : '—'
        ]
      })
      autoTable(doc, {
        startY: 28,
        head: [['Item', 'Category', 'Qty', 'Rate', 'Value', 'Txns', 'Total Spend', 'Avg Rate', 'Best Vendor']],
        body: rows,
        styles: { font: baseFont, fontSize: 8, cellPadding: 2 },
        headStyles: { fillColor: [55, 65, 81], textColor: [255, 255, 255], font: baseFont, fontStyle: 'bold' },
        columnStyles: {
          0: { cellWidth: 55 }, 1: { cellWidth: 45 },
          2: { cellWidth: 15, halign: 'right' }, 3: { cellWidth: 22, halign: 'right' },
          4: { cellWidth: 25, halign: 'right' }, 5: { cellWidth: 12, halign: 'right' },
          6: { cellWidth: 28, halign: 'right' }, 7: { cellWidth: 22, halign: 'right' },
          8: { cellWidth: 40 }
        }
      })
      await openOrSharePdf(doc, 'inventory_ledger_' + new Date().toISOString().slice(0, 10) + '.pdf')
    } catch (e) {
      alert('PDF export failed: ' + (e.message || e))
    }
    setExporting(false)
  }

  function TrendIcon(props) {
    if (props.trend === 'up') return <span className="text-red-600 font-bold" title={'Previously ' + formatPaise(props.prev)}>↑</span>
    if (props.trend === 'down') return <span className="text-green-600 font-bold" title={'Previously ' + formatPaise(props.prev)}>↓</span>
    if (props.trend === 'same') return <span className="text-gray-400" title="Same as previous">→</span>
    if (props.trend === 'new') return (
      <span title="First purchase from this vendor"
        className="shrink-0 inline-flex items-center h-[17px] px-1.5 rounded-md bg-indigo-50 text-[9.5px] font-bold uppercase tracking-[0.06em] text-indigo-600">
        New
      </span>
    )
    return null
  }

  if (!canView) return <div className="text-center py-12 text-sm text-gray-500">You don't have permission to view the Inventory Ledger.</div>

  if (mode === 'stock') {
    return (
      <>
        <InventoryStockSummary profile={profile} onOpenExpense={openExpenseDetail} onBack={function () { setMode('rates') }} />
        {expenseDetailModal}
      </>
    )
  }

  if (loading) return <div className="text-center py-12 text-sm text-gray-400">Loading...</div>

  if (selectedItem) {
    var agg = aggregateItem(selectedItem)

    // The quantity, said honestly. One unit and it is a total; several and it
    // is not a total at all, so each one is named rather than added into a
    // figure that is the quantity of nothing.
    var unitKeys = Object.keys(agg.qtyByUnit).filter(function (u) { return agg.qtyByUnit[u] > 0 })
    var qtyLabel = unitKeys.length === 0 ? fmtQty(agg.totalQty)
      : unitKeys.length === 1 ? fmtQty(agg.qtyByUnit[unitKeys[0]]) + (unitKeys[0] === '—' ? '' : ' ' + unitKeys[0])
      : unitKeys.sort().map(function (u) { return fmtQty(agg.qtyByUnit[u]) + (u === '—' ? '' : ' ' + u) }).join(' · ')

    var DETAIL_STATS = [
      { label: 'Transactions', value: String(agg.txnCount), tone: 'text-slate-900',
        hint: 'Purchases recorded against this item' },
      { label: 'Quantity bought', value: qtyLabel, tone: 'text-slate-900',
        hint: unitKeys.length > 1 ? 'Kept apart by unit — these cannot be added together' : (dateRangeLabel ? 'Bought ' + dateRangeLabel : 'Everything ever bought') },
      { label: 'Avg rate', value: agg.avgRate != null ? formatPaise(agg.avgRate) : '—', tone: 'text-slate-900',
        hint: 'Total spend divided by total quantity' },
      { label: 'Best rate', value: agg.bestRate != null ? formatPaise(agg.bestRate) : '—', tone: 'text-emerald-700',
        hint: dateRangeLabel ? 'The lowest rate paid, ' + dateRangeLabel : 'The lowest rate ever paid, on any one purchase' },
    ]

    // Date | Vendor | Qty | Rate | trend | Amount | Source. The date column
    // was 90px and carrying "Logged 22 Sept 2026, 3:29 pm" under it, which
    // wrapped every row it appeared on.
    var HIST = 'grid gap-2 grid-cols-[7.5rem_minmax(8rem,1fr)_5.5rem_6rem_2.25rem_6.5rem_6.5rem]'

    return (
      <div className="@container space-y-3">
        <button onClick={function () { setSelectedItem(null) }}
          className="inline-flex items-center gap-1.5 h-9 px-3 -ml-1 rounded-xl text-[12.5px] font-bold text-slate-600 hover:text-indigo-700 hover:bg-indigo-50 transition-colors">
          <Icon name="chevronRight" size={14} className="rotate-180" />
          Back to items
        </button>

        {/* What the thing is, and what it has cost in total. */}
        <div className={CARD + ' px-4 py-3.5'}>
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="min-w-0">
              <h2 className="font-display text-[17px] font-bold text-slate-900 leading-snug">{selectedItem.name}</h2>
              <p className="mt-1 text-[12px] text-slate-500">
                <span data-notranslate className="font-semibold text-slate-600">{selectedItem.code}</span>
                {selectedItem.cat && <span> · {selectedItem.cat}{selectedItem.subcat ? ' › ' + selectedItem.subcat : ''}</span>}
                {selectedItem.rate_paise > 0 && <span> · Master rate <span data-notranslate className="font-semibold text-slate-600">{formatPaise(selectedItem.rate_paise)}</span></span>}
                {selectedItem._source === 'catering_store' && <span className="ml-1 font-semibold text-indigo-600">· Catering</span>}
              </p>
            </div>
            <div className="shrink-0 text-right">
              <span className={COL_HEAD + ' block'}>{dateRangeLabel ? 'Total spend, ' + dateRangeLabel : 'Total spend, all time'}</span>
              <span data-notranslate className="block mt-1 font-display text-[22px] font-bold text-slate-900 tabular-nums leading-none tracking-[-0.015em]">
                {formatPaise(agg.totalSpend)}
              </span>
            </div>
          </div>
        </div>

        {/* The four measurements, on the divided card the list's three use. */}
        <div className={CARD + ' overflow-hidden grid grid-cols-2 @2xl:grid-cols-4 divide-x divide-y @2xl:divide-y-0 divide-slate-200'}>
          {DETAIL_STATS.map(function (st) {
            return (
              <div key={st.label} title={st.hint} className="px-4 py-3">
                <span className={COL_HEAD + ' block'}>{st.label}</span>
                {/* leading-[1.25], not leading-none: this figure can carry a
                    unit, and a line box exactly as tall as the type has
                    nowhere to put the tail of a g — which truncate's
                    overflow:hidden then cuts off. */}
                <span data-notranslate className={'block mt-1 font-display text-[17px] font-bold tabular-nums leading-[1.25] tracking-[-0.015em] truncate ' + st.tone}>
                  {st.value}
                </span>
              </div>
            )
          })}
        </div>

        {/* Only worth saying when there is a choice to have made. With one
            vendor it was telling you the cheapest of one. */}
        {agg.cheapest && agg.vendors.length > 1 && vendorFilters.length === 0 && (
          <div className={CARD + ' flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2.5 text-[12.5px]'}>
            <Icon name="star" size={13} className="shrink-0 text-amber-500" />
            <span className="font-semibold text-slate-500">Cheapest on average</span>
            <span className="font-bold text-slate-900">{agg.cheapest.vendor}</span>
            <span data-notranslate className="font-bold text-emerald-700">{formatPaise(agg.cheapest.avgRate)}</span>
            <span data-notranslate className="text-slate-400">
              over {agg.cheapest.count} purchase{agg.cheapest.count === 1 ? '' : 's'}
            </span>
          </div>
        )}

        <div className={CARD + ' overflow-hidden'}>
          <div className="flex items-center justify-between gap-3 px-4 py-2.5 bg-slate-50 border-b border-slate-200">
            <span className={COL_HEAD}>Purchase history</span>
            {(vendorFilters.length > 0 || dateRangeLabel) && (
              <span className="text-[11px] font-bold text-indigo-600">
                Filtered: {[vendorFilters.length > 0 ? vendorFilters.join(', ') : null, dateRangeLabel].filter(Boolean).join(' · ')}
              </span>
            )}
          </div>

          {agg.allRows.length === 0 ? (
            <div className="px-4 py-14 text-center">
              <Icon name="cart" size={24} className="mx-auto text-slate-300" />
              <p className="mt-2 text-[13px] font-bold text-slate-600">
                No purchase history{(vendorFilters.length > 0 || dateRangeLabel) ? ' for ' + [vendorFilters.length > 0 ? vendorFilters.join(', ') : null, dateRangeLabel].filter(Boolean).join(' · ') : ''}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto ambria-thin-scroll">
              <div className="min-w-[47.5rem]">
                <div className={HIST + ' px-4 py-2.5 bg-slate-50/60 border-b border-slate-200 ' + COL_HEAD}>
                  <span>Date</span>
                  <span>Vendor</span>
                  <span className="text-right">Qty</span>
                  <span className="text-right">Rate</span>
                  <span />
                  <span className="text-right">Amount</span>
                  <span className="text-right">Source</span>
                </div>

                <div className="divide-y divide-slate-100">
                  {agg.allRows.map(function (h, i) {
                    var isExp = h.source_type === 'expense'
                    var opens = isExp && !!h.source_id
                    // "Exp #400" is the view's own shorthand. Spelled out for
                    // the tooltip and for a screen reader, which should not
                    // have to know the abbreviation.
                    var srcFull = ((isExp ? 'Expense' : 'Purchase order') + ' ' +
                      (String(h.source_ref || '').split('#')[1] ? '#' + String(h.source_ref).split('#')[1] : String(h.source_ref || ''))).trim()
                    function handleRowClick() {
                      if (opens) openExpenseDetail(h.source_id)
                    }
                    return (
                      <div key={i} onClick={handleRowClick}
                        className={HIST + ' group/row items-center px-4 py-2.5 ' +
                          (opens ? 'cursor-pointer hover:bg-amber-50/40 transition-colors' : '')}>

                        {/* Two lines whether or not the second has anything in
                            it, so a row that knows when it was logged is not
                            taller than one that does not. */}
                        <span className="min-w-0">
                          <span data-notranslate className="block text-[12px] font-semibold text-slate-700 leading-tight truncate">
                            {h.txn_date ? formatDate(h.txn_date) : '—'}
                          </span>
                          <span data-notranslate title={h._loggedAt ? 'Entered into the system ' + formatDateTime(h._loggedAt) : undefined}
                            className="block mt-0.5 h-[13px] text-[10px] font-medium text-slate-400 leading-[13px] truncate">
                            {h._loggedAt ? 'Logged ' + formatDate(h._loggedAt) : ''}
                          </span>
                        </span>

                        <span className="min-w-0">
                          <span className="block text-[12.5px] font-bold text-slate-900 leading-tight truncate">{h.vendor_name || '—'}</span>
                          <span className="block mt-0.5 h-[13px] text-[10px] font-medium text-slate-400 leading-[13px] truncate">
                            {h._creatorName ? 'by ' + h._creatorName : ''}
                          </span>
                        </span>

                        <span data-notranslate className="text-right text-[12.5px] font-bold text-slate-900 tabular-nums truncate">
                          {fmtQty(h.qty)}{h.unit ? ' ' + h.unit : ''}
                        </span>
                        <span data-notranslate className="text-right text-[12.5px] font-bold text-slate-900 tabular-nums">
                          {formatPaise(h.rate_paise || 0)}
                        </span>
                        <span className="flex justify-center"><TrendIcon trend={h._trend} prev={h._prev_rate} /></span>
                        <span data-notranslate className="text-right text-[12.5px] font-bold text-slate-900 tabular-nums">
                          {formatPaise(h.amount_paise || 0)}
                        </span>

                        {/* The one colour left on this screen that carries
                            meaning: which ledger the row came out of. An
                            expense row opens that expense, so its chip is
                            drawn as something you can press — an outline and
                            an arrow — rather than as a label that happens to
                            be clickable. A purchase order opens nothing, so
                            its chip stays flat and says so by staying flat. */}
                        <span className="flex justify-end">
                          <span data-notranslate title={opens ? 'Open ' + srcFull.toLowerCase() : srcFull}
                            className={'inline-flex items-center gap-1 px-1.5 h-[19px] rounded-md text-[10px] font-bold whitespace-nowrap ' +
                              (opens
                                ? 'border border-amber-200 bg-amber-50 text-amber-700 group-hover/row:border-amber-300 group-hover/row:bg-amber-100 transition-colors'
                                : isExp ? 'bg-amber-50 text-amber-700' : 'bg-indigo-50 text-indigo-700')}>
                            {h.source_ref}
                            {opens && <Icon name="arrowRight" size={9} strokeWidth={3} className="shrink-0 opacity-50" />}
                          </span>
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
        {expenseDetailModal}
      </div>
    )
  }

  return (
    <div className="@container space-y-3">
      {/* Search first, then what you can take away with you. There is no "add
          item" here on purpose: items are created and approved in Inventory →
          Items, and this screen is the ledger of what they cost. */}
      <div className={CARD + ' px-4 py-3 space-y-3'}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="basis-full @lg:basis-auto inline-flex rounded-xl border border-slate-300 bg-slate-50 p-0.5">
            <button type="button" onClick={function () { setMode('rates') }}
              className={'px-3 h-8 rounded-[10px] text-[12.5px] font-bold transition-colors ' +
                (mode === 'rates' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
              Purchase rates
            </button>
            <button type="button" onClick={function () { setMode('stock') }}
              onMouseEnter={prefetchStockSummary} onFocus={prefetchStockSummary} onTouchStart={prefetchStockSummary}
              className={'px-3 h-8 rounded-[10px] text-[12.5px] font-bold transition-colors ' +
                (mode === 'stock' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-700')}>
              Stock summary
            </button>
          </div>
          <SearchField
            value={search}
            onChange={function (v) { setSearch(v) }}
            placeholder="Search items, code, category or amount..."
            className="basis-full @lg:basis-auto flex-1 min-w-0 @lg:min-w-[220px]"
          />
          <button type="button" onClick={function () { setShowFilters(!showFilters) }} aria-pressed={showFilters}
            className={'h-10 px-3 inline-flex items-center gap-1.5 rounded-xl border text-[12.5px] font-bold transition-colors ' +
              (showFilters || activeFilterCount > 0
                ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50')}>
            <Icon name="filter" size={14} />
            Filters
            {activeFilterCount > 0 && (
              <span data-notranslate className="px-1.5 rounded-md bg-indigo-600 text-white text-[10.5px] tabular-nums">{activeFilterCount}</span>
            )}
          </button>
          {canExport && (
            <>
              <button type="button" onClick={exportCSV}
                className="h-10 px-3 inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white text-[12.5px] font-bold text-slate-700 hover:bg-slate-50 transition-colors">
                <Icon name="download" size={14} className="text-emerald-600" />
                CSV
              </button>
              <button type="button" onClick={exportPDF} disabled={exporting}
                className="h-10 px-3 inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white text-[12.5px] font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40 transition-colors">
                <Icon name="fileText" size={14} className="text-rose-600" />
                {exporting ? 'PDF…' : 'PDF'}
              </button>
            </>
          )}
        </div>

        {showFilters && (
        /* Four dropdowns that are empty most of the time were taking a row of
           the page whether or not anyone was narrowing anything. They sit
           behind the button now, on their own ground, and the button says how
           many of them are in force. */
        <div className="-mx-4 -mb-3 px-4 py-3.5 border-t border-slate-200 bg-slate-50/70">
          <div className="flex items-center justify-between gap-3 mb-2">
            <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">Narrow the list</p>
            {activeFilterCount > 0 && (
              <button type="button"
                onClick={function () { setSourceFilters([]); setCatFilters([]); setSubCatFilters([]); setVendorFilters([]); setTrendFilters([]); setDateFrom(''); setDateTo('') }}
                className="text-[11.5px] font-bold text-rose-600 hover:text-rose-700 transition-colors">
                Clear all
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 @2xl:grid-cols-2 @4xl:grid-cols-3 @6xl:grid-cols-7 gap-x-2 gap-y-3">
          {/* Source = the Inventory Master sub-department a category belongs
              to (ADI, CS, KE, ...), one level above Category. Choosing one
              empties Category and Sub-category below it, same reasoning as
              Category clearing Sub-category — a pick made before narrowing
              might no longer belong under the new source. */}
          <FilterField label="Source" note={sourceFilters.length > 0 ? sourceFilters.length + ' chosen' : null}>
            <MultiSearchDropdown
              items={allSourceSubDepts.map(function (s) { return { value: s, label: s } })}
              values={sourceFilters}
              onChange={function (next) { setSourceFilters(next); setCatFilters([]); setSubCatFilters([]) }}
              placeholder="All sources" scrollChips />
          </FilterField>
          {/* Choosing a category empties the sub-categories on purpose — the
              ones that were chosen may not belong to it. Said here, because a
              field clearing itself with no explanation reads as a fault. */}
          <FilterField label="Category"
            note={catFilters.length > 0 ? catFilters.length + ' chosen'
              : sourceFilters.length > 0 ? allCats.length + ' in that source' : null}
            noteTone={catFilters.length > 0 ? 'active' : 'quiet'}>
            <MultiSearchDropdown
              items={allCats.map(function (c) { return { value: c, label: c } })}
              values={catFilters}
              onChange={function (next) { setCatFilters(next); setSubCatFilters([]) }}
              placeholder={sourceFilters.length > 0 && allCats.length === 0 ? 'None in that source' : 'All categories'} scrollChips />
          </FilterField>
          <FilterField label="Sub-category"
            note={subCatFilters.length > 0 ? subCatFilters.length + ' chosen'
              : (catFilters.length > 0 || sourceFilters.length > 0) ? allSubCats.length + ' in those categories' : null}
            noteTone={subCatFilters.length > 0 ? 'active' : 'quiet'}>
            <MultiSearchDropdown
              items={allSubCats.map(function (s) { return { value: s, label: s } })}
              values={subCatFilters}
              onChange={setSubCatFilters}
              placeholder={(catFilters.length > 0 || sourceFilters.length > 0) && allSubCats.length === 0 ? 'None in those categories' : 'All sub-categories'} scrollChips />
          </FilterField>
          <FilterField label="Vendor" note={vendorFilters.length > 0 ? vendorFilters.length + ' chosen' : null}>
            <MultiSearchDropdown
              items={allVendors.map(function (v) { return { value: v, label: v } })}
              values={vendorFilters}
              onChange={setVendorFilters}
              placeholder="All vendors" scrollChips />
          </FilterField>
          {/* Against the previous purchase from that same vendor — the exact
              comparison the row's own trend arrow already shows, just turned
              into something you can narrow the list by. */}
          <FilterField label="Price trend" note={trendFilters.length > 0 ? trendFilters.length + ' chosen' : null}>
            <MultiSearchDropdown
              items={[{ value: 'up', label: '↑ Increased' }, { value: 'down', label: '↓ Decreased' }]}
              values={trendFilters}
              onChange={setTrendFilters}
              placeholder="Any trend" scrollChips />
          </FilterField>
          {/* Against txn_date, the date of the purchase itself -- not when it
              was logged into the system (that's the "Logged ..." line in the
              detail view, a separate thing on purpose). */}
          {/* Packs two date inputs into one field -- needs a full two-track
              width of its own at the widest layout, where every other field
              is down to a single track (@6xl:grid-cols-7, the other five
              fields at 1 track each plus this one at 2 = 7). Below that
              breakpoint the grid is only 3 columns wide, so one track is
              already generous enough for both inputs side by side. */}
          <FilterField label="Purchase date" className="@6xl:col-span-2" note={(dateFrom || dateTo) ? 'Set' : null} noteTone={(dateFrom || dateTo) ? 'active' : 'quiet'}>
            <div className="flex items-center gap-1.5">
              <input type="date" value={dateFrom} max={dateTo || undefined}
                onChange={function (e) { setDateFrom(e.target.value) }}
                aria-label="Purchase date from"
                style={{ fontSize: '13px' }}
                className="w-full min-w-0 h-10 px-2 border border-slate-300 rounded-xl bg-white text-slate-700 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
              <span aria-hidden="true" className="shrink-0 text-slate-300">–</span>
              <input type="date" value={dateTo} min={dateFrom || undefined}
                onChange={function (e) { setDateTo(e.target.value) }}
                aria-label="Purchase date to"
                style={{ fontSize: '13px' }}
                className="w-full min-w-0 h-10 px-2 border border-slate-300 rounded-xl bg-white text-slate-700 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
            </div>
          </FilterField>
          </div>
        </div>
        )}
      </div>

      {/* Three figures the filters answer, and the two controls that change
          what is counted, on one line. */}
      {/* Three figures across the card rather than huddled at its left end.
          Dividers between them because they are three separate measurements of
          the same set, not a sentence; and on a phone they stack, where three
          abreast would each be too narrow to read. */}
      <div className={CARD + ' overflow-hidden grid grid-cols-3 divide-x divide-slate-200'}>
        {/* All three describe the items on screen, not the whole master, so
            none of them can be called "total": with the no-history toggle off
            that word sat over 17 while the store holds 2,785. Each says what
            it counts and carries the basis on hover. */}
        {[{ icon: 'box', tint: 'bg-indigo-50 text-indigo-600', label: 'Items shown',
            value: filteredItems.length.toLocaleString('en-IN'),
            hint: 'Items left by the search, the filters and the no-history toggle' },
          { icon: 'wallet', tint: 'bg-emerald-50 text-emerald-600', label: 'Stock value',
            value: formatPaise(totalValue),
            hint: 'Quantity on hand multiplied by each item’s master rate' },
          { icon: 'cart', tint: 'bg-rose-50 text-rose-600', label: dateRangeLabel ? 'Spend, in range' : 'Spend, all time',
            value: formatPaise(totalSpendFiltered),
            hint: dateRangeLabel ? 'Every purchase recorded against these items, ' + dateRangeLabel : 'Every purchase ever recorded against these items' }].map(function (st) {
          return (
            <div key={st.label} title={st.hint} className="min-w-0 flex items-center gap-3 px-3 @2xl:px-4 py-3 @2xl:py-3.5">
              <span className={'shrink-0 w-10 h-10 rounded-xl hidden @2xl:inline-flex items-center justify-center ' + st.tint}>
                <Icon name={st.icon} size={18} />
              </span>
              <span className="min-w-0">
                <span className="block text-[9.5px] @2xl:text-[11px] font-bold uppercase tracking-[0.06em] @2xl:tracking-[0.08em] text-slate-500 leading-tight">{st.label}</span>
                <span data-notranslate className="block mt-1 font-display text-[14px] @2xl:text-[19px] font-bold text-slate-900 tabular-nums leading-none tracking-[-0.015em] truncate">
                  {st.value}
                </span>
              </span>
            </div>
          )
        })}
      </div>

      {/* One line: how many items are shown, the no-history toggle as a chip
          beside it, and the sort pushed to the right end. */}
      <div className="flex flex-nowrap items-center gap-2 min-w-0">
        <p className="shrink-0 text-[12.5px] font-semibold text-slate-600 whitespace-nowrap">
          <span data-notranslate className="font-bold text-slate-900">{filteredItems.length.toLocaleString('en-IN')}</span>
          {' '}item{filteredItems.length === 1 ? '' : 's'}
        </p>

        {(showNoHistory || hiddenNoHistory > 0) && (
          <label className={'shrink-0 inline-flex items-center gap-1.5 h-8 px-2.5 @lg:px-3 rounded-full border text-[12px] font-semibold whitespace-nowrap cursor-pointer transition-colors ' +
            (showNoHistory ? 'border-indigo-300 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50')}>
            <input type="checkbox" checked={showNoHistory}
              onChange={function () { setShowNoHistory(function (v) { return !v }) }}
              className="w-3.5 h-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500/30" />
            <span className="@lg:hidden">No history</span>
            <span className="hidden @lg:inline">Show items with no purchase history</span>
          </label>
        )}

        <div className="ml-auto min-w-0 flex items-center gap-2">
          <span className="hidden @lg:inline text-[11px] font-bold uppercase tracking-[0.08em] text-slate-500">Sort by</span>
          <SmartSelect value={sortBy} onChange={function (e) { setSortBy(e.target.value) }} aria-label="Sort by"
            style={{ fontSize: '13px' }}
            className="w-[8.5rem] @lg:w-auto min-w-0 h-8 pl-2.5 pr-7 rounded-full border border-slate-300 bg-white text-[12.5px] font-bold text-slate-700 truncate focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20">
            <option value="name">Name A–Z</option>
            <option value="value_desc">Value: high → low</option>
            <option value="value_asc">Value: low → high</option>
            <option value="rate_desc">Avg rate paid: high → low</option>
            <option value="rate_asc">Avg rate paid: low → high</option>
          </SmartSelect>
        </div>
      </div>

      {/* One table rather than a stack of cards: every field the list is
          searched and filtered by gets a column of its own, so a reader can
          run an eye down "who did we buy this from" without reading a
          sentence on each row to find it. Below the table's own width the
          panel scrolls sideways — squeezing nine columns into a phone would
          make all nine unreadable. */}
      <div ref={listRef} className="scroll-mt-4">
      {/* Narrow screens: one card per item — picture, name, recent vendor,
          the three figures and the last three rates — rather than the
          1,050px table scrolled sideways. */}
      <div className="@3xl:hidden space-y-2">
        {pagedItems.map(function (item) {
          var a = aggregateItem(item)
          var value = (item.live_qty || 0) * (item.rate_paise || 0)
          return (
            <button key={item._key} type="button" onClick={function () { setSelectedItem(item) }}
              className={CARD + ' w-full text-left p-3 hover:border-indigo-300 active:bg-indigo-50/40 transition-colors'}>
              <div className="flex items-start gap-3">
                <span className="shrink-0 w-11 h-11 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden inline-flex items-center justify-center">
                  {item.img
                    ? <img src={item.img} alt="" loading="lazy" className="w-full h-full object-cover" />
                    : <Icon name={itemIcon(item.name, item.cat, item.subcat)} size={18} className="text-slate-400" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-display text-[13.5px] font-bold text-slate-900 leading-snug line-clamp-2">{item.name}</span>
                  <span className="mt-0.5 block text-[11.5px] text-slate-500 truncate">
                    {a.vendors.length === 0 ? 'No vendor yet' : a.vendors[0] + (a.vendors.length > 1 ? ' +' + (a.vendors.length - 1) : '')}
                  </span>
                </span>
              </div>
              <span className="mt-2.5 grid grid-cols-3 gap-px rounded-lg overflow-hidden bg-slate-200 text-center">
                {[['Qty', fmtQtyUnit(item.live_qty, item.unit)], ['Rate', item.rate_paise > 0 ? formatPaise(item.rate_paise) : '—'], ['Value', value > 0 ? formatPaise(value) : '—']].map(function (f) {
                  return (
                    <span key={f[0]} className="bg-slate-50 px-1.5 py-1.5 min-w-0">
                      <span className="block text-[9.5px] font-bold uppercase tracking-[0.06em] text-slate-400">{f[0]}</span>
                      <span data-notranslate className="block text-[12.5px] font-bold text-slate-900 tabular-nums truncate">{f[1]}</span>
                    </span>
                  )
                })}
              </span>
              <span className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1">
                <span className="text-[10px] font-bold uppercase tracking-[0.06em] text-slate-400 mr-0.5">Last 3</span>
                {a.last3.length === 0 ? (
                  <span className="text-[11.5px] font-semibold text-slate-400">No purchase history</span>
                ) : (
                  a.last3.slice().reverse().map(function (h, idx, arr) {
                    var isNewest = idx === arr.length - 1
                    return (
                      <span key={idx} className="inline-flex items-center gap-1">
                        {idx > 0 && <span aria-hidden="true" className="text-slate-300">→</span>}
                        <span data-notranslate className={'text-[12px] tabular-nums ' + (isNewest ? 'font-bold text-slate-900' : 'font-semibold text-slate-500')}>
                          {formatPaise(h.rate_paise || 0)}
                        </span>
                        <TrendIcon trend={h._trend} prev={h._prev_rate} />
                      </span>
                    )
                  })
                )}
              </span>
            </button>
          )
        })}
        {pagedItems.length === 0 && (
          <div className={CARD + ' px-4 py-12 text-center'}>
            <Icon name="box" size={26} className="mx-auto text-slate-300" />
            <p className="mt-2 text-[13px] font-bold text-slate-600">No items match your filters</p>
            <p className="mt-0.5 text-[12px] font-medium text-slate-400">Clear a filter, or search for something else.</p>
          </div>
        )}
      </div>

      <div className={CARD + ' overflow-hidden hidden @3xl:block'}>
        <div className="overflow-x-auto ambria-thin-scroll">
          <div className="min-w-[1050px]">
            <div className={GRID + ' px-4 py-2.5 bg-slate-50 border-b border-slate-200 ' + COL_HEAD}>
              <span className="col-span-2">Item</span>
              <span>Recent vendor</span>
              <span className="text-center">Qty</span>
              <span className="text-center">Rate</span>
              <span className="text-center">Value</span>
              <span className="border-l border-slate-200 pl-3.5 -my-2.5 py-2.5">Last 3 rates</span>
            </div>

            <div className="divide-y divide-slate-100">
              {pagedItems.map(function (item) {
                var a = aggregateItem(item)
                var value = (item.live_qty || 0) * (item.rate_paise || 0)
                return (
                  <div key={item._key} role="button" tabIndex={0}
                    onClick={function () { setSelectedItem(item) }}
                    onKeyDown={function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setSelectedItem(item) } }}
                    className={GRID + ' px-4 py-2.5 cursor-pointer hover:bg-indigo-50/40 transition-colors'}>

                    {/* The picture is how a storeman recognises a thing; the
                        code in the next column is how the system does — and
                        where there is no photograph, a tile drawn from what the
                        item says it is rather than the same grey box on every
                        row. */}
                    {/* One neutral tile for every item without a photograph.
                        A colour hashed from the name made the first column a
                        different pastel on every row, which is a lot of paint
                        spent on "there is no picture". The glyph still says
                        what kind of thing it is. */}
                    <span className="w-10 h-10 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden inline-flex items-center justify-center">
                      {item.img
                        ? <img src={item.img} alt="" loading="lazy" className="w-full h-full object-cover" />
                        : <Icon name={itemIcon(item.name, item.cat, item.subcat)} size={17} className="text-slate-400" />}
                    </span>
                    <span className="min-w-0 font-display text-[13px] font-bold text-slate-900 leading-snug truncate">
                      {item.name}
                    </span>

                    <span className="min-w-0 flex items-baseline gap-1.5">
                      {a.vendors.length === 0
                        ? <span className="text-[12px] text-slate-300">{'—'}</span>
                        : (
                          <>
                            <span className="min-w-0 text-[12px] font-semibold text-slate-700 truncate">{a.vendors[0]}</span>
                            {a.vendors.length > 1 && (
                              <span data-notranslate title={a.vendors.join(', ')}
                                className="shrink-0 text-[10.5px] font-bold text-slate-400">+{a.vendors.length - 1}</span>
                            )}
                          </>
                        )}
                    </span>

                    <span data-notranslate className="text-center text-[13px] font-bold text-slate-900 tabular-nums whitespace-nowrap">
                      {fmtQtyUnit(item.live_qty, item.unit)}
                    </span>
                    <span data-notranslate className="text-center text-[13px] font-bold text-slate-900 tabular-nums">
                      {item.rate_paise > 0 ? formatPaise(item.rate_paise) : '—'}
                    </span>
                    <span data-notranslate className="text-center text-[13px] font-bold text-slate-900 tabular-nums">
                      {value > 0 ? formatPaise(value) : '—'}
                    </span>

                    {/* Three points instead of one — a single "last price"
                        can't say whether it's been climbing or just blipped
                        once. Oldest to newest, left to right, so the reading
                        direction matches the direction of time; the newest
                        (right-most) is the one that matches the Rate column
                        a few cells over, so it's the one left bold. */}
                    <span className="min-w-0 flex flex-nowrap items-center gap-1.5 whitespace-nowrap self-stretch border-l border-slate-100 pl-3.5 -my-2.5 py-2.5">
                      {a.last3.length === 0 ? (
                        <span className="text-[11.5px] font-semibold text-slate-400">No purchase history</span>
                      ) : (
                        a.last3.slice().reverse().map(function (h, idx, arr) {
                          var isNewest = idx === arr.length - 1
                          return (
                            <span key={idx} className="inline-flex items-center gap-1">
                              {idx > 0 && <span aria-hidden="true" className="text-slate-300">→</span>}
                              <span data-notranslate
                                title={(h.txn_date ? formatDate(h.txn_date) : '') + (h.vendor_name ? ' · ' + h.vendor_name : '')}
                                className={'text-[12.5px] tabular-nums ' + (isNewest ? 'font-bold text-slate-900' : 'font-semibold text-slate-500')}>
                                {formatPaise(h.rate_paise || 0)}
                              </span>
                              <TrendIcon trend={h._trend} prev={h._prev_rate} />
                            </span>
                          )
                        })
                      )}
                    </span>
                  </div>
                )
              })}
            </div>

            {pagedItems.length === 0 && (
              <div className="px-4 py-16 text-center">
                <Icon name="box" size={26} className="mx-auto text-slate-300" />
                <p className="mt-2 text-[13px] font-bold text-slate-600">No items match your filters</p>
                <p className="mt-0.5 text-[12px] font-medium text-slate-400">Clear a filter, or search for something else.</p>
              </div>
            )}
          </div>
        </div>
      </div>
      </div>

      {sortedItems.length > 0 && (
        <div className={CARD + ' flex flex-wrap items-center justify-between gap-3 px-4 py-2.5'}>
          <p className="text-[12px] font-semibold text-slate-500" data-notranslate>
            Showing {firstShown}–{lastShown} of {sortedItems.length} item{sortedItems.length === 1 ? '' : 's'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {totalPages > 1 && (
              <div className="flex items-center gap-1">
                <button type="button" disabled={pageNow === 0} onClick={function () { goPage(pageNow - 1) }}
                  aria-label="Previous page"
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} className="rotate-180" />
                </button>
                {pageButtons.map(function (b, i) {
                  if (b === '…') return <span key={'g' + i} className="px-1 text-[12px] font-bold text-slate-300">…</span>
                  return (
                    <button key={b} type="button" onClick={function () { goPage(b) }}
                      className={'min-w-8 h-8 px-2 rounded-lg text-[12px] font-bold tabular-nums transition-colors ' +
                        (b === pageNow ? 'bg-indigo-600 text-white' : 'border border-slate-300 bg-white text-slate-600 hover:bg-slate-100')}
                      data-notranslate>{b + 1}</button>
                  )
                })}
                <button type="button" disabled={pageNow >= totalPages - 1} onClick={function () { goPage(pageNow + 1) }}
                  aria-label="Next page"
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} />
                </button>
              </div>
            )}
            {/* Changing the page size already resets to page one; without
                the scroll you were left at the foot of a list that had just
                grown or shrunk under you. */}
            <SmartSelect value={pageSize}
              onChange={function (e) { setPageSize(Number(e.target.value)); scrollToTopOf(listRef.current) }}
              aria-label="Rows per page"
              style={{ fontSize: '13px' }}
              className="h-8 px-2 rounded-lg border border-slate-300 bg-white text-[12px] font-bold text-slate-700 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20">
              {PAGE_SIZES.map(function (n) { return <option key={n} value={n}>{n} / page</option> })}
            </SmartSelect>
          </div>
        </div>
      )}

    </div>
  )
}

export default InventoryLedger