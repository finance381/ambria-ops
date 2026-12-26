import { useState, useEffect, useMemo, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import { formatDate, formatDateTime, formatPoints, parseAmountQuery } from '../../lib/format'
import { APPROVAL_STATUS_COLORS, APPROVAL_STATUS_LABELS } from '../../lib/constants'
import FilterDropdown from '../../components/ui/FilterDropdown'
import EventDatePicker from '../../components/ui/EventDatePicker'
import { registerPdfFont } from '../../lib/pdfFont'
import { openOrSharePdf } from '../../lib/pdfOutput'
import { fmtAmt, plainParticularsLines, plainDateLines, makeStatementCellHooks } from '../../lib/pdfStatementTable'
import { useReferenceData } from '../../lib/referenceData.jsx'
import { deptInk, STATUS_RAIL } from '../../lib/ui'
import Icon from '../../components/ui/Icon'
import SearchField from '../../components/ui/SearchField'
import CheckedStamp from '../../components/ui/CheckedStamp'
import EnteredMark from '../../components/ui/EnteredMark'
import DescriptionNote from '../../components/ui/DescriptionNote'
import { hasPerm } from '../../lib/permissions'

function byName(a, b) { return (a.name || '').localeCompare(b.name || '') }

// A numeric search term should still find the expense by description (a
// bill/invoice number quoted there) as well as by its exact amount — an
// amount-only match would silently stop finding "4521" in the text the
// moment it also parsed as ₹4,521. PostgREST reads or=() as a comma-
// separated list, so the same characters .ilike() escapes on its own
// (`,()"\`) are stripped here before building the raw filter string.
function applyExpenseSearch(query, search, amt) {
  if (amt == null) return query.ilike('description', '%' + search + '%')
  var safe = String(search).replace(/[,()"\\]/g, ' ').trim()
  return query.or('description.ilike.%' + safe + '%,amount_paise.eq.' + Math.round(amt * 100))
}

// 'YYYY-MM-DD' -> the next calendar day, same format — used to turn a single
// picked date into a [day, next day) bound against a timestamptz column.
function nextDay(dateStr) {
  var d = new Date(dateStr + 'T00:00:00')
  d.setDate(d.getDate() + 1)
  return d.toISOString().split('T')[0]
}

var PAGE_SIZE = 20



// vendorMap (optional) resolves lookup-type extra fields sourced from vendors
// (e.g. a "Vendor Name" field on a repair sub-type) into a readable name —
// without it, lookup fields are skipped entirely, same as before.
function extraFieldChips(exp, vendorMap) {
  var meta = exp.metadata || {}
  var typeFields = (exp.expense_types && exp.expense_types.extra_fields) || []
  var subFields = (exp.expense_sub_types && exp.expense_sub_types.extra_fields) || []
  var chips = []
  typeFields.concat(subFields).forEach(function (f) {
    if (!f || !f.key) return
    if (f.type === 'lookup') {
      if (f.source !== 'vendors' || !vendorMap) return
      var vId = meta[f.key]
      if (vId == null || vId === '') return
      var vName = vendorMap[String(vId)]
      if (!vName) return
      chips.push({ label: f.label || f.key, value: vName })
      return
    }
    var v = meta[f.key]
    if (v == null || v === '') return
    chips.push({ label: f.label || f.key, value: String(v) })
  })
  return chips
}

// Filter state cache — survives mount/unmount within a tab session.
// Cleared on hard refresh. Not persisted to storage on purpose.
var _savedFilters = {
  status: '', from: '', to: '', ackDate: '', search: '', filtersOpen: false,
  dept: '', expType: '', expSubType: '', venue: '', user: '', amountMin: '', amountMax: ''
}

// The last list shown, per filter set -- coming back to this screen (after
// opening an expense, or switching tabs) paints it at once instead of a blank
// "Loading..." while the same page is fetched again; the fresh fetch still
// runs and replaces it quietly.
var _listCache = { key: null, rows: [], hasMore: false, total: 0, count: 0 }

// Everyone's names, asked once per session. The list used to wait for its
// page and only then ask get_profile_names for that page's people -- a second
// round trip on every load. This one starts with the page instead, and the
// per-page call is left only for someone it doesn't know.
var _namesPromise = null
function allProfileNames() {
  if (!_namesPromise) {
    _namesPromise = supabase.rpc('fn_profile_names').then(function (res) {
      if (res.error) { _namesPromise = null; return [] }
      return res.data || []
    })
  }
  return _namesPromise
}

function AllExpenses({ onBack, onOpenDetail, embedded, scopeDeptIds, glass, profile, isAdmin, onOpenOrderingSheet }) {
  var canMarkChecked = hasPerm(profile?.permsNew, 'finance.wallet.mark_checked')
  var canMarkEntered = hasPerm(profile?.permsNew, 'finance.wallet.mark_entered')
  var canExportAll = hasPerm(profile?.permsNew, 'exports.expenses_all')
  var [checkingExpId, setCheckingExpId] = useState(null)
  var [enteringExpId, setEnteringExpId] = useState(null)
  // Which cards have their allocation/payment breakdown expanded — collapsed
  // by default so a long list of purchases doesn't take a screen each.
  var [expandedIds, setExpandedIds] = useState({})
  function toggleExpanded(id, ev) {
    if (ev) ev.stopPropagation()
    setExpandedIds(function (prev) { var next = Object.assign({}, prev); next[id] = !next[id]; return next })
  }
  var [allExps, setAllExps] = useState(function () { return _listCache.rows })
  var [allExpHasMore, setAllExpHasMore] = useState(function () { return _listCache.hasMore })
  var [allExpStatus, setAllExpStatus] = useState(function () { return _savedFilters.status })
  var [allExpFrom, setAllExpFrom] = useState(function () { return _savedFilters.from })
  var [allExpTo, setAllExpTo] = useState(function () { return _savedFilters.to })
  // Only meaningful while allExpStatus === 'acknowledged' — filters by the day
  // an expense was acknowledged (acknowledged_at), not its expense_date.
  var [ackDateFilter, setAckDateFilter] = useState(function () { return _savedFilters.ackDate })
  var [allExpSearch, setAllExpSearch] = useState(function () { return _savedFilters.search })
  var [allExpSearchD, setAllExpSearchD] = useState(function () { return _savedFilters.search })
  var [allExpLoading, setAllExpLoading] = useState(false)
  var [allExpLoadingMore, setAllExpLoadingMore] = useState(false)
  var [allExpFullTotal, setAllExpFullTotal] = useState(function () { return _listCache.total })
  var [allExpFullCount, setAllExpFullCount] = useState(function () { return _listCache.count })
  var [pdfBusy, setPdfBusy] = useState(false)
  // Filter panel state
  var [filtersOpen, setFiltersOpen] = useState(function () { return _savedFilters.filtersOpen })
  var [deptFilter, setDeptFilter] = useState(function () { return _savedFilters.dept })
  var [expTypeFilter, setExpTypeFilter] = useState(function () { return _savedFilters.expType })
  var [expSubTypeFilter, setExpSubTypeFilter] = useState(function () { return _savedFilters.expSubType })
  var [venueFilter, setVenueFilter] = useState(function () { return _savedFilters.venue })
  var [userFilter, setUserFilter] = useState(function () { return _savedFilters.user })
  var [amountMin, setAmountMin] = useState(function () { return _savedFilters.amountMin })
  var [amountMax, setAmountMax] = useState(function () { return _savedFilters.amountMax })

  // Filter lookups
  var [deptOptions, setDeptOptions] = useState([])
  var [userOptions, setUserOptions] = useState([])
  var refData = useReferenceData()

  // Gate mirrors ExpenseDetail.jsx's canOpenOrderingSheet exactly -- this is
  // the "All" view, the one approvers/store staff actually land on, so it
  // needs the same gate repeated here rather than only on the detail modal.
  // Reads the sub-type's own ordering_sheet_enabled flag off refData's full
  // (select('*')) expenseSubTypes cache -- not the embedded
  // exp.expense_sub_types relation, which doesn't carry that column.
  var canSeeOrderingSheetButton = !!onOpenOrderingSheet && hasPerm(profile?.permsNew, 'procurement.ordering_sheets')
  var orderingSheetEnabledSubTypeIds = useMemo(function () {
    var ids = {}
    ;(refData.expenseSubTypes || []).forEach(function (s) { if (s.ordering_sheet_enabled) ids[s.id] = true })
    return ids
  }, [refData.expenseSubTypes])
  // Whether a sheet already exists per expense (Create vs Open label) --
  // batched per page load rather than once per card, same spirit as the
  // _enteredByName/_checkedByName maps built in loadAllExps below.
  var [orderingSheetExistsMap, setOrderingSheetExistsMap] = useState({})
  useEffect(function () {
    if (!canSeeOrderingSheetButton) return
    var eligibleIds = allExps
      .filter(function (exp) { return !exp.deleted_at && orderingSheetEnabledSubTypeIds[exp.expense_sub_type_id] })
      .map(function (exp) { return exp.id })
      .filter(function (id) { return !(id in orderingSheetExistsMap) })
    if (eligibleIds.length === 0) return
    var cancelled = false
    supabase.from('ordering_sheets').select('expense_id').in('expense_id', eligibleIds).then(function (res) {
      if (cancelled) return
      var existing = {}
      ;(res.data || []).forEach(function (r) { existing[r.expense_id] = true })
      setOrderingSheetExistsMap(function (prev) {
        var next = Object.assign({}, prev)
        eligibleIds.forEach(function (id) { next[id] = !!existing[id] })
        return next
      })
    })
    return function () { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allExps, canSeeOrderingSheetButton, orderingSheetEnabledSubTypeIds])

  var expTypeOptions = useMemo(function () {
    return refData.expenseTypes.filter(function (t) { return t.active }).slice().sort(byName)
  }, [refData.expenseTypes])
  var expSubTypeOptions = useMemo(function () {
    return refData.expenseSubTypes.filter(function (t) { return t.active }).slice().sort(byName)
  }, [refData.expenseSubTypes])
  var venueOptions = useMemo(function () {
    return refData.venues.filter(function (v) { return v.active }).slice().sort(byName)
  }, [refData.venues])
  var expTypeMap = useMemo(function () {
    var m = {}; expTypeOptions.forEach(function (t) { m[t.id] = t.name }); return m
  }, [expTypeOptions])
  var expSubTypeMap = useMemo(function () {
    var m = {}; expSubTypeOptions.forEach(function (s) { m[s.id] = s.name }); return m
  }, [expSubTypeOptions])
  var venueMap = useMemo(function () {
    var m = {}; venueOptions.forEach(function (v) { m[v.id] = v.code || v.name }); return m
  }, [venueOptions])

  // Clearing the box shows the full list straight away; typing still waits
  // 400ms so each keystroke doesn't fire its own query.
  useEffect(function () {
    if (!allExpSearch) { setAllExpSearchD(''); return }
    var timer = setTimeout(function () { setAllExpSearchD(allExpSearch) }, 400)
    return function () { clearTimeout(timer) }
  }, [allExpSearch])

  // Keeps the cached list in step with edits made on it (Checked/Entered
  // toggles, Load more), so coming back never paints an older state first.
  useEffect(function () {
    if (_listCache.key && !allExpLoading) { _listCache.rows = allExps; _listCache.hasMore = allExpHasMore }
  }, [allExps, allExpHasMore, allExpLoading])

  // Every fresh load takes a number; a response that comes back after a newer
  // load has started is dropped. Without it a slow search ("moti") finishing
  // after the box was cleared overwrote the full list with its results.
  var loadSeqRef = useRef(0)

  // Persist every filter change to the module-level cache so re-mount (after opening a detail) restores state.
  useEffect(function () {
    _savedFilters = {
      status: allExpStatus, from: allExpFrom, to: allExpTo, ackDate: ackDateFilter, search: allExpSearch, filtersOpen: filtersOpen,
      dept: deptFilter, expType: expTypeFilter, expSubType: expSubTypeFilter, venue: venueFilter,
      user: userFilter, amountMin: amountMin, amountMax: amountMax
    }
  }, [allExpStatus, allExpFrom, allExpTo, ackDateFilter, allExpSearch, filtersOpen, deptFilter, expTypeFilter, expSubTypeFilter, venueFilter, userFilter, amountMin, amountMax])

  useEffect(function () {
    // fn_profile_names, not a direct select -- RLS on profiles only lets a
    // user read their own row, and this filter needs everyone.
    Promise.all([
      supabase.from('departments').select('id, name').eq('active', true).order('name'),
      allProfileNames(),
    ]).then(function (res) {
      setDeptOptions(res[0].data || [])
      setUserOptions((res[1] || []).slice().sort(function (a, b) { return (a.name || '').localeCompare(b.name || '') }))
    })
  }, [])

  useEffect(function () {
    loadAllExps(false)
  }, [allExpStatus, allExpFrom, allExpTo, ackDateFilter, allExpSearchD, deptFilter, expTypeFilter, expSubTypeFilter, venueFilter, userFilter, amountMin, amountMax, (scopeDeptIds || []).join(',')])

  // Same filters as the page fetch, but every matching row's amount (no
  // pagination) for the "N of M · total" line.
  function buildTotalQuery() {
    var hasScope = scopeDeptIds && scopeDeptIds.length > 0
    var hasAllocFilter = !!(deptFilter || expTypeFilter || expSubTypeFilter || venueFilter) || hasScope
    var totalQuery = supabase.from('expenses')
      .select('amount_paise, deduction_type, status' + (hasAllocFilter ? ', expense_allocations!inner(id)' : ''), { count: 'exact' })
    if (allExpStatus === 'deleted') totalQuery = totalQuery.not('deleted_at', 'is', null)
    else if (allExpStatus) totalQuery = totalQuery.eq('status', allExpStatus).is('deleted_at', null)
    if (allExpFrom) totalQuery = totalQuery.gte('expense_date', allExpFrom)
    if (allExpTo) totalQuery = totalQuery.lte('expense_date', allExpTo)
    if (allExpStatus === 'acknowledged' && ackDateFilter) {
      totalQuery = totalQuery.gte('acknowledged_at', ackDateFilter).lt('acknowledged_at', nextDay(ackDateFilter))
    }
    if (allExpSearchD) totalQuery = applyExpenseSearch(totalQuery, allExpSearchD, parseAmountQuery(allExpSearchD))
    if (userFilter) totalQuery = totalQuery.eq('user_id', userFilter)
    if (deptFilter) totalQuery = totalQuery.eq('expense_allocations.department_id', Number(deptFilter))
    if (expTypeFilter) totalQuery = totalQuery.eq('expense_allocations.expense_type_id', Number(expTypeFilter))
    if (expSubTypeFilter) totalQuery = totalQuery.eq('expense_allocations.expense_sub_type_id', Number(expSubTypeFilter))
    if (venueFilter) totalQuery = totalQuery.eq('expense_allocations.venue_id', Number(venueFilter))
    if (hasScope) totalQuery = totalQuery.in('expense_allocations.department_id', scopeDeptIds)
    if (amountMin) totalQuery = totalQuery.gte('amount_paise', Math.round(Number(amountMin) * 100))
    if (amountMax) totalQuery = totalQuery.lte('amount_paise', Math.round(Number(amountMax) * 100))
    return totalQuery
  }

  async function loadAllExps(append) {
    var seq = append ? loadSeqRef.current : ++loadSeqRef.current
    function stale() { return seq !== loadSeqRef.current }
    var offset = append ? allExps.length : 0
    var cacheKey = JSON.stringify([allExpStatus, allExpFrom, allExpTo, ackDateFilter, allExpSearchD, deptFilter, expTypeFilter, expSubTypeFilter, venueFilter, userFilter, amountMin, amountMax, (scopeDeptIds || []).join(',')])
    var namesP = allProfileNames()
    if (append) setAllExpLoadingMore(true)
    else if (_listCache.key === cacheKey && _listCache.rows.length > 0) {
      // Same filters as the list already on screen: keep it, refresh quietly.
      setAllExps(_listCache.rows); setAllExpHasMore(_listCache.hasMore)
      setAllExpFullTotal(_listCache.total); setAllExpFullCount(_listCache.count)
    }
    else setAllExpLoading(true)

    var hasScope = scopeDeptIds && scopeDeptIds.length > 0
    var hasAllocFilter = !!(deptFilter || expTypeFilter || expSubTypeFilter || venueFilter) || hasScope
    var allocEmbed = hasAllocFilter
      ? 'expense_allocations!inner(department, department_id, venue_id, amount_paise, expense_type_id, expense_sub_type_id, remarks)'
      : 'expense_allocations(department, department_id, venue_id, amount_paise, expense_type_id, expense_sub_type_id, remarks)'

    var query = supabase.from('expenses')
      .select('id, user_id, batch_id, expense_type_id, expense_sub_type_id, amount_paise, tax_paise, description, status, expense_date, receipt_path, receipt_paths, created_at, rejection_reason, flag_reason, penalty_paise, penalized_at, penalized_by, reviewed_at, reviewed_by, acknowledged_at, acknowledged_by, deduction_type, vendor_name, travel_from, travel_to, travel_mode, metadata, event_id, deleted_at, delete_reason, deleted_by, checked_by, checked_at, tally_entered_by, tally_entered_at, payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise, cash_due_date, bank_due_date, expense_types(name, extra_fields), expense_sub_types(name, extra_fields), events(event_name, venue_name, function_date, pax), ' + allocEmbed)
      // id tiebreaker: batch-submitted expenses share one created_at, and
      // without it a later UPDATE (e.g. toggling checked_by) can shuffle ties
      // on the next fetch/page.
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + PAGE_SIZE)

    if (allExpStatus === 'deleted') {
      query = query.not('deleted_at', 'is', null)
    } else if (allExpStatus) {
      query = query.eq('status', allExpStatus).is('deleted_at', null)
    }
    if (allExpFrom) query = query.gte('expense_date', allExpFrom)
    if (allExpTo) query = query.lte('expense_date', allExpTo)
    if (allExpStatus === 'acknowledged' && ackDateFilter) {
      query = query.gte('acknowledged_at', ackDateFilter).lt('acknowledged_at', nextDay(ackDateFilter))
    }
    if (allExpSearchD) query = applyExpenseSearch(query, allExpSearchD, parseAmountQuery(allExpSearchD))
    if (userFilter) query = query.eq('user_id', userFilter)
    if (deptFilter) query = query.eq('expense_allocations.department_id', Number(deptFilter))
    if (expTypeFilter) query = query.eq('expense_allocations.expense_type_id', Number(expTypeFilter))
    if (expSubTypeFilter) query = query.eq('expense_allocations.expense_sub_type_id', Number(expSubTypeFilter))
    if (venueFilter) query = query.eq('expense_allocations.venue_id', Number(venueFilter))
    if (hasScope) query = query.in('expense_allocations.department_id', scopeDeptIds)
    if (amountMin) query = query.gte('amount_paise', Math.round(Number(amountMin) * 100))
    if (amountMax) query = query.lte('amount_paise', Math.round(Number(amountMax) * 100))

    var { data, error } = await query
    if (stale()) { if (append) setAllExpLoadingMore(false); return }
    if (error) { alert('Failed: ' + error.message); setAllExpLoading(false); setAllExpLoadingMore(false); return }

    var rows = data || []
    var hasMore = rows.length > PAGE_SIZE
    if (hasMore) rows = rows.slice(0, PAGE_SIZE)

    var aUserIds = []
    function pushId(id) { if (id && aUserIds.indexOf(id) === -1) aUserIds.push(id) }
    rows.forEach(function (r) {
      pushId(r.user_id)
      pushId(r.reviewed_by)
      pushId(r.acknowledged_by)
      pushId(r.penalized_by)
      pushId(r.deleted_by)
      pushId(r.tally_entered_by)
      pushId(r.checked_by)
    })
    var aMap = {}
    ;(await namesP).forEach(function (n) { aMap[n.id] = n.name })
    var unknownIds = aUserIds.filter(function (id) { return !(id in aMap) })
    if (unknownIds.length > 0) {
      var { data: aNames } = await supabase.rpc('get_profile_names', { p_ids: unknownIds })
      ;(aNames || []).forEach(function (n) { aMap[n.id] = n.name })
    }
    if (stale()) { if (append) setAllExpLoadingMore(false); return }
    rows = rows.map(function (r) {
      return Object.assign({}, r, {
        profiles: { name: aMap[r.user_id] || null },
        _reviewerName: aMap[r.reviewed_by] || null,
        _acknowledgerName: aMap[r.acknowledged_by] || null,
        _penalizerName: aMap[r.penalized_by] || null,
        _deleterName: aMap[r.deleted_by] || null,
        _enteredByName: aMap[r.tally_entered_by] || null,
        _checkedByName: aMap[r.checked_by] || null,
      })
    })
    if (append) {
      setAllExps(function (prev) { return prev.concat(rows) })
    } else {
      setAllExps(rows)
      _listCache = { key: cacheKey, rows: rows, hasMore: hasMore, total: _listCache.key === cacheKey ? _listCache.total : 0, count: _listCache.key === cacheKey ? _listCache.count : 0 }
    }
    setAllExpHasMore(hasMore)
    setAllExpLoading(false)
    setAllExpLoadingMore(false)

    // Full-match total across all filters (ignores pagination). Only on fresh loads.
    if (!append) {
      // Started only after the list is on screen: it pulls every matching
      // row's amount, and running it alongside the page fetch slowed the list.
      var totalRes = await buildTotalQuery()
      if (stale()) return
      if (!totalRes.error) {
        // A PO-return reversal row's amount_paise is stored POSITIVE (migration
        // 00275 — the amount_paise>0 CHECK constraint forced that; the real
        // netting lives in expense_allocations' negative rows instead). Summing
        // it straight here would count a return as more spend instead of less.
        // deduction_type isn't reserved for returns though — fn_deduct_expense
        // lets an admin type the same word into an ordinary deducted expense's
        // deduction_type (it's a free-text reason, offered back as a suggestion
        // once any PO return exists) — status !== 'deducted' is what actually
        // tells a real PO-return reversal (status stays 'recorded') apart from
        // that.
        var isReturn = function (r) { return r.deduction_type === 'return' && r.status !== 'deducted' }
        var full = (totalRes.data || []).reduce(function (s, r) { return s + (isReturn(r) ? -(r.amount_paise || 0) : (r.amount_paise || 0)) }, 0)
        setAllExpFullTotal(full)
        setAllExpFullCount(totalRes.count || 0)
        if (_listCache.key === cacheKey) { _listCache.total = full; _listCache.count = totalRes.count || 0 }
      }
    }
  }

  async function toggleExpenseCheck(exp) {
    if (checkingExpId) return
    setCheckingExpId(exp.id)
    var { data, error } = await supabase.rpc('fn_toggle_expense_check', { p_expense_id: exp.id })
    setCheckingExpId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowChecked = !!data
    setAllExps(function (prev) { return prev.map(function (x) {
      if (x.id !== exp.id) return x
      return Object.assign({}, x, {
        checked_by: nowChecked ? profile.id : null,
        checked_at: nowChecked ? new Date().toISOString() : null,
        _checkedByName: nowChecked ? profile.name : null,
      })
    }) })
  }

  async function toggleExpenseEntered(exp) {
    if (enteringExpId) return
    setEnteringExpId(exp.id)
    var { data, error } = await supabase.rpc('fn_toggle_expense_tally_entered', { p_expense_id: exp.id })
    setEnteringExpId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowEntered = !!data
    setAllExps(function (prev) { return prev.map(function (x) {
      if (x.id !== exp.id) return x
      return Object.assign({}, x, {
        tally_entered_by: nowEntered ? profile.id : null,
        tally_entered_at: nowEntered ? new Date().toISOString() : null,
        _enteredByName: nowEntered ? profile.name : null,
      })
    }) })
  }

  function exportAllExpCSV() {
    if (!allExps.length) return
    var headers = ['Date', 'User', 'Department', 'Type', 'Sub-Type', 'Amount (pts)', 'Description', 'Status']
    var rows = allExps.map(function (e) {
      var firstAlloc = (e.expense_allocations && e.expense_allocations[0]) || {}
      var deptName = firstAlloc.department || ''
      var typeName = firstAlloc.expense_type_id ? (expTypeMap[firstAlloc.expense_type_id] || '') : ''
      var subTypeName = firstAlloc.expense_sub_type_id ? (expSubTypeMap[firstAlloc.expense_sub_type_id] || '') : ''
      // Same PO-return sign flip as the totals/PDF above — a return row's
      // amount_paise is stored positive (00275) despite being money coming
      // back, and status !== 'deducted' is what tells it apart from an
      // ordinary deducted expense that happens to share the same free-typed
      // deduction_type (see loadAllExps' isReturn).
      var isReturnRow = e.deduction_type === 'return' && e.status !== 'deducted'
      return [
        e.expense_date || '',
        e.profiles?.name || '',
        deptName,
        typeName,
        subTypeName,
        e.amount_paise ? ((isReturnRow ? -1 : 1) * e.amount_paise / 100) : 0,
        (e.description || '').replace(/,/g, ';'),
        e.status || '',
      ].join(',')
    })
    var csv = '\uFEFF' + headers.join(',') + '\n' + rows.join('\n')
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'all_expenses_' + new Date().toISOString().split('T')[0] + '.csv'; a.click()
  }

  async function exportAllExpPDF() {
    if (pdfBusy) return
    if (!allExps.length && !allExpFullCount) return
    setPdfBusy(true)
    try {
      // ─ Fetch ALL matching rows across pagination ─
      var hasScope = scopeDeptIds && scopeDeptIds.length > 0
      var hasAllocFilter = !!(deptFilter || expTypeFilter || expSubTypeFilter || venueFilter) || hasScope
      var allocEmbed = hasAllocFilter
        ? 'expense_allocations!inner(department, department_id, venue_id, amount_paise, expense_type_id, expense_sub_type_id, remarks)'
        : 'expense_allocations(department, department_id, venue_id, amount_paise, expense_type_id, expense_sub_type_id, remarks)'
      var CHUNK = 1000
      var fromIdx = 0
      var fullRows = []
      while (true) {
        var q = supabase.from('expenses')
          .select('id, user_id, amount_paise, tax_paise, description, status, deduction_type, expense_date, created_at, deleted_at, deleted_by, delete_reason, payment_cash_paise, payment_credit_paise, vendor_name, metadata, expense_type_id, expense_sub_type_id, expense_types(name, extra_fields), expense_sub_types(name, extra_fields), ' + allocEmbed)
          .order('expense_date', { ascending: true, nullsFirst: false })
          .order('id', { ascending: true })
          .range(fromIdx, fromIdx + CHUNK - 1)
        if (allExpStatus === 'deleted') q = q.not('deleted_at', 'is', null)
        else if (allExpStatus) q = q.eq('status', allExpStatus).is('deleted_at', null)
        if (allExpFrom) q = q.gte('expense_date', allExpFrom)
        if (allExpTo) q = q.lte('expense_date', allExpTo)
        if (allExpStatus === 'acknowledged' && ackDateFilter) {
          q = q.gte('acknowledged_at', ackDateFilter).lt('acknowledged_at', nextDay(ackDateFilter))
        }
        if (allExpSearchD) q = applyExpenseSearch(q, allExpSearchD, parseAmountQuery(allExpSearchD))
        if (userFilter) q = q.eq('user_id', userFilter)
        if (deptFilter) q = q.eq('expense_allocations.department_id', Number(deptFilter))
        if (expTypeFilter) q = q.eq('expense_allocations.expense_type_id', Number(expTypeFilter))
        if (expSubTypeFilter) q = q.eq('expense_allocations.expense_sub_type_id', Number(expSubTypeFilter))
        if (venueFilter) q = q.eq('expense_allocations.venue_id', Number(venueFilter))
        if (hasScope) q = q.in('expense_allocations.department_id', scopeDeptIds)
        if (amountMin) q = q.gte('amount_paise', Math.round(Number(amountMin) * 100))
        if (amountMax) q = q.lte('amount_paise', Math.round(Number(amountMax) * 100))
        var { data: chunk, error: chunkErr } = await q
        if (chunkErr) throw new Error(chunkErr.message)
        if (!chunk || chunk.length === 0) break
        fullRows = fullRows.concat(chunk)
        if (chunk.length < CHUNK) break
        fromIdx += CHUNK
      }

      // ─ Fetch user names in one RPC ─
      var uIds = []
      fullRows.forEach(function (r) {
        if (r.user_id && uIds.indexOf(r.user_id) === -1) uIds.push(r.user_id)
        if (r.deleted_by && uIds.indexOf(r.deleted_by) === -1) uIds.push(r.deleted_by)
      })
      var nameMap = {}
      if (uIds.length > 0) {
        var { data: nm } = await supabase.rpc('get_profile_names', { p_ids: uIds })
        ;(nm || []).forEach(function (x) { nameMap[x.id] = x.name })
      }

      // ─ Fetch the actual delete-time refund for each deleted expense ─
      // walletExposure (payment_cash_paise, or the full amount with no
      // credit split) is what a FIRST delete refunds -- but
      // fn_refund_expense_debit (00194) actually refunds whatever is still
      // out of the wallet at delete time: every completed debit minus every
      // completed expense_refund credit already posted for it. Send back
      // (flag), Deduct and an edit-down all write that same credit type, so
      // an expense flagged (refunded in full) and then deleted refunds 0 a
      // second time, and one deducted or edited down before deletion only
      // refunds the remainder -- exposure alone would overstate both.
      // Reading the real wallet_transactions row sidesteps recomputing that
      // whole history: it's inserted in the same DB transaction as
      // deleted_at is set, so its created_at is byte-for-byte that same
      // value (one now() per transaction) -- an exact join key, not a
      // timestamp-proximity guess.
      var deletedIds = fullRows.filter(function (r) { return !!r.deleted_at }).map(function (r) { return String(r.id) })
      var refundRowsByExpId = {}
      if (deletedIds.length > 0) {
        var CHUNK_R = 500
        for (var ri = 0; ri < deletedIds.length; ri += CHUNK_R) {
          var idChunk = deletedIds.slice(ri, ri + CHUNK_R)
          var { data: rf } = await supabase.from('wallet_transactions')
            .select('reference_id, amount_paise, created_at')
            .eq('type', 'credit').eq('reference_type', 'expense_refund')
            .in('reference_id', idChunk)
          ;(rf || []).forEach(function (r) {
            if (!refundRowsByExpId[r.reference_id]) refundRowsByExpId[r.reference_id] = []
            refundRowsByExpId[r.reference_id].push(r)
          })
        }
      }

      // ─ Fetch vendor names for any lookup-type extra field sourced from vendors ─
      var vendorIds = []
      fullRows.forEach(function (r) {
        var meta = r.metadata || {}
        var typeFields = (r.expense_types && r.expense_types.extra_fields) || []
        var subFields = (r.expense_sub_types && r.expense_sub_types.extra_fields) || []
        typeFields.concat(subFields).forEach(function (f) {
          if (!f || f.type !== 'lookup' || f.source !== 'vendors') return
          var vId = meta[f.key]
          if (vId != null && vId !== '' && vendorIds.indexOf(vId) === -1) vendorIds.push(vId)
        })
      })
      var vendorMap = {}
      if (vendorIds.length > 0) {
        var { data: vRows } = await supabase.from('vendors').select('id, name').in('id', vendorIds)
        ;(vRows || []).forEach(function (v) { vendorMap[String(v.id)] = v.name })
      }

      // ─ Build PDF ─
      var jsPDFmod = await import('jspdf')
      var jsPDF = jsPDFmod.default || jsPDFmod.jsPDF
      var autoTableMod = await import('jspdf-autotable')
      var autoTable = autoTableMod.default || autoTableMod

      var doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' })
      var pageW = doc.internal.pageSize.getWidth()

      var fontOk = await registerPdfFont(doc)
      var FONT = fontOk ? 'NotoSans' : 'helvetica'

      doc.setFont(FONT, 'bold'); doc.setFontSize(14)
      doc.text('Expense Statement', 14, 15)
      doc.setFont(FONT, 'normal'); doc.setFontSize(9)
      doc.text('Generated: ' + new Date().toLocaleString('en-IN'), pageW - 14, 15, { align: 'right' })

      var fParts = []
      if (allExpFrom || allExpTo) fParts.push('Period: ' + (allExpFrom || '…') + ' to ' + (allExpTo || '…'))
      if (allExpStatus) fParts.push('Status: ' + allExpStatus)
      if (userFilter) {
        var u = userOptions.find(function (x) { return String(x.id) === String(userFilter) })
        fParts.push('User: ' + (u ? u.name : userFilter))
      }
      if (deptFilter) {
        var d = deptOptions.find(function (x) { return String(x.id) === String(deptFilter) })
        fParts.push('Dept: ' + (d ? d.name : deptFilter))
      }
      if (expTypeFilter) fParts.push('Type: ' + (expTypeMap[expTypeFilter] || expTypeFilter))
      if (expSubTypeFilter) fParts.push('Sub-Type: ' + (expSubTypeMap[expSubTypeFilter] || expSubTypeFilter))
      if (venueFilter) {
        var v = venueOptions.find(function (x) { return String(x.id) === String(venueFilter) })
        fParts.push('Venue: ' + (v ? v.name : venueFilter))
      }
      if (amountMin) fParts.push('Min: ₹' + amountMin)
      if (amountMax) fParts.push('Max: ₹' + amountMax)
      if (allExpSearch) fParts.push('Search: "' + allExpSearch + '"')

      doc.setFontSize(8); doc.setTextColor(80)
      if (fParts.length) {
        doc.text('Filters: ' + fParts.join('  ·  '), 14, 21, { maxWidth: pageW - 28 })
      } else {
        doc.text('Filters: none (all expenses)', 14, 21)
      }
      doc.setTextColor(0)

      var body = []
      var totalDebit = 0
      var totalCredit = 0

      // Parallel to `body` (one entry per real expense row, not the trailing
      // GRAND TOTAL/NET rows) — didDrawCell below reads these to hand-draw the
      // Date and Particulars cells instead of relying on autoTable's default
      // single-style text flow, so the Expense/Entered dates get their own
      // labeled zones and every allocation amount lands on one right edge
      // regardless of how long its label is.
      var dateMeta = []
      var particularsMeta = []

      fullRows.forEach(function (e) {
        // A soft-deleted expense used to collapse onto its OWN row: the
        // spend's own debit replaced by the refund credit, as if deleting an
        // expense turned it into a credit rather than also producing one.
        // That's one row standing in for two real, separately-dated events
        // -- the spend, and later, separately, its reversal. Below, the
        // expense keeps its own ordinary Debit row (the spend happened,
        // deleted or not) and, only when deleting it actually refunded the
        // wallet, a second Credit row is added for the deletion itself,
        // dated to when that refund posted rather than to the expense.
        //
        // status === 'deleted'/'rejected' with no deleted_at is a separate,
        // older convention this file already had (no soft-delete timestamp
        // to split a second row from) -- left exactly as it was.
        var legacyRefund = !e.deleted_at && (e.status === 'deleted' || e.status === 'rejected')
        // A PO-return reversal row (record_po_return, 00275) stores amount_paise
        // POSITIVE (a NOT NULL CHECK forces that) even though it's money coming
        // back, not spend — without this it fell straight into the Debit column
        // below like any ordinary expense. deduction_type isn't reserved for
        // returns though (fn_deduct_expense lets an admin free-type the same
        // word into an ordinary deducted expense) — status stays 'recorded' for
        // a real PO return and only ever becomes 'deducted' through that other
        // path, so that's what actually tells them apart.
        var isReturn = e.deduction_type === 'return' && e.status !== 'deducted'
        var amt = e.amount_paise || 0
        var debit = (legacyRefund || isReturn) ? 0 : amt
        var credit = legacyRefund ? amt : (isReturn ? amt : 0)
        totalDebit += debit
        totalCredit += credit

        // Header: parent expense type › sub-type
        var typeName = e.expense_types?.name || ''
        var subTypeName = e.expense_sub_types?.name || ''
        var head = typeName ? typeName + (subTypeName ? ' > ' + subTypeName : '') : 'Expense'

        var pLines = [{ kind: 'header', text: head }]
        if (e.description) pLines.push({ kind: 'desc', text: e.description.trim() })

        // Vendor + extra_field chips — a lookup-type extra field sourced from vendors
        // (e.g. a sub-type's own "Vendor Name" field) often names the very same
        // vendor as e.vendor_name, so skip any chip whose value just repeats it.
        var chipParts = []
        if (e.vendor_name) chipParts.push('Vendor: ' + e.vendor_name)
        var chips = extraFieldChips(e, vendorMap)
        chips.forEach(function (c) {
          if (e.vendor_name && c.value === e.vendor_name) return
          chipParts.push(c.label + ': ' + c.value)
        })
        if (chipParts.length) pLines.push({ kind: 'chip', text: chipParts.join('   ·   ') })

        // Per-allocation split
        var allocs = e.expense_allocations || []
        allocs.forEach(function (a) {
          var venue = a.venue_id ? venueMap[a.venue_id] : ''
          var dept = a.department || ''
          var aSubType = a.expense_sub_type_id ? (expSubTypeMap[a.expense_sub_type_id] || '') : ''
          var parts = []
          if (venue) parts.push('[' + venue + ']')
          if (dept) parts.push(dept)
          if (aSubType) parts.push('> ' + aSubType)
          var label = parts.join(' ') || '—'
          if (a.remarks) label = label + ' | ' + a.remarks
          pLines.push({ kind: 'alloc', text: label, amount: fmtAmt(a.amount_paise || 0) })
        })

        // Subtotal + GST
        if ((e.tax_paise || 0) > 0) {
          var subtotal = allocs.reduce(function (s, a) { return s + (a.amount_paise || 0) }, 0)
          pLines.push({ kind: 'foot', text: 'Subtotal ' + fmtAmt(subtotal) + '   GST', amount: fmtAmt(e.tax_paise) })
        }

        if (e.status && e.status !== 'recorded') pLines.push({ kind: 'status', text: e.status })
        // e.status doesn't change when an expense is deleted (deleted_at is
        // its own, separate marker) — without this, the expense's own row
        // reads as any ordinary live one, with nothing on it pointing at
        // the credit row now sitting just above it. Skipped when status is
        // already literally 'deleted' (the legacy, deleted_at-less path
        // just above), which already pushed the same word a line up.
        if (e.deleted_at && e.status !== 'deleted') pLines.push({ kind: 'status', text: 'deleted' })

        // The deletion's own row, printed above the expense it reverses
        // (pushed first — rows below are already in expense_date order, and
        // within one date this is simply earlier in iteration order). Only
        // when there was actually something to refund.
        if (!legacyRefund && e.deleted_at) {
          // The real delete-time refund, found by its exact join key
          // (see the fetch above) — falls back to the walletExposure
          // estimate only if that row can't be found for some reason
          // (shouldn't happen; kept as a safety net, not the normal path).
          var refundRow = (refundRowsByExpId[String(e.id)] || []).filter(function (r) { return r.created_at === e.deleted_at })[0]
          var exposure = refundRow ? (refundRow.amount_paise || 0)
            : ((e.payment_credit_paise || 0) > 0 ? (e.payment_cash_paise || 0) : amt)
          if (exposure > 0) {
            var delPLines = [{ kind: 'header', text: 'Deleted expense' }]
            delPLines.push({ kind: 'desc', text: 'Refund for #' + e.id + ' (' + fmtAmt(amt) + ' on ' + (e.expense_date ? formatDate(e.expense_date) : '—') + ')' })
            if (e.delete_reason) delPLines.push({ kind: 'chip', text: 'Reason: ' + e.delete_reason })
            if (e.deleted_by) delPLines.push({ kind: 'chip', text: 'By: ' + (nameMap[e.deleted_by] || '—') })
            particularsMeta.push(delPLines)
            var delDm = {
              top: formatDate(e.deleted_at),
              bottom: formatDateTime(e.deleted_at),
            }
            dateMeta.push(delDm)
            totalCredit += exposure
            body.push([
              plainDateLines(delDm, 'Entered '),
              '#' + e.id,
              nameMap[e.user_id] || '—',
              plainParticularsLines(delPLines).join('\n'),
              '',
              fmtAmt(exposure),
            ])
          }
        }

        particularsMeta.push(pLines)
        var dm = {
          top: e.expense_date ? formatDate(e.expense_date) : '—',
          bottom: e.created_at ? formatDateTime(e.created_at) : '',
        }
        dateMeta.push(dm)

        body.push([
          plainDateLines(dm, 'Entered '),
          '#' + e.id,
          nameMap[e.user_id] || '—',
          plainParticularsLines(pLines).join('\n'),
          debit ? fmtAmt(debit) : '',
          credit ? fmtAmt(credit) : '',
        ])
      })

      var net = totalDebit - totalCredit
      body.push([
        { content: 'GRAND TOTAL', colSpan: 4, styles: { halign: 'right', fontStyle: 'bold', fillColor: [230, 230, 230] } },
        { content: (totalDebit / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), styles: { halign: 'right', fontStyle: 'bold', fillColor: [230, 230, 230] } },
        { content: (totalCredit / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), styles: { halign: 'right', fontStyle: 'bold', fillColor: [230, 230, 230] } },
      ])
      body.push([
        { content: 'NET (Debit − Credit)', colSpan: 5, styles: { halign: 'right', fontStyle: 'bold', fillColor: [245, 245, 245] } },
        { content: '₹' + (net / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), styles: { halign: 'right', fontStyle: 'bold', fillColor: [245, 245, 245] } },
      ])

      var statementHooks = makeStatementCellHooks(doc, FONT, {
        dateCol: 0, particularsCol: 3, dateMeta: dateMeta, particularsMeta: particularsMeta,
        topLabel: 'EXPENSE', bottomLabel: 'ENTERED',
      })

      autoTable(doc, {
        startY: fParts.length ? 27 : 25,
        // columnStyles' halign only ever reaches body cells (jspdf-autotable applies
        // it exclusively to sectionName === 'body'), so the Debit/Credit headers need
        // their own per-cell halign here to land over the right-aligned figures below.
        head: [['Date', 'Voucher', 'User', 'Particulars',
          { content: 'Debit ₹', styles: { halign: 'right' } },
          { content: 'Credit ₹', styles: { halign: 'right' } }]],
        body: body,
        styles: { font: FONT, fontSize: 8, cellPadding: 1.5, overflow: 'linebreak', valign: 'top' },
        // No blanket halign here — each column's own halign below applies to its
        // header too, so "Debit ₹"/"Credit ₹" line up over their numbers instead
        // of sitting centered above right-aligned figures.
        headStyles: { font: FONT, fillColor: [50, 50, 50], textColor: 255, fontStyle: 'bold' },
        columnStyles: {
          0: { cellWidth: 30, fontSize: 7, halign: 'left' },
          1: { cellWidth: 16, halign: 'left' },
          2: { cellWidth: 30, halign: 'left' },
          3: { cellWidth: 'auto', halign: 'left' },
          4: { cellWidth: 26, halign: 'right' },
          5: { cellWidth: 26, halign: 'right' },
        },
        // bottom margin reserves real clearance before the page edge, so a
        // page breaks before content gets as close as didDrawPage's fixed-
        // position footer (see pdfStatementTable.js's 'tag' kind comment).
        margin: { left: 10, right: 10, bottom: 18 },
        // Date (0) and Particulars (3) are hand-drawn via the shared statement-table
        // hooks instead of relying on autoTable's own single-style text flow, so the
        // Expense/Entered dates get their own labeled zones and every allocation
        // amount lands on one right edge regardless of how long its label is.
        didParseCell: statementHooks.didParseCell,
        willDrawCell: statementHooks.willDrawCell,
        didDrawCell: statementHooks.didDrawCell,
        didDrawPage: function (data) {
          doc.setFontSize(7); doc.setTextColor(120)
          doc.text('Page ' + doc.internal.getCurrentPageInfo().pageNumber, pageW - 14, doc.internal.pageSize.getHeight() - 6, { align: 'right' })
          doc.setTextColor(0)
        },
      })

      await openOrSharePdf(doc, 'expenses_' + new Date().toISOString().split('T')[0] + '.pdf')
    } catch (err) {
      alert('PDF export failed: ' + (err.message || err))
    } finally {
      setPdfBusy(false)
    }
  }

  // Same deduction_type='return' sign flip as the full-period total above —
  // a PO-return reversal row's amount_paise is stored positive (00275).
  var allExpTotal = allExps.reduce(function (s, e) { return s + (e.deduction_type === 'return' && e.status !== 'deducted' ? -(e.amount_paise || 0) : (e.amount_paise || 0)) }, 0)

  return (
    <div className="space-y-4">
      {!embedded && (
        <div>
          <button onClick={onBack}
            className="text-sm text-indigo-600 font-medium hover:text-indigo-800 transition-colors mb-1">← Back to Expenses</button>
          <h2 className="text-lg font-bold text-slate-900">All Expenses</h2>
        </div>
      )}

      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none">
          <Icon name="search" size={15} />
        </span>
        <SearchField
          value={allExpSearch}
          onChange={function (v) { setAllExpSearch(v) }}
          placeholder="Search description or amount..."
          className="w-full"
        />
      </div>

      {(function () {
        var count = 0
        if (allExpStatus) count++
        if (allExpFrom) count++
        if (allExpTo) count++
        if (allExpStatus === 'acknowledged' && ackDateFilter) count++
        if (userFilter) count++
        if (deptFilter) count++
        if (expTypeFilter) count++
        if (expSubTypeFilter) count++
        if (venueFilter) count++
        if (amountMin) count++
        if (amountMax) count++
        function resetFilters() {
          setAllExpStatus(''); setAllExpFrom(''); setAllExpTo(''); setAckDateFilter('')
          setUserFilter(''); setDeptFilter(''); setExpTypeFilter(''); setExpSubTypeFilter(''); setVenueFilter('')
          setAmountMin(''); setAmountMax('')
        }
        // Types scoped to selected dept (dept-agnostic types always visible)
        var typesForDept = deptFilter
          ? expTypeOptions.filter(function (t) { return !t.department_id || String(t.department_id) === deptFilter })
          : expTypeOptions
        var subTypesForType = expTypeFilter
          ? expSubTypeOptions.filter(function (s) { return String(s.expense_type_id) === expTypeFilter })
          : []
        return (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="min-w-0 truncate text-[11.5px] text-slate-600">
                {!allExpLoading && allExps.length > 0 && (
                  <>
                    <span className="font-semibold text-slate-900 tabular-nums">
                      {allExps.length + (allExpFullCount > allExps.length ? ' of ' + allExpFullCount : '')}
                    </span>
                    <span className="mx-1.5 text-slate-300">·</span>
                    <span className="font-bold text-indigo-700 tabular-nums">{formatPoints(allExpFullTotal)}</span>
                  </>
                )}
              </p>
              <div className="flex items-center gap-2 shrink-0">
                {/* Two exports are errands, not decisions — a green pill and a
                    red pill once made them the brightest things on the page. */}
                {canExportAll && allExps.length > 0 && (
                  <>
                    <button onClick={exportAllExpCSV}
                      className="inline-flex items-center gap-1.5 h-9 px-2.5 text-[12px] font-semibold text-slate-600 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 active:scale-[0.98] transition-all">
                      <Icon name="download" size={14} />
                      CSV
                    </button>
                    <button onClick={exportAllExpPDF} disabled={pdfBusy}
                      className="inline-flex items-center gap-1.5 h-9 px-2.5 text-[12px] font-semibold text-slate-600 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 active:scale-[0.98] disabled:opacity-40 transition-all">
                      <Icon name={pdfBusy ? 'refresh' : 'fileText'} size={14} />
                      {pdfBusy ? 'Generating…' : 'PDF'}
                    </button>
                    <span aria-hidden="true" className="w-px h-5 bg-slate-200 mx-0.5" />
                  </>
                )}
                {count > 0 && (
                  <button onClick={resetFilters}
                    className="inline-flex items-center gap-1.5 h-9 px-2.5 text-[12px] font-semibold text-slate-600 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 active:scale-[0.98] transition-all">
                    <Icon name="close" size={13} />
                    Clear
                  </button>
                )}
                <button onClick={function () { setFiltersOpen(!filtersOpen) }}
                  className={"inline-flex items-center gap-1.5 h-9 px-3 text-[12px] font-semibold rounded-xl border transition-colors " + (filtersOpen ? "bg-indigo-50 border-indigo-300 text-indigo-700" : "bg-white border-slate-300 text-slate-600 hover:bg-slate-50")}>
                  <Icon name="filter" size={14} />
                  Filters
                  {count > 0 && <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-indigo-600 text-white text-[10px] font-bold tabular-nums">{count}</span>}
                  <Icon name={filtersOpen ? 'chevronUp' : 'chevronDown'} size={13} />
                </button>
              </div>
            </div>
            {filtersOpen && (
              <div className={(glass ? "ambria-glass-card" : "bg-white border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.05)]") + " rounded-2xl p-3 space-y-2.5"}>
                {/* Line 1: status, sized to its own label -- a three-by-two
                    grid stretched to the full panel width turned a word like
                    "Acknowledged" into a pill wide enough to read as empty
                    space around it. */}
                <div className="flex flex-wrap items-center gap-1.5 pb-2.5 border-b border-slate-100">
                  {['', 'recorded', 'acknowledged', 'flagged', 'deducted', 'deleted'].map(function (s) {
                    // Never trust the map for the visible text: a status with
                    // no entry used to render a chip with nothing in it.
                    var label = s ? (APPROVAL_STATUS_LABELS[s] || (s.charAt(0).toUpperCase() + s.slice(1))) : 'All'
                    return (
                      <button key={s} onClick={function () { setAllExpStatus(s === allExpStatus ? '' : s) }}
                        className={"h-8 px-3 whitespace-nowrap text-[11.5px] font-semibold rounded-full border transition-colors " +
                          (allExpStatus === s ? "bg-slate-900 border-slate-900 text-white" : "bg-white border-slate-300 text-slate-600 hover:bg-slate-50 hover:text-slate-900")}>
                        {label}
                      </button>
                    )
                  })}
                  {allExpStatus === 'acknowledged' && (
                    <div className="w-[160px]">
                      <EventDatePicker value={ackDateFilter} onChange={setAckDateFilter} collapsible includePast plain placeholder="Acknowledged on" />
                    </div>
                  )}
                </div>

                {/* Line 2: every other filter, one wrapping row -- each field
                    a fixed, content-sized width (the FilterDropdown/
                    EventDatePicker trigger underneath is itself w-full, so it
                    sizes to whatever its own wrapper gives it) instead of the
                    old flex-1/w-full stretch that filled the whole row. */}
                <div className="flex flex-wrap items-center gap-2">
                  {userOptions.length > 0 && (
                    <div className="w-[150px]">
                      <FilterDropdown value={userFilter} placeholder="All users" compact
                        options={userOptions.map(function (u) { return { label: u.name || '—', value: String(u.id) } })}
                        onChange={setUserFilter} />
                    </div>
                  )}
                  <div className="w-[160px]">
                    <FilterDropdown value={deptFilter} placeholder="All departments" compact
                      options={deptOptions.map(function (d) { return { label: d.name, value: String(d.id) } })}
                      onChange={function (v) { setDeptFilter(v); setExpTypeFilter(''); setExpSubTypeFilter('') }} />
                  </div>
                  <div className="w-[190px]">
                    <FilterDropdown value={expTypeFilter} placeholder="All types" compact
                      options={typesForDept.map(function (t) { return { label: t.name, value: String(t.id) } })}
                      onChange={function (v) { setExpTypeFilter(v); setExpSubTypeFilter('') }} />
                  </div>
                  <div className={"w-[150px] " + (expTypeFilter ? '' : 'opacity-50 pointer-events-none')}>
                    <FilterDropdown value={expSubTypeFilter} placeholder={expTypeFilter ? 'All sub-types' : 'Pick a type'} compact
                      options={subTypesForType.map(function (s) { return { label: s.name, value: String(s.id) } })}
                      onChange={setExpSubTypeFilter} />
                  </div>
                  <div className="w-[170px]">
                    <FilterDropdown value={venueFilter} placeholder="All venues" compact
                      options={venueOptions.map(function (v) { return { label: v.code + ' — ' + v.name, value: String(v.id) } })}
                      onChange={setVenueFilter} />
                  </div>

                  <span aria-hidden="true" className="w-px h-6 bg-slate-200 mx-0.5" />

                  <div className="flex items-center gap-1.5">
                    <input type="number" min="0" step="any" inputMode="decimal" value={amountMin}
                      onChange={function (e) { setAmountMin(e.target.value) }}
                      placeholder="Min pts"
                      className="w-[92px] px-2.5 py-2 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 tabular-nums placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow"
                      style={{ fontSize: '16px' }} />
                    <span className="shrink-0 text-slate-400"><Icon name="minus" size={12} /></span>
                    <input type="number" min="0" step="any" inputMode="decimal" value={amountMax}
                      onChange={function (e) { setAmountMax(e.target.value) }}
                      placeholder="Max pts"
                      className="w-[92px] px-2.5 py-2 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 tabular-nums placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow"
                      style={{ fontSize: '16px' }} />
                  </div>

                  <span aria-hidden="true" className="w-px h-6 bg-slate-200 mx-0.5" />

                  {/* The app's own picker rather than <input type="date">:
                      the native control prints mm/dd/yyyy or dd/mm/yyyy at
                      the browser's whim, in its own typeface, and no CSS
                      changes either. `plain` drops the event dots and the
                      venue legend, which mean nothing to an expense date. */}
                  <div className="flex items-center gap-1.5">
                    <div className="w-[136px]">
                      <EventDatePicker value={allExpFrom} onChange={setAllExpFrom} collapsible includePast plain placeholder="From date" />
                    </div>
                    <span className="shrink-0 text-slate-400"><Icon name="minus" size={12} /></span>
                    <div className="w-[136px]">
                      <EventDatePicker value={allExpTo} onChange={setAllExpTo} collapsible includePast plain placeholder="To date" />
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )
      })()}

      {allExpLoading && <p className="text-slate-500 text-sm text-center py-4">Loading...</p>}

      {!allExpLoading && allExps.length === 0 && (
        <div className={(glass ? "ambria-glass-card" : "bg-white border border-slate-200") + " rounded-xl p-8 text-center"}>
          <p className="text-slate-500 text-sm">No expenses found</p>
        </div>
      )}


      {!allExpLoading && (
        <div className="space-y-3">
          {allExps.map(function (exp, ei) {
            return (
              <div key={exp.id}
                onClick={function () { onOpenDetail(exp) }}
                style={{ animationDelay: (Math.min(ei, 8) * 25) + 'ms' }}
                className={"ambria-rise relative overflow-hidden rounded-2xl pl-4.5 pr-4 py-3.5 transform-gpu hover:shadow-lg hover:-translate-y-px hover:scale-[1.006] active:scale-100 cursor-pointer transition-all duration-150 " +
                  (glass ? "ambria-glass-card" : "bg-white border border-slate-200 hover:border-indigo-200 active:bg-slate-50")}>
                {/* 3px rail: status reads before a single word does and costs
                    no height, so the pill no longer has to shout from the
                    amount column. */}
                <span aria-hidden="true"
                  className={"absolute left-0 top-0 bottom-0 w-[3px] " + (exp.deleted_at ? 'bg-slate-400' : (STATUS_RAIL[exp.status] || 'bg-slate-300'))} />
                <div className="flex items-start justify-between gap-2.5">
                  <div className="flex-1 min-w-0">
                    <p className="text-[14.5px] font-bold text-slate-900 leading-snug truncate">
                      {(function () {
                        var typeName = exp.expense_types?.name || ''
                        var subTypeName = exp.expense_sub_types?.name || ''
                        return typeName ? typeName + (subTypeName ? ' › ' + subTypeName : '') : 'Expense'
                      })()}
                    </p>
                    <DescriptionNote text={exp.description} />
                    {(function () {
                      var chips = extraFieldChips(exp)
                      var hasVendor = !!exp.vendor_name
                      if (chips.length === 0 && !hasVendor) return null
                      return (
                        <div className="flex flex-wrap gap-1.5 mt-2">
                          {hasVendor && (
                            <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-indigo-50 text-[11px]">
                              <span className="text-indigo-500">Vendor:</span>
                              <span className="text-indigo-800 font-medium">{exp.vendor_name}</span>
                            </span>
                          )}
                          {chips.map(function (c, i) {
                            return (
                              <span key={i} className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-slate-100 text-[11px]">
                                <span className="text-slate-500">{c.label}:</span>
                                <span className="text-slate-800 font-medium">{c.value}</span>
                              </span>
                            )
                          })}
                        </div>
                      )
                    })()}
                    {(function () {
                      var hasAllocs = (exp.expense_allocations || []).length > 0
                      var hasSplit = (exp.payment_credit_paise || 0) > 0
                      var hasItemLines = !!(exp.metadata && Array.isArray(exp.metadata.item_receipts) && exp.metadata.item_receipts.length > 0)
                      // Hidden rather than shown-disabled when there are no
                      // item lines -- there's nothing a user could do about
                      // it from this list card (unlike ExpenseDetail.jsx's
                      // own button, which stays visible-but-disabled since
                      // that screen already shows the empty item list right
                      // above it).
                      var showOrderingSheetBtn = canSeeOrderingSheetButton && !exp.deleted_at && hasItemLines &&
                        orderingSheetEnabledSubTypeIds[exp.expense_sub_type_id]
                      if (!hasAllocs && !hasSplit && !showOrderingSheetBtn) return null
                      var isExpanded = !!expandedIds[exp.id]
                      var sheetExists = orderingSheetExistsMap[exp.id]
                      return (
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          {(hasAllocs || hasSplit) && (
                            <button type="button" onClick={function (ev) { toggleExpanded(exp.id, ev) }}
                              aria-expanded={isExpanded}
                              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-slate-200 bg-white text-[12px] font-bold text-slate-600 hover:border-indigo-300 hover:text-indigo-700 hover:bg-indigo-50 transition-colors">
                              {/* One chevron that turns, rather than swapping a
                                  right-pointing glyph for a down-pointing one: the
                                  turn is the thing that says it is the same control
                                  in two states. */}
                              <Icon name="chevronRight" size={13}
                                className={"transition-transform duration-150 " + (isExpanded ? "rotate-90" : "")} />
                              {isExpanded ? 'Hide details' : 'Allocation & payment details'}
                            </button>
                          )}
                          {showOrderingSheetBtn && (
                            <button type="button"
                              onClick={function (ev) { ev.stopPropagation(); onOpenOrderingSheet(exp.id) }}
                              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-indigo-600 text-[12px] font-bold text-white hover:bg-indigo-700 transition-colors">
                              <Icon name="fileText" size={13} />
                              {sheetExists ? 'Open Ordering Sheet' : 'Create Ordering Sheet'}
                            </button>
                          )}
                        </div>
                      )
                    })()}
                    {!!expandedIds[exp.id] && (function () {
                      var allocs = exp.expense_allocations || []
                      if (allocs.length === 0) return null
                      var subtotal = allocs.reduce(function (s, a) { return s + (a.amount_paise || 0) }, 0)
                      var tax = exp.tax_paise || 0
                      // With one allocation carrying the whole amount, its
                      // figure is the card total printed a second time three
                      // lines below itself. The breadcrumb still earns its
                      // line — it says which department and sub-type the
                      // money went to — so only the number goes.
                      //
                      // Compared, not assumed: an expense with GST splits its
                      // allocation at the net amount, so the two numbers are
                      // genuinely different and both belong on screen.
                      var oneAllocIsWhole = allocs.length === 1 &&
                        (allocs[0].amount_paise || 0) === exp.amount_paise
                      return (
                        <div className="mt-2.5 border-t border-slate-100 pt-2">
                          <div className="space-y-1">
                          {allocs.map(function (a, i) {
                            var venue = a.venue_id ? venueMap[a.venue_id] : ''
                            var dept = a.department || ''
                            var subType = a.expense_sub_type_id ? (expSubTypeMap[a.expense_sub_type_id] || '') : ''
                            var tail = (subType ? ' › ' + subType : '') + (a.remarks ? ' · ' + a.remarks : '')
                            return (
                              <div key={i} className="flex items-center justify-between gap-3 text-[12px]">
                                <span className="text-slate-500 truncate">
                                  {venue ? '[' + venue + '] ' : ''}
                                  {dept ? <span className={deptInk(dept)}>{dept}</span> : null}
                                  {!venue && !dept && !subType ? '—' : ''}
                                  {tail}
                                </span>
                                {!oneAllocIsWhole && (
                                  <span className="shrink-0 text-slate-700 font-semibold tabular-nums">{formatPoints(a.amount_paise || 0)}</span>
                                )}
                              </div>
                            )
                          })}
                          </div>
                          {/* Subtotal and GST are totals of the block above,
                              not more rows of it, so they sit under the first
                              column on their own rule. */}
                          {tax > 0 && (
                            <div className="mt-1.5 pt-1.5 border-t border-slate-100 space-y-1">
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="text-slate-500">Subtotal</span>
                                <span className="text-slate-700 font-semibold tabular-nums">{formatPoints(subtotal)}</span>
                              </div>
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="text-slate-500">GST</span>
                                <span className="text-slate-700 font-semibold tabular-nums">{formatPoints(tax)}</span>
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })()}
                    {/* Split-payment purchases put part of the bill on vendor
                        credit rather than debiting the wallet in full — worth
                        showing here, not just in the vendor ledger, since the
                        card's headline amount alone doesn't say how much of
                        it actually left the wallet just now. */}
                    {!!expandedIds[exp.id] && (exp.payment_credit_paise || 0) > 0 && (
                      <div className="mt-1 pt-1 border-t border-slate-100 space-y-0.5">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="text-emerald-600">Paid now (cash)</span>
                          <span className="text-emerald-700 font-semibold tabular-nums">{formatPoints(exp.payment_cash_paise || 0)}</span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="text-amber-600">On vendor credit</span>
                          <span className="text-amber-700 font-semibold tabular-nums">{formatPoints(exp.payment_credit_paise)}</span>
                        </div>
                      </div>
                    )}
                    <p className="mt-2.5 flex items-center gap-2 min-w-0">
                      <span className={"shrink-0 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded " + (exp.deleted_at ? "bg-slate-200 text-slate-600" : (APPROVAL_STATUS_COLORS[exp.status] || 'bg-slate-100 text-slate-600'))}>
                        {exp.deleted_at ? 'Deleted' : (APPROVAL_STATUS_LABELS[exp.status] || exp.status)}
                      </span>
                      <span className="text-[12px] text-slate-500 truncate">
                        {(exp.profiles?.name || '—') + ' · '}
                        {formatDate(exp.expense_date)}
                      </span>
                    </p>
                    {(function () {
                      function actor(icon, tone, verb, who) {
                        return (
                          <p className={"flex items-center gap-1.5 text-[12px] mt-1.5 " + tone}>
                            <Icon name={icon} size={12} />
                            <span className="truncate">{verb} <span className="font-semibold">{who}</span></span>
                          </p>
                        )
                      }
                      if (exp.deleted_at && exp._deleterName) return actor('trash', 'text-slate-500', 'Deleted by', exp._deleterName)
                      if (exp.status === 'deducted' && exp._penalizerName) return actor('banknote', 'text-orange-600', 'Deducted by', exp._penalizerName)
                      if (exp.status === 'flagged' && exp._reviewerName) return actor('undo', 'text-red-600', 'Sent back by', exp._reviewerName)
                      if (exp.status === 'acknowledged' && exp._acknowledgerName) return actor('checkCircle', 'text-indigo-700', 'Acknowledged by', exp._acknowledgerName)
                      return null
                    })()}
                  </div>
                  {/* The check belongs to the figure, not to the row's label
                      line — among the status chips it read as one more thing
                      describing the bill rather than the verdict on it. */}
                  {/* Fixed width, so the description box beside it ends at the
                      same place on every card -- sized to the figure, "500 pts"
                      and "46,262 pts" left boxes of different lengths. */}
                  <span className="shrink-0 w-[7.5rem] sm:w-40 text-right">
                    <span className="block text-[15.5px] font-bold text-slate-900 tabular-nums break-words">
                      {formatPoints(exp.amount_paise)}
                    </span>
                    {!exp.deleted_at && (exp.tally_entered_by || canMarkEntered) && (
                      <span className="mt-1 flex justify-end" onClick={function (ev) { ev.stopPropagation() }}>
                        <EnteredMark
                          entered={!!exp.tally_entered_by}
                          enteredByName={exp._enteredByName}
                          enteredAt={exp.tally_entered_at}
                          canToggle={canMarkEntered}
                          busy={enteringExpId === exp.id}
                          onToggle={function () { toggleExpenseEntered(exp) }}
                        />
                      </span>
                    )}
                    {!exp.deleted_at && (exp.checked_by || canMarkChecked) && (
                      <span className="mt-1 flex justify-end" onClick={function (ev) { ev.stopPropagation() }}>
                        <CheckedStamp
                          variant="stamp"
                          checked={!!exp.checked_by}
                          checkerName={exp._checkedByName}
                          checkedAt={exp.checked_at}
                          canToggle={canMarkChecked}
                          canUncheck={exp.checked_by === profile?.id || isAdmin}
                          busy={checkingExpId === exp.id}
                          onToggle={function () { toggleExpenseCheck(exp) }}
                        />
                      </span>
                    )}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {allExpHasMore && (
        <button onClick={function () { loadAllExps(true) }} disabled={allExpLoadingMore}
          className="w-full inline-flex items-center justify-center gap-2 py-3 text-[13px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 active:scale-[0.99] disabled:opacity-50 transition-all">
          <Icon name={allExpLoadingMore ? 'refresh' : 'chevronDown'} size={15} />
          {allExpLoadingMore ? 'Loading...' : 'Load more'}
        </button>
      )}
    </div>
  )
}

export default AllExpenses
