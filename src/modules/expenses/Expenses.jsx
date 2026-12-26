import { useState, useEffect, useRef } from 'react'
import { supabase, isJwtExpiredError } from '../../lib/supabase'
import { fetchPickableDepartments } from '../../lib/departments'
import { formatDate, formatPoints, parseAmountQuery } from '../../lib/format'
import ExpenseFormMulti from './ExpenseForm'
import { APPROVAL_STATUS_COLORS, APPROVAL_STATUS_LABELS } from '../../lib/constants'
import ExpenseTypeMaster from './ExpenseTypeMaster'
import FilterDropdown from '../../components/ui/FilterDropdown'
import AllExpenses from './AllExpenses'
import ExpenseDetail from './ExpenseDetail'
import GVForm from './GVForm'
import { useRealtime } from '../../lib/useRealtime'
import { pushBack, goBack as navBack } from '../../lib/backNav'
import { hasPerm } from '../../lib/permissions'
import { useReferenceData } from '../../lib/referenceData.jsx'
import Icon from '../../components/ui/Icon'
import CheckedStamp from '../../components/ui/CheckedStamp'
import DescriptionNote from '../../components/ui/DescriptionNote'
import EnteredMark from '../../components/ui/EnteredMark'
import { T, CARD, FIELD_SEARCH, ON, OFF, BTN, STATUS_RAIL } from '../../lib/ui'
import EventDatePicker from '../../components/ui/EventDatePicker'
import { deptInk } from '../../lib/ui'



var PAGE_SIZE = 20

// Single source of truth for the allocation columns every query below embeds —
// these drifted out of sync once already (a past edit added expense_type_id/
// expense_sub_type_id to some but not all of the embeds below, silently wiping
// per-allocation types back to the entry-level one on re-edit).
var ALLOC_COLS = 'department, department_id, venue_id, amount_paise, expense_type_id, expense_sub_type_id, event_id'

// One label and one field, written once, so the filter panel cannot drift out
// of alignment with itself the way it had.
//
// The label is sentence case at 11px rather than 10px bold uppercase with the
// tracking opened up. Small caps set wide is a style for one word standing
// alone; down a panel of seven of them it turns every label into a heading and
// makes the fields underneath look like the smaller thing on the row.
var FILTER_LABEL = 'block text-[11px] font-semibold text-slate-600 mb-1.5'
var FILTER_FIELD = 'w-full min-w-0 h-10 px-3 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow'

// One backdrop for every view of this section — Mine, Review, All and the form
// all render it, so they read as one screen you tab between rather than four.
//
// Imported rather than referenced from public/: vite.config.js sets
// base: "/ambria-ops/", so a hand-written "/pc-bg.webp" would 404 in production.
// The import also gets it a content hash, so a new backdrop is never served
// from a stale cache.
//
// A figure with its label, for the desktop summary row.
//
// Every one of these is a number the page already had — the one-line stat
// strip was printing them in the same 11px grey as everything else, on a
// screen with 1500px of room. Nothing new is computed and nothing is
// estimated; a tile with no real number behind it would be worse than no
// tile at all.
//
// `onClick` makes it a button, because a count of things waiting on you is
// a place to go, not a fact to read.
function StatTile({ label, value, sub, accent, onClick }) {
  var body = (
    <>
      <p className="text-[10px] font-bold uppercase tracking-[0.08em] text-slate-500">{label}</p>
      <p className={"mt-1.5 text-[24px] font-bold leading-none tabular-nums tracking-[-0.02em] " +
        (accent || "text-slate-900")} data-notranslate>{value}</p>
      {sub && <p className="mt-1 text-[11.5px] text-slate-500 leading-snug">{sub}</p>}
    </>
  )
  var shell = CARD + " px-4 py-3.5 text-left"
  if (!onClick) return <div className={shell}>{body}</div>
  return (
    <button type="button" onClick={onClick}
      className={shell + " transform-gpu transition-all duration-150 hover:shadow-lg hover:border-indigo-200 hover:-translate-y-px active:scale-[0.995]"}>
      {body}
    </button>
  )
}

function Expenses({ profile, masterMode, inAdmin, deepLinkExpense, onDeepLinkHandled, onNavigateToOrderingSheet }) {
  // list | form | detail | approve | all
  //
  // All is where anyone who has the tab lands. That is the same test the tab
  // row itself makes further down — admin or auditor, finance approval being
  // part of admin — worked out here because the permission flags are declared
  // after this state. Everyone else has no tabs at all and starts on their own.
  var [view, setView] = useState(function () {
    var seesAll = profile?.role === 'admin' || profile?.role === 'auditor' ||
      hasPerm(profile?.permsNew, 'finance.expenses.approve')
    return seesAll ? 'all' : 'list'
  })
  var [myExpenses, setMyExpenses] = useState([])
  var [approvalExpenses, setApprovalExpenses] = useState([])
  var [myHasMore, setMyHasMore] = useState(false)
  var [approvalHasMore, setApprovalHasMore] = useState(false)
  var [loading, setLoading] = useState(true)
  // Two different waits. `loading` is the one where there is nothing on the
  // screen yet; `refreshing` is a re-read with the last answer still in front
  // of you. They were the same flag, and the whole page was being replaced by
  // the word "Loading…" every time a filter was touched — which is why
  // picking a department looked like the page had reloaded.
  var [refreshing, setRefreshing] = useState(false)
  var [loadingMore, setLoadingMore] = useState(false)
  // silent: a background revalidation (someone else's change, or our own
  // checked-toggle) should patch the data in without the full-page "Loading…"
  // swap loadMyExpenses(false) normally does — that swap was unmounting the
  // whole list (whichever tab was open) and remounting it a moment later,
  // which is what looked like "the list re-renders and drops me to the top".
  useRealtime(['expenses', 'expense_allocations'], function () { loadMyExpenses(false, true); loadApprovalExpenses(false) })
  var [detailExp, setDetailExp] = useState(null)
  // Opening a detail (to review/acknowledge it) swaps the whole page over to
  // view === 'detail' — the list/approve/all tab underneath isn't just
  // covered, it's gone from the returned JSX, so the page the person was
  // scrolled through always came back at the top. The list/approve/all
  // filters themselves (statusFilter etc., and AllExpenses' own cached ones)
  // already live above this remount and were never actually lost — only the
  // scroll position was. Captured once on the way into detail and consumed
  // once on the way back to whichever tab it came from, below.
  var scrollMemory = useRef(null)
  useEffect(function () {
    if ((view === 'list' || view === 'approve' || view === 'all') && scrollMemory.current != null) {
      var y = scrollMemory.current
      scrollMemory.current = null
      requestAnimationFrame(function () { window.scrollTo(0, y) })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])
  var [statusFilter, setStatusFilter] = useState('')
  var [dateFrom, setDateFrom] = useState('')
  var [dateTo, setDateTo] = useState('')
  var [expSearch, setExpSearch] = useState('')
  var [expSearchDebounced, setExpSearchDebounced] = useState('')
  var [editExp, setEditExp] = useState(null)
  // null = not known yet / no wallet row / read failed. 0 means a real zero.
  var [walletBalance, setWalletBalance] = useState(null)
  var [detailRefresh, setDetailRefresh] = useState(0)
  var [subDeptMap, setSubDeptMap] = useState({})

  // Filter panel state
  var [filtersOpen, setFiltersOpen] = useState(false)
  var [moreOpen, setMoreOpen] = useState(false)
  var [deptFilter, setDeptFilter] = useState('')
  var [subDeptFilter, setSubDeptFilter] = useState('')
  var [venueFilter, setVenueFilter] = useState('')
  var [userFilter, setUserFilter] = useState('')
  var [amountMin, setAmountMin] = useState('')
  var [amountMax, setAmountMax] = useState('')

  // What the search box looks in.
  //
  // It looked in description and nowhere else, so typing a person's name found
  // nothing — while the same letters inside somebody's venue note matched, which
  // is how "pus" returned two Pushpanjali rows and none of the Puspender ones.
  // A row shows the submitter, the expense type and the sub-type above its
  // description; a box that ignores three of the four is not a search, it is a
  // description filter wearing a magnifier.
  //
  // The names are matched here rather than on the server because they are
  // already here: profileMap is loaded at mount and the two type lists come
  // from the shared reference data. So this resolves to ids and hands the
  // server an OR over columns it can index, with no extra round trip — and the
  // filtering still happens server-side, which matters because the list is
  // paged. Matching after the fetch would only ever search the current page.
  function buildSearchOr(term, withUsers) {
    var q = String(term || '').trim()
    if (!q) return null
    // PostgREST reads or=() as a comma-separated list of column.op.value, so a
    // comma or a bracket in the term would be parsed as syntax. Dropping them
    // narrows the search; leaving them in breaks the request.
    var safe = q.replace(/[,()"\\]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!safe) return null
    var lower = safe.toLowerCase()
    var parts = ['description.ilike.%' + safe + '%']
    var amt = parseAmountQuery(safe)
    if (amt != null) parts.push('amount_paise.eq.' + Math.round(amt * 100))

    function idsOf(list, getId, getName) {
      var out = []
      for (var i = 0; i < list.length && out.length < 200; i++) {
        var n = getName(list[i])
        if (n && String(n).toLowerCase().indexOf(lower) !== -1) out.push(getId(list[i]))
      }
      return out
    }

    if (withUsers) {
      var pids = Object.keys(profileMap)
      var uids = idsOf(pids, function (id) { return id }, function (id) { return profileMap[id] })
      if (uids.length) parts.push('user_id.in.(' + uids.join(',') + ')')
    }
    var tids = idsOf(refData.expenseTypes || [], function (t) { return t.id }, function (t) { return t.name })
    if (tids.length) parts.push('expense_type_id.in.(' + tids.join(',') + ')')
    var sids = idsOf(refData.expenseSubTypes || [], function (t) { return t.id }, function (t) { return t.name })
    if (sids.length) parts.push('expense_sub_type_id.in.(' + sids.join(',') + ')')

    return parts.join(',')
  }

  // Filter lookups
  var [deptOptions, setDeptOptions] = useState([])
  var [subDeptOptions, setSubDeptOptions] = useState([])
  var refData = useReferenceData()
  var venueOptions = refData.venues.filter(function (v) { return v.active }).slice().sort(function (a, b) { return (a.name || '').localeCompare(b.name || '') })
  var [userOptions, setUserOptions] = useState([])
  var [profileMap, setProfileMap] = useState({})

  var isAdmin = profile?.role === 'admin' || hasPerm(profile?.permsNew, 'finance.expenses.approve')
  var isAuditor = profile?.role === 'auditor'
  var isDeptApprover = hasPerm(profile?.permsNew, 'review.dept.approve')
  var hasExpenseApprove = hasPerm(profile?.permsNew, 'finance.expenses.approve')
  var showApproveTab = isAdmin || isAuditor || hasExpenseApprove
  var canMarkChecked = hasPerm(profile?.permsNew, 'finance.wallet.mark_checked')
  var canMarkEntered = hasPerm(profile?.permsNew, 'finance.wallet.mark_entered')
  var canExportMine = hasPerm(profile?.permsNew, 'exports.expenses_mine')
  var [checkingExpId, setCheckingExpId] = useState(null)
  var [enteringExpId, setEnteringExpId] = useState(null)

  useEffect(function () {
    var timer = setTimeout(function () { setExpSearchDebounced(expSearch) }, 400)
    return function () { clearTimeout(timer) }
  }, [expSearch])

  var [collapsedGroups, setCollapsedGroups] = useState({})

  useEffect(function () {
    Promise.all([
      supabase.from('sub_departments').select('id, name, department_id').order('name'),
      fetchPickableDepartments(),
    ]).then(function (res) {
      var sds = res[0].data || []
      var map = {}
      sds.forEach(function (sd) { map[sd.id] = sd.name })
      setSubDeptMap(map)
      setSubDeptOptions(sds)
      setDeptOptions(res[1].data || [])
    })
    // fn_profile_names, not a direct select -- RLS on profiles only lets a
    // user read their own row, and this list/filter needs everyone.
    supabase.rpc('fn_profile_names').then(function (res) {
      var rows = (res.data || []).slice().sort(function (a, b) { return (a.name || '').localeCompare(b.name || '') })
      if (showApproveTab) setUserOptions(rows)
      var m = {}
      rows.forEach(function (p) { m[p.id] = p.name || '' })
      setProfileMap(m)
    })
  }, [])

  // The wallet balance does not depend on a single one of the filters, and it
  // was being re-read on every one of them.
  useEffect(function () {
    supabase.from('wallets').select('balance_paise').eq('user_id', profile.id).maybeSingle()
      .then(function (res) {
        // `|| 0` alone collapsed three different situations into "0 pts": a real
        // zero balance, no wallet row for this user, and a failed query. Log the
        // last two so a blocked read is not mistaken for an empty wallet.
        if (res.error) { console.error('WALLET_FETCH_FAIL', res.error); setWalletBalance(null); return }
        if (!res.data) { console.warn('WALLET_MISSING for user', profile.id); setWalletBalance(null); return }
        setWalletBalance(res.data.balance_paise || 0)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.id])

  useEffect(function () {
    loadMyExpenses(false)
    loadApprovalExpenses(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter, dateFrom, dateTo, expSearchDebounced, deptFilter, subDeptFilter, venueFilter, userFilter, amountMin, amountMax])

  // A ledger screen (Ledgers, Vendor Ledger, Wallet) sent the user here to edit
  // a specific expense or raise a JV on it, instead of just landing on the tab —
  // fetch that expense fresh (the ledger's own read-only view doesn't have every
  // field the edit form needs) and open straight into the right mode.
  useEffect(function () {
    if (!deepLinkExpense || !deepLinkExpense.id) return
    var cancelled = false
    supabase.from('expenses')
      .select('id, user_id, batch_id, expense_type_id, expense_sub_type_id, amount_paise, tax_paise, description, status, expense_date, receipt_path, receipt_paths, created_at, rejection_reason, flag_reason, penalty_paise, penalized_at, deduction_type, vendor_name, travel_from, travel_to, travel_mode, metadata, event_id, deleted_at, checked_by, checked_at, tally_entered_by, tally_entered_at, payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise, cash_due_date, bank_due_date, expense_types(name, extra_fields), expense_sub_types(name, extra_fields), events(event_name, venue_name, function_date, pax), expense_allocations(' + ALLOC_COLS + ')')
      .eq('id', deepLinkExpense.id).maybeSingle()
      .then(function (res) {
        if (cancelled) return
        if (onDeepLinkHandled) onDeepLinkHandled()
        if (!res.data) { alert('Expense not found: ' + (res.error?.message || 'missing')); return }
        if (deepLinkExpense.mode === 'edit') { setEditExp(res.data); setView('form') }
        else { setDetailExp(res.data); setView('gv') }
      })
    return function () { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLinkExpense])
  async function loadMyExpenses(append, silent) {
    var offset = append ? myExpenses.length : 0
    if (append) setLoadingMore(true)
    else if (!silent) setRefreshing(true)

    var hasAllocFilter = !!(deptFilter || subDeptFilter || venueFilter)
    var allocEmbed = hasAllocFilter
      ? 'expense_allocations!inner(' + ALLOC_COLS + ')'
      : 'expense_allocations(' + ALLOC_COLS + ')'

    var query = supabase.from('expenses')
      .select('id, user_id, batch_id, expense_type_id, expense_sub_type_id, amount_paise, tax_paise, description, status, expense_date, receipt_path, receipt_paths, created_at, rejection_reason, flag_reason, penalty_paise, penalized_at, penalized_by, reviewed_at, reviewed_by, acknowledged_at, acknowledged_by, deduction_type, vendor_name, travel_from, travel_to, travel_mode, metadata, event_id, deleted_at, checked_by, checked_at, tally_entered_by, tally_entered_at, payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise, cash_due_date, bank_due_date, expense_types(name), expense_sub_types(name, extra_fields), events(event_name, venue_name, function_date, pax), ' + allocEmbed)
      .eq('user_id', profile.id)
      .is('deleted_at', null)
      // id as a tiebreaker: batch-submitted expenses share one created_at (same
      // transaction), and without a deterministic tiebreaker an UPDATE (e.g.
      // toggling checked_by) can shuffle ties on refetch — the realtime
      // subscription below reloads on every expenses change, so a row would
      // visibly jump to the top of the list the moment it got checked.
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + PAGE_SIZE)

    if (statusFilter) query = query.eq('status', statusFilter)
    if (dateFrom) query = query.gte('expense_date', dateFrom)
    if (dateTo) query = query.lte('expense_date', dateTo)
    // No submitter clause on this one: every row here is already yours.
    var myOr = buildSearchOr(expSearchDebounced, false)
    if (myOr) query = query.or(myOr)
    if (deptFilter) query = query.eq('expense_allocations.department_id', Number(deptFilter))
    if (venueFilter) query = query.eq('expense_allocations.venue_id', Number(venueFilter))
    if (amountMin) query = query.gte('amount_paise', Math.round(Number(amountMin) * 100))
    if (amountMax) query = query.lte('amount_paise', Math.round(Number(amountMax) * 100))

    var { data, error } = await query
    if (error) { if (!silent) alert('Failed to load: ' + error.message); setLoading(false); setRefreshing(false); setLoadingMore(false); return }

    var rows = data || []
    var hasMore = rows.length > PAGE_SIZE
    if (hasMore) rows = rows.slice(0, PAGE_SIZE)

    if (append) {
      setMyExpenses(function (prev) { return prev.concat(rows) })
    } else {
      setMyExpenses(rows)
    }
    setMyHasMore(hasMore)
    setLoading(false)
    setRefreshing(false)
    setLoadingMore(false)
  }

  async function loadApprovalExpenses(append) {
    if (!showApproveTab) { setApprovalExpenses([]); return }

    var offset = append ? approvalExpenses.length : 0
    if (append) setLoadingMore(true)

    var statuses = ['recorded', 'flagged']

    var hasAllocFilter2 = !!(deptFilter || subDeptFilter || venueFilter)
    var allocEmbed2 = hasAllocFilter2
      ? 'expense_allocations!inner(' + ALLOC_COLS + ')'
      : 'expense_allocations(' + ALLOC_COLS + ')'

    var query = supabase.from('expenses')
      .select('id, user_id, batch_id, expense_type_id, expense_sub_type_id, amount_paise, tax_paise, description, status, expense_date, receipt_path, receipt_paths, created_at, rejection_reason, flag_reason, penalty_paise, penalized_at, penalized_by, reviewed_at, reviewed_by, deduction_type, vendor_name, travel_from, travel_to, travel_mode, metadata, event_id, deleted_at, checked_by, checked_at, tally_entered_by, tally_entered_at, payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise, cash_due_date, bank_due_date, expense_types(name), expense_sub_types(name, extra_fields), events(event_name, venue_name, function_date, pax), ' + allocEmbed2)
      .neq('user_id', profile.id)
      .in('status', statuses)
      .is('deleted_at', null)
      // id as a tiebreaker: batch-submitted expenses share one created_at (same
      // transaction), and without a deterministic tiebreaker an UPDATE (e.g.
      // toggling checked_by) can shuffle ties on refetch — the realtime
      // subscription below reloads on every expenses change, so a row would
      // visibly jump to the top of the list the moment it got checked.
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + PAGE_SIZE)

    if (dateFrom) query = query.gte('expense_date', dateFrom)
    if (dateTo) query = query.lte('expense_date', dateTo)
    var apprOr = buildSearchOr(expSearchDebounced, true)
    if (apprOr) query = query.or(apprOr)
    if (userFilter) query = query.eq('user_id', userFilter)
    if (deptFilter) query = query.eq('expense_allocations.department_id', Number(deptFilter))
    if (venueFilter) query = query.eq('expense_allocations.venue_id', Number(venueFilter))
    if (amountMin) query = query.gte('amount_paise', Math.round(Number(amountMin) * 100))
    if (amountMax) query = query.lte('amount_paise', Math.round(Number(amountMax) * 100))

    var { data, error } = await query
    if (error && isJwtExpiredError(error)) {
      // A stale token after the tab sat backgrounded -- force a refresh and
      // retry once rather than showing the user a raw "JWT expired" alert.
      await supabase.auth.getSession()
      var retry = await query
      data = retry.data; error = retry.error
    }
    if (error) { alert('Failed to load approvals: ' + error.message); setLoadingMore(false); return }

    var rows = data || []
    var hasMore = rows.length > PAGE_SIZE
    if (hasMore) rows = rows.slice(0, PAGE_SIZE)

    // Resolve submitter names
    var eUserIds = []
    rows.forEach(function (r) { if (r.user_id && eUserIds.indexOf(r.user_id) === -1) eUserIds.push(r.user_id) })
    if (eUserIds.length > 0) {
      var { data: eNames } = await supabase.rpc('get_profile_names', { p_ids: eUserIds })
      var eMap = {}
      ;(eNames || []).forEach(function (n) { eMap[n.id] = n.name })
      rows = rows.map(function (r) { return Object.assign({}, r, { profiles: { name: eMap[r.user_id] || null } }) })
    }
    if (append) {
      setApprovalExpenses(function (prev) { return prev.concat(rows) })
    } else {
      setApprovalExpenses(rows)
    }
    setApprovalHasMore(hasMore)
    setLoadingMore(false)
  }

  async function toggleExpenseCheck(exp) {
    if (checkingExpId) return
    setCheckingExpId(exp.id)
    var { data, error } = await supabase.rpc('fn_toggle_expense_check', { p_expense_id: exp.id })
    setCheckingExpId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowChecked = !!data
    var patch = function (list) { return list.map(function (x) {
      if (x.id !== exp.id) return x
      return Object.assign({}, x, {
        checked_by: nowChecked ? profile.id : null,
        checked_at: nowChecked ? new Date().toISOString() : null,
      })
    }) }
    setMyExpenses(patch)
    setApprovalExpenses(patch)
  }

  async function toggleExpenseEntered(exp) {
    if (enteringExpId) return
    setEnteringExpId(exp.id)
    var { data, error } = await supabase.rpc('fn_toggle_expense_tally_entered', { p_expense_id: exp.id })
    setEnteringExpId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowEntered = !!data
    var patch = function (list) { return list.map(function (x) {
      if (x.id !== exp.id) return x
      return Object.assign({}, x, {
        tally_entered_by: nowEntered ? profile.id : null,
        tally_entered_at: nowEntered ? new Date().toISOString() : null,
      })
    }) }
    setMyExpenses(patch)
    setApprovalExpenses(patch)
  }

  function openDetail(exp) {
    var returnTo = exp._fromApprove ? 'approve' : exp._fromAll ? 'all' : 'list'
    scrollMemory.current = window.scrollY
    pushBack(function () { setView(returnTo); setDetailExp(null); setEditExp(null) })
    setDetailExp(exp)
    setView('detail')
  }

  async function handleFormDone() {
    var wasEditing = editExp
    setEditExp(null)
    setView('saving')

    // Wait for the reload before switching the view, so the list/detail we navigate
    // to already has the just-submitted/edited expense in it — otherwise the view
    // swaps in with the still-stale data and visibly repopulates a moment later once
    // these resolve.
    var walletP = supabase.from('wallets').select('balance_paise').eq('user_id', profile.id).maybeSingle()
      .then(function (res) {
        // `|| 0` alone collapsed three different situations into "0 pts": a real
        // zero balance, no wallet row for this user, and a failed query. Log the
        // last two so a blocked read is not mistaken for an empty wallet.
        if (res.error) { console.error('WALLET_FETCH_FAIL', res.error); setWalletBalance(null); return }
        if (!res.data) { console.warn('WALLET_MISSING for user', profile.id); setWalletBalance(null); return }
        setWalletBalance(res.data.balance_paise || 0)
      })

    if (wasEditing && wasEditing.id) {
      var editedP = supabase.from('expenses')
        .select('id, user_id, batch_id, expense_type_id, expense_sub_type_id, amount_paise, tax_paise, description, status, expense_date, receipt_path, receipt_paths, created_at, rejection_reason, flag_reason, penalty_paise, penalized_at, deduction_type, vendor_name, travel_from, travel_to, travel_mode, metadata, event_id, deleted_at, checked_by, checked_at, tally_entered_by, tally_entered_at, payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise, cash_due_date, bank_due_date, expense_types(name, extra_fields), expense_sub_types(name, extra_fields), events(event_name, venue_name, function_date, pax), expense_allocations(' + ALLOC_COLS + ')')
        .eq('id', wasEditing.id)
        .maybeSingle()
      var results = await Promise.all([loadMyExpenses(false), loadApprovalExpenses(false), walletP, editedP])
      var editedRes = results[3]
      if (editedRes.data) {
        var refreshed = Object.assign({}, editedRes.data, { _fromApprove: wasEditing._fromApprove, _fromAll: wasEditing._fromAll })
        setDetailExp(refreshed)
        setView('detail')
      } else {
        var next = wasEditing._fromApprove ? 'approve' : wasEditing._fromAll ? 'all' : 'list'
        setView(next)
      }
    } else {
      await Promise.all([loadMyExpenses(false), loadApprovalExpenses(false), walletP])
      setView('list')
    }
  }

  function exportExpenseCSV() {
    if (!myExpenses.length) return
    var headers = ['Date', 'Department', 'Sub-Department', 'Amount (pts)', 'Description', 'Status', 'Created']
    var rows = myExpenses.map(function (e) {
      var firstAlloc = (e.expense_allocations && e.expense_allocations[0]) || {}
      var deptName = firstAlloc.department || ''
      var subDeptName = firstAlloc.sub_department_id ? (subDeptMap[firstAlloc.sub_department_id] || '') : ''
      return [
        e.expense_date || '',
        deptName,
        subDeptName,
        e.amount_paise ? (e.amount_paise / 100) : 0,
        (e.description || '').replace(/,/g, ';'),
        e.status || '',
        e.created_at ? e.created_at.split('T')[0] : '',
      ].join(',')
    })
    var csv = '\uFEFF' + headers.join(',') + '\n' + rows.join('\n')
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'my_expenses_' + new Date().toISOString().split('T')[0] + '.csv'; a.click()
  }


  var displayList = view === 'approve' ? approvalExpenses : myExpenses
  var displayHasMore = view === 'approve' ? approvalHasMore : myHasMore

  // Total points for my expenses
  var myTotal = myExpenses.reduce(function (sum, e) { return sum + (e.amount_paise || 0) }, 0)
  var monthPrefix = new Date().toISOString().slice(0, 7)
  var myMonthExps = myExpenses.filter(function (e) { return (e.expense_date || '').slice(0, 7) === monthPrefix })
  var monthCount = myMonthExps.length
  var monthTotal = myMonthExps.reduce(function (sum, e) { return sum + (e.amount_paise || 0) }, 0)
  // What the Review tab is about: the value sitting on someone's desk, not
  // the reviewer's own spending.
  var pendingTotal = approvalExpenses.reduce(function (sum, e) { return sum + (e.amount_paise || 0) }, 0)
  if (masterMode) {
    return <ExpenseTypeMaster />
  }

  if (loading) {
    return <p className="text-slate-500 text-[13px] font-medium text-center py-10">Loading…</p>
  }

  // ═══════════════════════════════════════════════
  // FORM VIEW
  // ═══════════════════════════════════════════════
  if (view === 'form') {
    return (
      // The soft ground bleeds to the viewport edges the way the submit bar
      // does — negative margins out, padding back in — so the form sits on a
      // tinted field instead of the flat page grey. Two very low-opacity
      // radials, no image: nothing to download and nothing to go stale.
      // isolate, so the decor can sit on -z-10 without falling behind the page
      // itself. No overflow-hidden here: the submit bar inside is sticky, and
      // overflow on an ancestor would pin it to a box that scrolls away.
      <div className={"relative isolate space-y-3" + (inAdmin ? "" : " -mx-4 px-4 -mt-4 pt-4 -mb-8 pb-8 min-h-[calc(100dvh-3.5rem)]")}>
        {/* The dashboard heading is drawn by the form itself — it shares a
            row with the draft-restore prompt, which only the form knows about. */}
        {/* Which mode you are in, and the way out. It was a 10px caps line and
            a text link — the smallest type on the page carrying the only exit. */}
        <div className={"flex items-center justify-between gap-3 px-3.5 py-2.5 sm:py-3 rounded-2xl bg-white border border-indigo-100 shadow-[0_1px_2px_rgba(15,23,42,0.04)]" +
          (inAdmin ? " hidden" : "")}>
          <div className="flex items-center gap-3 min-w-0">
            <span className="shrink-0 w-9 h-9 rounded-xl bg-indigo-600 text-white inline-flex items-center justify-center shadow-[0_2px_6px_rgba(79,70,229,0.30)]">
              <Icon name="fileText" size={17} />
            </span>
            <span className="min-w-0">
              <span className="block text-[13px] font-bold text-slate-900 leading-snug">
                {editExp ? 'Edit expense' : 'New expense'}
              </span>
              <span className="block text-[11px] text-slate-500 leading-snug truncate">
                Track your PC &amp; Direct expenses easily
              </span>
            </span>
          </div>
          <button
            onClick={function () { var next = editExp && editExp._fromApprove ? 'approve' : editExp && editExp._fromAll ? 'all' : 'list'; setView(next); setEditExp(null) }}
            className="shrink-0 inline-flex items-center gap-1 h-8 px-2.5 rounded-xl text-[12.5px] font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900 active:scale-[0.98] transition-all"
          >
            Cancel
          </button>
        </div>
        <ExpenseFormMulti profile={profile} walletBalance={walletBalance} editExp={editExp} onDone={handleFormDone} inAdmin={inAdmin}
          onCancel={function () { var next = editExp && editExp._fromApprove ? 'approve' : editExp && editExp._fromAll ? 'all' : 'list'; setView(next); setEditExp(null) }} />
      </div>
    )
  }

  // ═══════════════════════════════════════════════
  // SAVING → shown the instant the form's own submit work finishes, while
  // handleFormDone reloads the list/detail data it's about to hand off to —
  // a placeholder shaped like where we're headed, instead of the old form
  // (already reset to a blank success state) sitting frozen for that gap.
  // ═══════════════════════════════════════════════
  if (view === 'saving') {
    var skelCard = CARD
    return (
      <div className={"space-y-3" + (inAdmin ? "" : " -mx-4 px-4 -mt-4 pt-4 -mb-8 pb-8 min-h-[calc(100dvh-3.5rem)]")}>
        {[0, 1, 2, 3].map(function (i) {
          return (
            <div key={i} className={skelCard + " p-4 animate-pulse"} style={{ animationDelay: (i * 80) + 'ms' }}>
              <div className="flex items-center justify-between gap-3">
                <div className="h-3 w-24 bg-slate-200/70 rounded-full" />
                <div className="h-3 w-14 bg-slate-200/70 rounded-full" />
              </div>
              <div className="mt-3 h-3.5 w-2/3 bg-slate-200/70 rounded-full" />
              <div className="mt-2 h-3 w-1/3 bg-slate-200/50 rounded-full" />
            </div>
          )
        })}
      </div>
    )
  }

  // ═══════════════════════════════════════════════
  // DETAIL VIEW
  // ═══════════════════════════════════════════════
  if (view === 'detail' && detailExp) {
    return (
      /* onBack, not onUpdated: leaving without changing anything should
         not re-fetch both lists. A braced JSX comment cannot go here:
         return ( ... ) takes one expression and that would be a second. */
      <ExpenseDetail
        key={detailExp.id + ':' + detailRefresh}
        exp={detailExp}
        profile={profile}
        isAdmin={isAdmin}
        isDeptApprover={isDeptApprover}
        inAdmin={inAdmin}
        /* Only on the dashboard: the phone shell's header already carries a
           back arrow, and two of them is what this used to be. Plain block
           comment, not a braced JSX one: a braced comment is invalid in an
           attribute list, where it parses as a second expression. */
        onBack={inAdmin ? function () { setView(detailExp._fromApprove ? 'approve' : detailExp._fromAll ? 'all' : 'list'); setDetailExp(null) } : undefined}
        onUpdated={function () { loadMyExpenses(false); loadApprovalExpenses(false); setView(detailExp._fromApprove ? 'approve' : detailExp._fromAll ? 'all' : 'list'); setDetailExp(null) }}
        onEdit={function () { setEditExp(detailExp); setView('form') }}
        onRaiseGV={function () { setView('gv') }}
        onOpenOrderingSheet={onNavigateToOrderingSheet ? function () { onNavigateToOrderingSheet(detailExp.id) } : undefined}
      />
    )
  }

  if (view === 'gv' && detailExp) {
    return (
      <GVForm
        exp={detailExp}
        profile={profile}
        onCancel={function () { setView('detail') }}
        onSaved={function () {
          setDetailRefresh(function (n) { return n + 1 })
          setView('detail')
          loadMyExpenses(false)
          loadApprovalExpenses(false)
        }}
      />
    )
  }


  // Solid cards everywhere: the page sits on the plain app ground, the same as
  // every other screen, so there is nothing behind them to show through.
  var glass = false

  // Whether anything is narrowing the list. An empty list means two very
  // different things — nothing logged yet, or nothing matching — and offering
  // "log your first one" to someone whose filters simply exclude everything
  // is the wrong instruction.
  var hasAnyFilter = !!(expSearch || statusFilter || dateFrom || dateTo || deptFilter ||
    subDeptFilter || venueFilter || userFilter || amountMin || amountMax)

  // ═══════════════════════════════════════════════
  // LIST / APPROVE VIEW
  // ═══════════════════════════════════════════════
  return (
    /* pb-24 clears the floating "New" button that now sits over the list.
       Same tinted ground and foliage as the form: Mine, Review, All and the
       form are one screen you tab between, so a green form on a grey list read
       as two different apps. -mx-4/px-4 bleeds the tint to the viewport edges;
       isolate lets the decor sit on -z-10 without falling behind the page, and
       there is deliberately no overflow-hidden — the stat strip and any sticky
       child would be pinned to a box that scrolls away. */
    <div className={"relative isolate space-y-3 pb-24" + (inAdmin ? "" : " -mx-4 px-4 -mt-4 pt-4 -mb-8 min-h-[calc(100dvh-3.5rem)]")}>

      {/* Tabs */}
      {showApproveTab && (function () {
        var tabs = [{ v: 'list', label: 'Mine' }, { v: 'approve', label: 'Review', badge: approvalExpenses.length }]
        if (isAdmin || isAuditor || isDeptApprover) tabs.push({ v: 'all', label: (isAdmin || isAuditor) ? 'All' : 'Dept' })
        var activeIdx = tabs.findIndex(function (t) { return t.v === view })
        if (activeIdx < 0) activeIdx = 0
        return (
          <div className={"relative flex h-10 rounded-xl p-1 " + (glass ? "ambria-glass-card" : "bg-white border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.05)]")}>
            {/* The tabs sit flush inside a p-1 tray with no gaps, so the pill is
                exactly one nth of the inner width and moves a whole pill per
                step. */}
            <span
              aria-hidden="true"
              className="absolute top-1 bottom-1 left-1 rounded-lg bg-indigo-50 border border-indigo-200 transition-transform duration-200 ease-out motion-reduce:transition-none"
              style={{
                width: 'calc((100% - 0.5rem) / ' + tabs.length + ')',
                transform: 'translateX(' + (activeIdx * 100) + '%)',
              }}
            />
            {tabs.map(function (t) {
              var on = view === t.v
              return (
                <button
                  key={t.v}
                  onClick={function () { setView(t.v); setStatusFilter('') }}
                  aria-pressed={on}
                  className={"relative flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg text-[13px] font-semibold transform-gpu transition-all duration-150 " +
                    (on ? "text-indigo-800" : "text-slate-600 hover:text-slate-900 hover:bg-slate-100 hover:scale-[1.03]")}
                >
                  {t.label}
                  {t.badge > 0 && (
                    <span className={"min-w-[17px] h-[17px] px-1 rounded-full text-[10px] font-bold leading-[17px] transition-colors " +
                      (on ? "bg-red-500 text-white" : "bg-red-100 text-red-600")}>
                      {t.badge > 99 ? '99+' : t.badge}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        )
      })()}

      {/* Three tiles instead of one grey line, from lg in the dashboard. */}
      {inAdmin && view === 'list' && (
        <div className={"hidden lg:grid gap-3 " + (showApproveTab ? "grid-cols-3" : "grid-cols-2")}>
          <StatTile
            label="This month"
            value={formatPoints(monthTotal)}
            sub={monthCount === 1 ? '1 expense' : monthCount + ' expenses'} />
          <StatTile
            label="All time"
            value={formatPoints(myTotal)}
            sub={myExpenses.length === 1 ? '1 expense' : myExpenses.length + ' expenses'} />
          {showApproveTab && (
            <StatTile
              label="Pending review"
              value={String(approvalExpenses.length)}
              accent={approvalExpenses.length > 0 ? 'text-amber-600' : 'text-slate-400'}
              sub={approvalExpenses.length === 0 ? 'Nothing waiting on you' : 'Open the Review tab'}
              onClick={function () { setView('approve'); setStatusFilter('') }} />
          )}
        </div>
      )}

      {inAdmin && view === 'approve' && (
        <div className="hidden lg:grid grid-cols-2 gap-3">
          <StatTile
            label="Awaiting your review"
            value={String(approvalExpenses.length)}
            accent={approvalExpenses.length > 0 ? 'text-amber-600' : 'text-slate-400'}
            sub={approvalExpenses.length === 0 ? 'The queue is clear' : 'Submissions from your departments'} />
          <StatTile
            label="Value in the queue"
            value={formatPoints(pendingTotal)}
            sub="Total of everything above" />
        </div>
      )}

      {/* Stat strip — what the deleted page heading used to say, on one line */}
      {(view === 'list' || view === 'approve') && (
        /* px-0.5 so the line does not start flush against the card edges
           below it, and no negative margin: -mb-0.5 was pulling it into the
           search row, which read as the two touching.

           A plain block comment rather than a braced JSX one: inside
           cond && ( ... ) only a single expression is allowed, and a braced
           comment counts as a second one. */
        <div className={"flex items-center justify-between gap-2 px-0.5" + (inAdmin ? " lg:hidden" : "")}>
          <p className={T.meta + " min-w-0 truncate"}>
            {view === 'approve' ? (
              approvalExpenses.length === 0 ? 'Nothing pending review' : (
                <>
                  <span data-notranslate className="tabular-nums">{approvalExpenses.length}</span>
                  {' pending review'}
                </>
              )
            ) : monthCount === 0 ? 'No expenses this month' : (
              <>
                <span data-notranslate className="tabular-nums">{monthCount}</span>
                {' this month'}
                {monthTotal > 0 && (
                  <>
                    <span className="mx-1.5 text-slate-300">·</span>
                    <span className="font-bold text-indigo-700 tabular-nums">{formatPoints(monthTotal)}</span>
                  </>
                )}
              </>
            )}
          </p>
        </div>
      )}

      {/* All Expenses body — admin/auditor sees everything; dept approver sees only their scoped depts */}
      {view === 'all' && (isAdmin || isAuditor || isDeptApprover) && (
        <AllExpenses
          embedded
          glass={glass}
          profile={profile}
          isAdmin={isAdmin}
          scopeDeptIds={(isAdmin || isAuditor) ? null : (profile?.event_dept_ids || [])}
          onOpenDetail={function (exp) { openDetail(Object.assign({}, exp, { _fromAll: true })) }}
          onOpenOrderingSheet={onNavigateToOrderingSheet}
        />
      )}

      {/* Filters button + panel */}
      {(view === 'list' || view === 'approve') && (function () {
        var count = 0
        if (view === 'list' && statusFilter) count++
        if (dateFrom) count++
        if (dateTo) count++
        if (deptFilter) count++
        if (subDeptFilter) count++
        if (venueFilter) count++
        if (view === 'approve' && userFilter) count++
        if (amountMin) count++
        if (amountMax) count++
        function resetFilters() {
          setStatusFilter(''); setDateFrom(''); setDateTo('')
          setDeptFilter(''); setSubDeptFilter(''); setVenueFilter('')
          setUserFilter(''); setAmountMin(''); setAmountMax('')
        }
        var subDeptFiltered = deptFilter
          ? subDeptOptions.filter(function (sd) { return String(sd.department_id) === deptFilter })
          : subDeptOptions

        return (
          <div className="space-y-2">
            {/* Range, search, filters and the overflow menu share one 40px row
                instead of stacking. It wraps rather than squeezing: five
                controls do not fit a phone, and a squashed search box is worse
                than a second line. */}
            <div className="flex flex-wrap gap-2">
              <div className="relative flex-1 min-w-[180px] order-3 sm:order-2">
                <Icon name="search" className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
                <input
                  type="text"
                  value={expSearch}
                  onChange={function (e) { setExpSearch(e.target.value) }}
                  placeholder="Search expenses or amount"
                  className={FIELD_SEARCH + (glass ? " ambria-glass-chip !border-white/60" : "")}
                  style={{ fontSize: '16px' }}
                />
              </div>
              <button
                onClick={function () { setFiltersOpen(!filtersOpen) }}
                aria-label="Filters"
                aria-expanded={filtersOpen}
                className={"h-10 px-3 shrink-0 order-2 sm:order-3 inline-flex items-center gap-1.5 rounded-xl border text-[12.5px] font-semibold transition-colors " +
                  (filtersOpen || count > 0 ? ON : OFF)}
              >
                <Icon name="filter" className="w-4 h-4" />
                {count > 0 && <span className="tabular-nums">{count}</span>}
              </button>
              {count > 0 && (
                <button
                  onClick={resetFilters}
                  aria-label="Clear filters"
                  className="h-10 w-10 shrink-0 order-2 sm:order-4 inline-flex items-center justify-center rounded-xl border border-slate-300 text-slate-500 hover:bg-slate-50 hover:text-red-600 transition-colors"
                >
                  <Icon name="close" className="w-4 h-4" />
                </button>
              )}
              {/* Rendered only when it has something in it. An overflow menu
                  that opens on one greyed-out row is worse than no menu. */}
              {canExportMine && view === 'list' && myExpenses.length > 0 && (
                <div className="relative shrink-0 order-2 sm:order-5">
                  <button
                    onClick={function () { setMoreOpen(!moreOpen) }}
                    aria-label="More actions"
                    aria-expanded={moreOpen}
                    className={"h-10 w-10 inline-flex items-center justify-center rounded-xl border transition-colors " + (moreOpen ? ON : OFF)}
                  >
                    <Icon name="more" className="w-4 h-4" />
                  </button>
                  {moreOpen && (
                    <>
                      <div className="fixed inset-0 z-20" onClick={function () { setMoreOpen(false) }} />
                      <div className="absolute right-0 top-full mt-1 z-30 w-52 py-1 bg-white border border-slate-200 rounded-xl shadow-[0_8px_24px_rgba(15,23,42,0.12)] overflow-hidden">
                        <button
                          onClick={function () { exportExpenseCSV(); setMoreOpen(false) }}
                          className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-slate-50 transition-colors"
                        >
                          <span className="shrink-0 text-slate-400"><Icon name="download" className="w-4 h-4" /></span>
                          <span className="text-[12.5px] font-semibold text-slate-800">Export as CSV</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
            {filtersOpen && (
              /* One grid, four columns on a desktop and one on a phone, with
                 every control the same height and its label above it. It used
                 to be a two-column grid that some fields opted out of, so a
                 full-width Venue sat between two half-width rows and nothing
                 below lined up with anything above.

                 The dates are the app's own picker rather than <input
                 type="date">. The native one renders "mm/dd/yyyy" in US order
                 whatever the locale, has an intrinsic minimum width that does
                 not fit a narrow column, and looks nothing like the three
                 dropdowns above it. */
              <div className={CARD + " p-4 space-y-4"}>
                {view === 'list' && (
                  <div>
                    <label className={FILTER_LABEL}>Status</label>
                    <div className="flex gap-2 flex-wrap">
                      {['', 'recorded', 'acknowledged', 'flagged', 'deducted'].map(function (s) {
                        // 'deducted' printed an empty pill for as long as it has
                        // been in this list: it is a real status, with a rail
                        // colour of its own, that no one had given a label.
                        var label = s ? (APPROVAL_STATUS_LABELS[s] || s) : 'All'
                        return (
                          <button key={s} type="button" onClick={function () { setStatusFilter(s === statusFilter ? '' : s) }}
                            aria-pressed={statusFilter === s}
                            className={"px-3.5 h-8 text-[11.5px] font-bold rounded-full border transition-colors " +
                              (statusFilter === s ? ON : OFF)}>
                            {label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                  {view === 'approve' && userOptions.length > 0 && (
                    <div>
                      <label className={FILTER_LABEL}>User</label>
                      <FilterDropdown value={userFilter} placeholder="All users"
                        options={userOptions.map(function (u) { return { label: u.name || '—', value: String(u.id) } })}
                        onChange={setUserFilter} />
                    </div>
                  )}
                  <div>
                    <label className={FILTER_LABEL}>Department</label>
                    <FilterDropdown value={deptFilter} placeholder="All departments"
                      options={deptOptions.map(function (d) { return { label: d.name, value: String(d.id) } })}
                      onChange={function (v) { setDeptFilter(v); setSubDeptFilter('') }} />
                  </div>
                  <div>
                    <label className={FILTER_LABEL}>Sub-dept</label>
                    <FilterDropdown value={subDeptFilter} placeholder="All sub-depts"
                      options={subDeptFiltered.map(function (sd) { return { label: sd.name, value: String(sd.id) } })}
                      onChange={setSubDeptFilter} />
                  </div>
                  <div>
                    <label className={FILTER_LABEL}>Venue</label>
                    <FilterDropdown value={venueFilter} placeholder="All venues"
                      options={venueOptions.map(function (v) { return { label: v.code + ' — ' + v.name, value: String(v.id) } })}
                      onChange={setVenueFilter} />
                  </div>

                  {/* Two halves of one question, so they share a cell and a
                      label instead of being two fields that happen to sit next
                      to each other. */}
                  <div>
                    <label className={FILTER_LABEL}>Amount (pts)</label>
                    <div className="flex items-center gap-2">
                      <input type="number" min="0" step="any" inputMode="decimal" value={amountMin}
                        onChange={function (e) { setAmountMin(e.target.value) }}
                        aria-label="Minimum amount in points"
                        placeholder="Min"
                        className={FILTER_FIELD}
                        style={{ fontSize: '16px' }} />
                      <span aria-hidden="true" className="shrink-0 text-slate-300">
                        <Icon name="arrowRight" className="w-3.5 h-3.5" />
                      </span>
                      <input type="number" min="0" step="any" inputMode="decimal" value={amountMax}
                        onChange={function (e) { setAmountMax(e.target.value) }}
                        aria-label="Maximum amount in points"
                        placeholder="Max"
                        className={FILTER_FIELD}
                        style={{ fontSize: '16px' }} />
                    </div>
                  </div>

                  <div className="sm:col-span-2">
                    <label className={FILTER_LABEL}>Date range</label>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 min-w-0">
                        <EventDatePicker value={dateFrom} placeholder="From date" collapsible includePast plain
                          onChange={function (v) { setDateFrom(v) }} />
                      </div>
                      <span aria-hidden="true" className="shrink-0 text-slate-300">
                        <Icon name="arrowRight" className="w-3.5 h-3.5" />
                      </span>
                      <div className="flex-1 min-w-0">
                        <EventDatePicker value={dateTo} placeholder="To date" collapsible includePast plain
                          onChange={function (v) { setDateTo(v) }} />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )
      })()}

      {/* List */}
      {view !== 'all' && displayList.length === 0 && (
        <div className={(glass ? "ambria-glass-card rounded-2xl" : CARD) + " px-6 py-14 text-center"}>
          {/* Two rings behind the glyph rather than one flat circle: at this
              size a 44px disc in the middle of a large card reads as a
              missing image. */}
          <div className="relative w-24 h-24 mx-auto mb-4">
            <span aria-hidden="true" className="absolute inset-0 rounded-full bg-indigo-50" />
            <span aria-hidden="true" className="absolute inset-3 rounded-full bg-indigo-100/70" />
            <span className="absolute inset-0 flex items-center justify-center text-indigo-500">
              <Icon name={view === 'approve' ? 'checkCircle' : 'receipt'} className="w-9 h-9" strokeWidth={1.6} />
            </span>
          </div>
          <p className="font-display text-[17px] font-extrabold text-slate-900 tracking-[-0.015em]">{view === 'approve' ? 'Nothing to review' : (hasAnyFilter ? 'No matching expenses' : 'No expenses yet')}</p>
          <p className={T.meta + " mt-1 max-w-[300px] mx-auto leading-snug"}>
            {view === 'approve'
              ? 'Pending submissions from your departments will appear here.'
              : hasAnyFilter
                ? 'Nothing matches the current search and filters.'
                : 'Log your first one and it will show up here with its approval status.'}
          </p>
        </div>
      )}

      {/* A re-read keeps the last answer on the screen and dims it, rather than
          replacing the whole page with the word "Loading…". What is under the
          dim is the previous filter's result, so it is not offered to the
          pointer until the new one lands. */}
      {view !== 'all' && <div aria-busy={refreshing}
        className={"space-y-3 transition-opacity duration-150 " + (refreshing ? "opacity-50 pointer-events-none" : "")}>
        {(function () {
          // Group by batch_id (submission unit); legacy null-batch rows are singleton groups
          var groups = {}
          var orderKeys = []
          displayList.forEach(function (exp) {
            var key = exp.batch_id || ('solo_' + exp.id)
            if (!groups[key]) {
              groups[key] = { items: [], total: 0, submitter: exp.profiles?.name || '', latest: exp.created_at || '' }
              orderKeys.push(key)
            }
            groups[key].items.push(exp)
            groups[key].total += (exp.amount_paise || 0)
            if (exp.created_at && exp.created_at > groups[key].latest) groups[key].latest = exp.created_at
          })
          return orderKeys.map(function (gk, gi) {
            var grp = groups[gk]
            var isCollapsed = collapsedGroups[gk]
            var isSingleton = grp.items.length === 1
            return (
              // Staggered rise. Capped at eight steps so a long page is not
              // an eight-second reveal, and index.css turns the whole thing
              // off under prefers-reduced-motion.
              // Same hover as the All list: a lift, a hair of scale, and a
              // warmer border. 1.006 is a few pixels on a card this wide —
              // more than that and the edges swing as the pointer runs down
              // the list.
              <div key={gk}
                className={(glass ? "ambria-glass-card rounded-2xl" : CARD) + " ambria-rise overflow-hidden transform-gpu transition-all duration-150 hover:shadow-lg hover:-translate-y-px hover:scale-[1.006] active:scale-100" + (glass ? "" : " hover:border-indigo-200")}
                style={{ animationDelay: (Math.min(gi, 8) * 25) + 'ms' }}>
                {/* A one-entry batch used to print this bar AND the row below
                    it, saying the same thing twice. Only real batches get it. */}
                {!isSingleton && (
                <button onClick={function () { setCollapsedGroups(function (p) { var n = Object.assign({}, p); n[gk] = !p[gk]; return n }) }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left transition-colors bg-slate-50/70 border-b border-slate-200 hover:bg-slate-100 active:bg-slate-200">
                  <Icon
                    name={isCollapsed ? 'chevronRight' : 'chevronDown'}
                    className="w-4 h-4 shrink-0 text-slate-400"
                  />
                  <div className="flex-1 min-w-0">
                    <p className="text-[13.5px] font-semibold text-slate-900 leading-snug truncate">
                      {view === 'approve' && grp.submitter ? grp.submitter + ' · ' : ''}
                      {grp.items.length + ' entries'}
                    </p>
                    <p className="text-[11px] font-medium text-slate-500 leading-snug">{grp.latest ? formatDate(grp.latest) : ''}</p>
                  </div>
                  <span className="shrink-0 text-[14px] font-bold text-slate-900 tabular-nums tracking-[-0.01em]">{formatPoints(grp.total)}</span>
                </button>
                )}
                {!isCollapsed && (
                  <div className="divide-y divide-slate-100">
                    {grp.items.map(function (exp) {
                      return (
                        <div key={exp.id}
                          onClick={function () {
                            var e = Object.assign({}, exp, { _fromApprove: view === 'approve' })
                            openDetail(e)
                          }}
                          className="relative pl-3.5 pr-3 py-2.5 hover:bg-slate-50 active:bg-slate-100 cursor-pointer transition-colors">
              {/* 3px rail: status is readable before a single word is, and it
                  costs no height */}
              <span className={"absolute left-0 top-0 bottom-0 w-[3px] " + (STATUS_RAIL[exp.status] || 'bg-slate-300')} />
              <div className="flex items-start justify-between gap-2.5">
                <div className="flex-1 min-w-0">
                  {/* Two lines, not one. This line carries the submitter,
                      the type and the sub-type, and on a 390px phone the
                      box left beside the amount is 246px — the names that
                      actually turn up measure 364 to 430, so every one of
                      them was cut, and cut inside the sub-type, which is
                      the half that says which expense this is.

                      1.7 lines is the worst of them, so two is enough for
                      all of them — and clamped rather than free, so one
                      very long name cannot push a row to four. */}
                  <p className="text-[13.5px] font-semibold text-slate-900 leading-snug line-clamp-2">
                    {view === 'approve' && isSingleton && grp.submitter ? grp.submitter + ' · ' : ''}
                    {exp.expense_types?.name
                      ? exp.expense_types.name + (exp.expense_sub_types?.name ? ' › ' + exp.expense_sub_types.name : '')
                      : 'Expense'}
                  </p>
                  <DescriptionNote text={exp.description} />
                  {/* status chip rides the meta line rather than claiming a
                      second row in the amount column */}
                  <p className="mt-1 flex items-center gap-1.5 min-w-0">
                    <span className={"shrink-0 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded " + (APPROVAL_STATUS_COLORS[exp.status] || 'bg-slate-100 text-slate-600')}>
                      {APPROVAL_STATUS_LABELS[exp.status] || exp.status}
                    </span>
                    <span className="text-[11px] text-slate-500 truncate">
                      {view === 'approve' && !isSingleton && grp.submitter ? grp.submitter + ' · ' : ''}
                      {(function () {
                        var a = (exp.expense_allocations && exp.expense_allocations[0]) || null
                        var d = a ? (a.department || '') : ''
                        var sd = (a && a.sub_department_id) ? (subDeptMap[a.sub_department_id] || '') : ''
                        if (!d && !sd) return null
                        return (
                          <>
                            {d && <span className={deptInk(d)}>{d}</span>}
                            {sd ? ' › ' + sd : ''}
                            {' · '}
                          </>
                        )
                      })()}
                      {formatDate(exp.expense_date)}
                    </span>
                  </p>
                </div>
                {/* The finance check sits under the figure it is a check on.
                    On the meta line it read as one more label describing the
                    row, next to the status chip, rather than the one control
                    there that does something. Nothing is drawn for someone
                    who cannot mark a row and is looking at an unmarked one. */}
                <span className="shrink-0 text-right">
                  <span className="block text-[14px] font-bold text-slate-900 tabular-nums tracking-[-0.01em]">
                    {formatPoints(exp.amount_paise)}
                  </span>
                  {(exp.tally_entered_by || canMarkEntered) && (
                    <span className="mt-1.5 flex justify-end" onClick={function (ev) { ev.stopPropagation() }}>
                      <EnteredMark
                        entered={!!exp.tally_entered_by}
                        enteredAt={exp.tally_entered_at}
                        canToggle={canMarkEntered}
                        canUnenter={exp.tally_entered_by === profile?.id || isAdmin}
                        busy={enteringExpId === exp.id}
                        onToggle={function () { toggleExpenseEntered(exp) }}
                      />
                    </span>
                  )}
                  {(exp.checked_by || canMarkChecked) && (
                    <span className="mt-1.5 flex justify-end" onClick={function (ev) { ev.stopPropagation() }}>
                      <CheckedStamp
                        variant="stamp"
                        checked={!!exp.checked_by}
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
              {exp.status === 'rejected' && exp.rejection_reason && (
                <p className="text-[11px] text-red-500 mt-1 line-clamp-1">Reason: {exp.rejection_reason}</p>
              )}
              {exp.status === 'deducted' && (
                <div className="mt-1.5 bg-red-50 border border-red-100 rounded-lg px-3 py-2">
                  <div className="flex justify-between items-center">
                    <span className="text-[11px] text-red-600 font-medium">💰 Deduction</span>
                    <span className="text-sm font-bold text-red-700">{formatPoints(exp.penalty_paise || 0)}</span>
                  </div>
                  {exp.flag_reason && <p className="text-[11px] text-red-500 mt-0.5 line-clamp-2">{exp.flag_reason}</p>}
                  {exp.penalized_by && (
                    <p className="text-[10px] text-red-400 mt-0.5">By {profileMap[exp.penalized_by] || '—'}{exp.penalized_at ? ' · ' + formatDate(exp.penalized_at) : ''}</p>
                  )}
                </div>
              )}
              {exp.status === 'flagged' && exp.flag_reason && (
                <div className="mt-1.5 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                  <p className="text-[11px] text-amber-600 font-medium">⚠ Resubmit</p>
                  <p className="text-[11px] text-amber-500 mt-0.5 line-clamp-2">{exp.flag_reason}</p>
                  {exp.reviewed_by && (
                    <p className="text-[10px] text-amber-400 mt-0.5">By {profileMap[exp.reviewed_by] || '—'}{exp.reviewed_at ? ' · ' + formatDate(exp.reviewed_at) : ''}</p>
                  )}
                </div>
              )}
              {exp.status === 'acknowledged' && exp.acknowledged_by && (
                <div className="mt-1.5 bg-green-50 border border-green-100 rounded-lg px-3 py-2">
                  <p className="text-[11px] text-green-700 font-medium">✓ Acknowledged</p>
                  <p className="text-[10px] text-green-600 mt-0.5">By {profileMap[exp.acknowledged_by] || '—'}{exp.acknowledged_at ? ' · ' + formatDate(exp.acknowledged_at) : ''}</p>
                </div>
              )}
              {(exp.payment_credit_paise || 0) > 0 && (
                <p className="mt-1 flex items-center gap-1.5 text-[11px]">
                  <span className="text-emerald-600 font-medium">Paid now {formatPoints(exp.payment_cash_paise || 0)}</span>
                  <span className="text-slate-300">·</span>
                  <span className="text-amber-600 font-medium">On credit {formatPoints(exp.payment_credit_paise)}</span>
                </p>
              )}
              {(function () {
                var paths = (exp.receipt_paths && exp.receipt_paths.length > 0) ? exp.receipt_paths : (exp.receipt_path ? [exp.receipt_path] : [])
                if (paths.length === 0) return null
                return <span className="text-[10px] text-green-600 font-medium mt-1">📎 {paths.length > 1 ? paths.length + ' receipts attached' : 'Receipt attached'}</span>
              })()}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })
        })()}
      </div>}

      {/* Load More */}
      {view !== 'all' && displayHasMore && (
        <button onClick={function () {
          if (view === 'approve') loadApprovalExpenses(true)
          else loadMyExpenses(true)
        }} disabled={loadingMore}
          className={BTN.quiet + " w-full py-3 text-[13px]"}>
          {loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}

      {/* New expense floats: it costs no vertical space and lands under the
          thumb.

          On the phone the 540px column IS the page, so its right edge is where
          the thumb sits. In the admin shell that column is centred in a wide
          window, which parked the button in the middle of the screen with
          content either side of it — so there the wrapper spans the content
          area and the button goes to its bottom-right corner instead. The
          sidebar is on the left, so nothing is covered. */}
      <div className="fixed inset-x-0 bottom-0 z-30 pointer-events-none">
        <div className={"flex justify-end " + (inAdmin ? "px-8 pb-6" : "max-w-[540px] mx-auto px-4 pb-5")}>
          <button
            onClick={function () { setEditExp(null); setView('form') }}
            aria-label="New expense"
            className="pointer-events-auto h-12 pl-4 pr-5 inline-flex items-center gap-1.5 rounded-full text-[14px] font-bold text-white bg-indigo-600 hover:bg-indigo-700 active:scale-95 shadow-[0_6px_20px_rgba(79,70,229,0.35)] transition-all"
          >
            <Icon name="plus" className="w-[18px] h-[18px]" strokeWidth={2.4} />
            New
          </button>
        </div>
      </div>
    </div>
  )
}

export default Expenses